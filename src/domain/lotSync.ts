// Splits a broker position into contract lots and reconciles them with the stored lot ledger.
// Pure planning only: the route persists the result.

import { reconstructOpeningFill } from "./positionLifecycle.js";

const PENDING_STATUSES = ["EXIT_PENDING", "EXIT_PARTIALLY_FILLED"];

export class LotDiscoveryError extends Error {}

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

export const planMissingProtectedLots = ({ position, trades, lotSize, existingLots, tradingDay }) => {
  let opening;
  try {
    opening = reconstructOpeningFill(position, trades, tradingDay);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Position needs reconciliation:")) {
      throw new LotDiscoveryError("position_history_unverified");
    }
    throw error;
  }
  if (opening.status !== "open" || !Number.isSafeInteger(lotSize) || lotSize <= 0 ||
      Number(position.cfbuyqty) !== 0 || Number(position.cfsellqty) !== 0) {
    throw new LotDiscoveryError("entry_groups_unverified");
  }
  const related = trades.filter(fill => fill.tsym === position.tsym &&
    fill.exch === position.exch && fill.prd === position.prd);
  const first = related.find(fill =>
    fill.norenordno === opening.openingOrderId && fill.flid === opening.openingFillId);
  if (!first) throw new LotDiscoveryError("opening_fill_missing");
  const current = related.filter(fill => fill.fltm >= first.fltm);
  const side = opening.side === "long" ? "B" : "S";
  if (current.some(fill => fill.trantype !== side) ||
      current.reduce((sum, fill) => sum + Number(fill.flqty), 0) !== opening.quantity) {
    throw new LotDiscoveryError("exit_or_reversal_unallocated");
  }
  const plan = planLotSync({ position, trades: current, lotSize, existingLots: [] });
  if (plan.lots.some(lot => lot.legacy)) throw new LotDiscoveryError("entry_groups_incomplete");
  const expected = new Map<string, number>();
  for (const lot of plan.lots) {
    expected.set(lot.entryOrderId, (expected.get(lot.entryOrderId) ?? 0) + lot.quantity);
  }
  const present = new Map<string, number>();
  for (const lot of existingLots.filter(lot => lot.remainingQuantity > 0)) {
    if (lot.positionId !== `${position.exch}:${position.prd}:${position.tsym}` ||
        lot.side !== opening.side || !lot.entryOrderId || lot.remainingQuantity !== lot.quantity ||
        lot.executionIntentId || isLotExitPending(lot)) {
      throw new LotDiscoveryError("existing_lots_mismatch");
    }
    present.set(lot.entryOrderId, (present.get(lot.entryOrderId) ?? 0) + lot.remainingQuantity);
  }
  for (const [orderId, quantity] of present) {
    if (expected.get(orderId) !== quantity) throw new LotDiscoveryError("existing_lots_mismatch");
  }
  const knownIds = new Set(existingLots.map(lot => lot.lotId));
  const missing = plan.lots.filter(lot => !present.has(lot.entryOrderId));
  if (missing.some(lot => knownIds.has(lot.lotId))) {
    throw new LotDiscoveryError("existing_lot_history");
  }
  return missing.map(lot => ({ ...lot, protectionEnabled: false }));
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
