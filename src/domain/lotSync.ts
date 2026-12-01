// Splits a broker position into contract lots and reconciles them with the stored lot ledger.
// Pure planning only: the route persists the result.

const PENDING_STATUSES = ["EXIT_PENDING", "EXIT_PARTIALLY_FILLED"];

export const isLotExitPending = (lot) => PENDING_STATUSES.includes(lot.status);

const fillTimestamp = (value) => {
  const match = typeof value === "string" &&
    /^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [, day, month, year, hour, minute, second] = match.map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second);
};

const splitQuantity = (quantity, lotSize) => {
  if (!Number.isSafeInteger(lotSize) || lotSize <= 0) return [quantity];
  const parts = [];
  for (let left = quantity; left > 0; left -= lotSize) parts.push(Math.min(lotSize, left));
  return parts;
};

export const planLotSync = ({ position, trades, lotSize, existingLots }) => {
  const net = Number(position.netqty);
  const tsym = position.tsym;
  const positionId = `${position.exch}:${position.prd}:${tsym}`;
  const side = net > 0 ? "long" : "short";
  const open = Math.abs(net);
  const existingById = new Map<string, any>(existingLots.map((lot) => [lot.lotId, lot]));
  const legacyPrefix = `${tsym}:legacy:L`;
  // Lets the server-side price monitor subscribe to the lot's instrument.
  const instrument = position.token ? `${position.exch}|${position.token}` : null;
  const base = {
    positionId, symbol: tsym, exchange: position.exch, productType: position.prd, side, instrument,
  };

  const entrySide = net > 0 ? "B" : "S";
  const orders = new Map();
  for (const fill of trades) {
    if (fill?.tsym !== tsym || fill.exch !== position.exch || fill.prd !== position.prd ||
        fill.trantype !== entrySide) continue;
    const key = fill.norenordno || fill.flid;
    const quantity = Number(fill.flqty);
    const price = Number(fill.flprc);
    if (!key || !Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isFinite(price) || price <= 0) continue;
    const order = orders.get(key) || { orderId: key, quantity: 0, value: 0, time: fillTimestamp(fill.fltm) };
    order.quantity += quantity;
    order.value += quantity * price;
    orders.set(key, order);
  }
  const orderedEntries = [...orders.values()].sort((a, b) => (a.time ?? 0) - (b.time ?? 0));

  const planned: any[] = [];
  for (const lot of existingLots) {
    if (lot.lotId.startsWith(legacyPrefix)) planned.push({ ...lot, legacy: true, instrument: instrument || lot.instrument });
  }
  for (const entry of orderedEntries) {
    splitQuantity(entry.quantity, lotSize).forEach((quantity, index) => {
      const lotId = `${tsym}:${entry.orderId}:L${index + 1}`;
      const existing = existingById.get(lotId);
      const remainingQuantity = existing
        ? Math.min(quantity, existing.remainingQuantity + Math.max(0, quantity - existing.quantity))
        : quantity;
      planned.push({
        ...(existing || {}), ...base, instrument: instrument || existing?.instrument || null,
        lotId, quantity, remainingQuantity,
        entryOrderId: entry.orderId, entryAveragePrice: entry.value / entry.quantity,
        status: existing?.status || "OPEN", legacy: false,
        entryTimestamp: existing?.entryTimestamp || entry.time,
      });
    });
  }

  // While an exit is in flight the broker may already show it before the ledger does.
  const exitInFlight = existingLots.some(isLotExitPending);
  const active = () => planned.reduce((sum, lot) => sum + lot.remainingQuantity, 0);
  if (!exitInFlight && active() > open) {
    let excess = active() - open;
    for (const lot of planned) {
      if (excess <= 0) break;
      const trimmed = Math.min(lot.remainingQuantity, excess);
      lot.remainingQuantity -= trimmed;
      if (lot.remainingQuantity === 0) lot.status = "closed";
      excess -= trimmed;
    }
  }
  if (!exitInFlight && active() < open) {
    // Quantity without a matching entry fill today, such as carried-forward positions.
    let nextIndex = planned.filter((lot) => lot.lotId.startsWith(legacyPrefix)).length + 1;
    for (const quantity of splitQuantity(open - active(), lotSize)) {
      planned.push({
        ...base, lotId: `${legacyPrefix}${nextIndex++}`, quantity, remainingQuantity: quantity,
        entryOrderId: null, entryAveragePrice: Number(position.netavgprc) || null,
        status: "OPEN", legacy: true,
      });
    }
  }

  const plannedIds = new Set(planned.map((lot) => lot.lotId));
  const staleIds = existingLots
    .filter((lot) => !plannedIds.has(lot.lotId) && lot.remainingQuantity > 0 && !isLotExitPending(lot))
    .map((lot) => lot.lotId);
  return { lots: planned, staleIds };
};

// In lot-wise mode both scopes stay active; the nearer level crosses first.
// Outside lot-wise mode the aggregate rule owns each level it sets.
export const effectiveLotLevels = (lot, symbolRule, independent = false) => {
  const parentArmed = symbolRule?.status === "armed";
  if (independent && parentArmed) {
    const first = (own, parent, stop) => {
      if (own == null) return parent ?? null;
      if (parent == null) return own;
      return (lot.side === "long") === stop ? Math.max(own, parent) : Math.min(own, parent);
    };
    return {
      stopLoss: first(lot.stopLoss, symbolRule.slPrice, true),
      target: first(lot.target, symbolRule.targetPrice, false),
    };
  }
  return {
    stopLoss: parentArmed && symbolRule.slPrice != null ? null : lot.stopLoss,
    target: parentArmed && symbolRule.targetPrice != null ? null : lot.target,
  };
};

// Revision the price monitor compares to notice that a lot was edited, resized, reversed or overridden.
export const lotRevision = (lot, symbolRule = null) => {
  const { stopLoss, target } = effectiveLotLevels(lot, symbolRule);
  return `${stopLoss ?? ""}|${target ?? ""}|${lot.side}|${lot.remainingQuantity}`;
};

export const isLotMonitorable = (lot, monitor, symbolRule = null) => {
  const { stopLoss, target } = effectiveLotLevels(lot, symbolRule);
  return lot.monitor === monitor && lot.protectionEnabled && lot.status === "OPEN" &&
    lot.remainingQuantity > 0 && Boolean(lot.instrument) && (stopLoss != null || target != null);
};

// Shapes a lot like a symbol rule so the WebSocket monitor can evaluate both the same way.
export const lotMonitorRule = (lot, symbolRule = null) => {
  const { stopLoss, target } = effectiveLotLevels(lot, symbolRule);
  return {
    tsym: lot.lotId, symbol: lot.symbol, instrument: lot.instrument, side: lot.side,
    entry: lot.entryAveragePrice, mode: "static", slPrice: stopLoss, slPoints: null,
    targetPrice: target, trailPoints: null, rev: lotRevision(lot, symbolRule), monitor: lot.monitor,
  };
};
