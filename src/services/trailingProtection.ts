import axios from "axios";
import { reconstructOpeningFill } from "../domain/positionLifecycle.js";
import { isLotExitPending, planLotSync } from "../domain/lotSync.js";
import { aggregateFills, asBook, getOrderState, orderFillMismatch, stopOrderObservations } from "./reconciliationService.js";
import { createBrokerStops, validateBrokerStop, type StopOrderObservation } from "./brokerStops.js";
import { ENTRY_QUOTE_REQUIRED, validateRule } from "../stores/riskStore.js";
import { diagnostic } from "./diagnostics.js";

const conflict = (message: string) => Object.assign(new Error(message), { status: 409 });
const rounded = (price: number) => Number(price.toFixed(2));
const day = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
const quoteTimestamp = (value: unknown) => {
  const stamp = typeof value === "string" &&
    /^(\d{2}):(\d{2}):(\d{2}) (\d{2})-(\d{2})-(\d{4})$/.exec(value);
  return stamp ? Date.parse(`${stamp[6]}-${stamp[5]}-${stamp[4]}T${stamp[1]}:${stamp[2]}:${stamp[3]}+05:30`) : NaN;
};
type ManagedLot = {
  lotId: string;
  symbol: string;
  entryOrderId: string | null;
  remainingQuantity: number;
  entryAveragePrice: number;
  stopLoss: number | null;
  target: number | null;
  side: "long" | "short";
  protectionEnabled: boolean;
  virtualTrailPendingStop?: number | null;
};
type LotGroup = { anchor: ManagedLot; members: ManagedLot[]; groupId: string };
export function entryTrailSettings(raw: unknown) {
  if (typeof raw !== "string") throw conflict("Invalid target trailing entry settings");
  let settings;
  try { settings = JSON.parse(raw); } catch { throw conflict("Invalid target trailing entry settings"); }
  if (!settings || settings.monitor !== "server" ||
      !Number.isFinite(settings.stopPoints) || settings.stopPoints <= 0 ||
      !Number.isFinite(settings.targetPoints) || settings.targetPoints <= 0 ||
      settings.targetTrailing !== true ||
      !Number.isFinite(settings.trailPoints) || settings.trailPoints < 0.01 ||
      Math.abs(settings.trailPoints * 100 - Math.round(settings.trailPoints * 100)) > 1e-6) {
    throw conflict("Server target trailing requires positive stop and target points and a trailing step in paise");
  }
  return settings;
}

export function createTrailingProtection({ store, lots, getSession, account, tradingDay = day }) {
  const stops = createBrokerStops({ db: store.db, getSession, beforePartialExit: async row => {
    const ctx = await load(row.symbol);
    const current = ctx.orders.find(o => o.norenordno === row.orderId);
    const lotId = row.partial.selectedLotId;
    const selected = lotId ? lots.get(account, lotId) as ManagedLot | null : null;
    const anchor = row.groupId && row.lotId ? lots.get(account, row.lotId) as ManagedLot | null : null;
    const groupQuantity = row.groupId
      ? anchor && groupIdFor(anchor) === row.groupId
        ? groupMembers(anchor).reduce((sum, lot) => sum + lot.remainingQuantity, 0) : null
      : ctx.opening.quantity;
    return ctx.lifecycle === row.lifecycle && groupQuantity === row.quantity + row.partial.quantity &&
      String(current?.status ?? current?.ordstatus).toUpperCase().replace(/ /g, "_") === "TRIGGER_PENDING" &&
      Number(current.qty) === row.quantity && Number(current.fillshares || 0) === 0 &&
      (!lotId || selected?.remainingQuantity === row.partial.quantity &&
        (!row.groupId || groupIdFor(selected) === row.groupId));
  } });
  const locks = new Set<string>();
  const verifiedAt = new Map<string, number>();
  const lotWise = (symbol: string) => store.lotWiseSymbols(account).includes(symbol);
  const brokerEnabled = (symbol: string) => store.brokerStopsEnabled(account, symbol);
  const brokerRead = async (endpoint: string, fields) => {
    const session = getSession();
    if (!session?.usersession || session.userid !== account) throw conflict("An active Flattrade session is required");
    const { data } = await axios.post(`https://piconnect.flattrade.in/PiConnectAPI/${endpoint}`,
      `jData=${JSON.stringify({ uid: account, ...fields })}&jKey=${session.usersession}`,
      { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 });
    return data;
  };
  const exclusive = async <T>(symbol: string, operation: () => Promise<T>): Promise<T> => {
    if (locks.has(symbol)) throw conflict("An operation for this position is in progress; refresh before retrying");
    locks.add(symbol);
    try { return await operation(); } finally { locks.delete(symbol); }
  };
  const load = async (symbol: string, linkedOrderId?: string) => {
    const book = async (name: string, fields) => asBook(await brokerRead(name, fields), name);
    const positions = (await book("PositionBook", { actid: account })).filter(p => p.tsym === symbol && Number(p.netqty) !== 0);
    if (positions.length !== 1) throw conflict("No unique open Flattrade position; reconcile before trading");
    const position = positions[0];
    const trades = await book("TradeBook", { actid: account });
    const orders = await book("OrderBook", { prd: position.prd });
    return contractInfo(context(position, trades, orders, linkedOrderId));
  };
  async function contractInfo(ctx) {
    if (!Number.isSafeInteger(Number(ctx.position.ls)) || Number(ctx.position.ls) <= 0 ||
        !Number.isFinite(Number(ctx.position.ti)) || Number(ctx.position.ti) <= 0) {
      const data = await brokerRead("GetSecurityInfo", { exch: ctx.position.exch, token: ctx.position.token });
      if (data?.stat !== "Ok" || String(data.token) !== String(ctx.position.token) ||
          !Number.isSafeInteger(Number(data.ls)) || Number(data.ls) <= 0 ||
          !Number.isFinite(Number(data.ti)) || Number(data.ti) <= 0) {
        throw conflict("Cannot verify contract lot size and tick size; broker SL-LMT orders were not placed");
      }
      ctx.position = { ...ctx.position, ls: Number(data.ls), ti: Number(data.ti) };
    }
    return ctx;
  }
  function context(position, trades, orders, linkedOrderId?: string) {
    const opening = reconstructOpeningFill(position, trades, tradingDay());
    if (opening.status !== "open" || !["NFO", "BFO"].includes(position.exch) || !["M", "I"].includes(position.prd)) {
      throw conflict("Broker stops require a verified open derivatives position");
    }
    const symbol = position.tsym;
    const active = stops.list(symbol);
    const exitSide = opening.side === "long" ? "S" : "B";
    if (orders.some(o => o.tsym === symbol && o.exch === position.exch && o.prd === position.prd &&
        o.trantype === exitSide && getOrderState(o) !== "final" &&
        o.norenordno !== linkedOrderId &&
        !active.some(s => s.orderId === o.norenordno || s.partial?.orderId === o.norenordno) &&
        !(lotWise(symbol) && lots.listBySymbol(account, symbol).some(l => l.brokerOrderId === o.norenordno)))) {
      throw conflict("A conflicting exit order is active; reconcile before changing protection");
    }
    const lifecycle = JSON.stringify([account, position.exch, position.prd, position.token, opening.openingOrderId, opening.openingFillId]);
    if (active.some(row => row.lifecycle !== lifecycle)) {
      for (const row of active.filter(item => item.lifecycle !== lifecycle)) {
        let prior: unknown;
        try { prior = JSON.parse(row.lifecycle); } catch { prior = null; }
        const parts = Array.isArray(prior) && prior.length === 6 ? prior : null;
        diagnostic("broker_stop_lifecycle_mismatch", {
          stopId: row.id, symbol, state: row.state, hasOrderId: !!row.orderId,
          pending: row.pending?.kind ?? null,
          priorIdentityValid: !!parts,
          sameAccount: parts ? parts[0] === account : null,
          sameExchange: parts ? parts[1] === position.exch : null,
          sameProduct: parts ? parts[2] === position.prd : null,
          sameInstrument: parts ? parts[3] === position.token : null,
          sameOpeningOrder: parts ? parts[4] === opening.openingOrderId : null,
          sameOpeningFill: parts ? parts[5] === opening.openingFillId : null,
        });
      }
      throw conflict("Broker protection belongs to a different position lifecycle");
    }
    return { position, opening, trades, lifecycle, orders };
  }
  const syncLots = ({ position, trades, opening }) => {
    const lotSize = Number(position.ls);
    if (!Number.isSafeInteger(lotSize) || lotSize < 1) throw conflict("Broker contract lot size is unavailable");
    const previous = lots.listBySymbol(account, position.tsym);
    const first = trades.find(fill => fill.tsym === position.tsym && fill.exch === position.exch &&
      fill.prd === position.prd && fill.norenordno === opening.openingOrderId && fill.flid === opening.openingFillId);
    if (!first) throw conflict("Opening fill is unavailable for lot reconciliation");
    const currentTrades = trades.filter(fill => fill.tsym === position.tsym && fill.exch === position.exch &&
      fill.prd === position.prd && fill.fltm >= first.fltm);
    const plan = planLotSync({ position, trades: currentTrades, lotSize, existingLots: previous });
    if (plan.staleIds.length || plan.lots.some(l => l.remainingQuantity && l.legacy)) {
      throw conflict("Lot identity cannot be verified against broker executions");
    }
    const owned = stops.list(position.tsym);
    for (const lot of plan.lots) {
      const prior = previous.find(l => l.lotId === lot.lotId);
      if (owned.some(s => s.lotId === lot.lotId) && prior && prior.remainingQuantity > lot.remainingQuantity) {
        throw conflict("A protected lot changed quantity; waiting for broker fill reconciliation");
      }
    }
    return plan.lots.map(lot => lots.save(account, lot)).filter(l => l.remainingQuantity > 0);
  };
  const openLots = ctx => {
    const result = syncLots(ctx);
    if (result.some(isLotExitPending) || result.reduce((n, l) => n + l.remainingQuantity, 0) !== ctx.opening.quantity) {
      throw conflict("Lot exits or inconsistent quantities require reconciliation");
    }
    return result as ManagedLot[];
  };
  const groupIdFor = (lot: ManagedLot) => lot.entryOrderId || `legacy:${lot.lotId}`;
  const groupMembers = (lot: ManagedLot): ManagedLot[] => (lots.listBySymbol(account, lot.symbol) as ManagedLot[])
    .filter(item => item.remainingQuantity > 0 && groupIdFor(item) === groupIdFor(lot));
  async function emergencyExit(lot: ManagedLot, requestedLots: number | null = null) {
    const started = Date.now();
    const ctx = await load(lot.symbol);
    const ids = ctx.orders.map(order => order.norenordno);
    const fills = aggregateFills(ctx.trades);
    if (ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== ids.length ||
        orderFillMismatch(ctx.orders, fills)) {
      throw conflict("Broker order and trade snapshots disagree; emergency exit not sent");
    }
    if (stops.list(lot.symbol).length || store.getExitOrderId(account, lot.symbol) ||
        lots.listBySymbol(account, lot.symbol).some(item => item.executionIntentId || isLotExitPending(item))) {
      throw conflict("Another protection or exit is outstanding; reconcile before an emergency exit");
    }
    if (ctx.orders.some(order => order.tsym === lot.symbol && order.exch === ctx.position.exch &&
        order.prd === ctx.position.prd && getOrderState(order) !== "final")) {
      throw conflict("An active or unknown broker order prevents an emergency exit");
    }
    const rule = store.get(lot.symbol);
    if (rule && (["triggered", "exit_pending", "exit_partially_filled", "reconciliation_in_progress"].includes(rule.status) ||
        /prior status=(triggered|exit_pending|exit_partially_filled)/i.test(rule.message || ""))) {
      throw conflict("An earlier exit may still be outstanding; reconcile before an emergency exit");
    }
    const ledger = lots.listBySymbol(account, lot.symbol);
    if (ledger.filter(item => item.remainingQuantity > 0).some(item =>
      item.legacy || item.exchange !== ctx.position.exch || item.productType !== ctx.position.prd ||
      item.side !== ctx.opening.side) ||
        ledger.reduce((sum, item) => sum + item.remainingQuantity, 0) !== ctx.opening.quantity) {
      throw conflict("Lot quantities do not match the verified broker position; reconcile before an emergency exit");
    }
    const recordedExits = new Set<string>(ledger.flatMap(item => item.exitOrderIds));
    if (ctx.trades.some(trade => trade.tsym === lot.symbol && trade.exch === ctx.position.exch &&
        trade.prd === ctx.position.prd && trade.trantype === (ctx.opening.side === "long" ? "S" : "B") &&
        (!recordedExits.has(trade.norenordno) ||
          !lots.hasProtectiveFill(account, trade.norenordno, fills.get(trade.norenordno)?.quantity ?? 0)))) {
      throw conflict("An exit fill cannot be attributed to a lot group; reconcile before an emergency exit");
    }
    const verified = openLots(ctx);
    const selected = verified.find(item => item.lotId === lot.lotId);
    if (!selected || selected.side !== ctx.opening.side) throw conflict("Lot does not match the verified broker position");
    const members = verified.filter(item => groupIdFor(item) === groupIdFor(selected));
    const groupQuantity = members.reduce((sum, item) => sum + item.remainingQuantity, 0);
    const size = Number(ctx.position.ls);
    const quantity = requestedLots === null ? groupQuantity : requestedLots * size;
    if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(quantity) ||
        quantity <= 0 || quantity > groupQuantity) {
      throw conflict("Select a valid number of open contract lots");
    }
    const rejected = members.map(item => stops.rejected(lot.symbol, item.lotId))
      .find(row => row?.groupId === groupIdFor(selected));
    if (!rejected || rejected.lifecycle !== ctx.lifecycle || rejected.account !== account ||
        rejected.quantity < quantity || rejected.tick !== Number(ctx.position.ti)) {
      throw conflict("No definite protection rejection for this position lifecycle and lot group");
    }
    const quote = await brokerRead("GetQuotes", { exch: ctx.position.exch, token: ctx.position.token });
    const quoteAt = quoteTimestamp(quote?.request_time);
    const price = Number(selected.side === "long" ? quote?.bp1 : quote?.sp1);
    const depth = Number(selected.side === "long" ? quote?.bq1 : quote?.sq1);
    const lower = Number(quote?.lc);
    const upper = Number(quote?.uc);
    const ticks = price / rejected.tick;
    if (quote?.stat !== "Ok" || quote.exch !== ctx.position.exch || quote.tsym !== lot.symbol ||
        String(quote.token) !== String(ctx.position.token) || Number(quote.ti) !== rejected.tick ||
        Date.now() - started > 5_000 ||
        !Number.isFinite(quoteAt) || quoteAt < started - 5_000 || quoteAt > Date.now() + 1_000 ||
        !Number.isFinite(depth) || depth <= 0 || !Number.isFinite(price) || price <= 0 ||
        !Number.isFinite(lower) || !Number.isFinite(upper) || lower <= 0 || upper < lower ||
        price < lower || price > upper || Math.abs(ticks - Math.round(ticks)) > 1e-8) {
      throw conflict("A fresh matching broker depth quote and valid tick-aligned price bands are required for an emergency exit");
    }
    return stops.emergencyExit({ ...rejected, quantity }, price);
  }
  const groups = (items: ManagedLot[]): LotGroup[] => {
    const anchors = new Map<string, ManagedLot>();
    for (const item of items) anchors.set(groupIdFor(item), item);
    return [...anchors.values()].map(anchor => ({
      anchor, members: groupMembers(anchor), groupId: groupIdFor(anchor),
    }));
  };
  const stopForLot = (lot) => stops.list(lot.symbol).find(row =>
    row.groupId === groupIdFor(lot) || row.lotId === lot.lotId) ?? null;
  const spec = (ctx, lot, trigger, target, step, groupId = null, quantity = null) => ({
    symbol: ctx.position.tsym, lotId: lot?.lotId ?? null, groupId, exchange: ctx.position.exch, product: ctx.position.prd,
    instrument: `${ctx.position.exch}|${ctx.position.token}`, side: ctx.opening.side,
    quantity: quantity ?? lot?.remainingQuantity ?? ctx.opening.quantity, trigger, target, step,
    tick: Number(ctx.position.ti), lifecycle: ctx.lifecycle,
  });
  async function configure(ctx, lot, trigger, target, step) {
    const config = spec(ctx, lot, trigger, target, step);
    if (lot) {
      const reserved = stops.list(config.symbol).filter(row => row.lotId !== lot.lotId)
        .reduce((n, row) => n + row.quantity, 0);
      if (reserved + config.quantity > ctx.opening.quantity) throw conflict("Requested stop exceeds unreserved broker quantity");
    }
    if (!Number.isFinite(config.tick) || config.tick <= 0) {
      const data = await brokerRead("GetSecurityInfo", { exch: config.exchange, token: ctx.position.token });
      if (data?.stat !== "Ok" || String(data.token) !== String(ctx.position.token) ||
          !Number.isFinite(Number(data.ti)) || Number(data.ti) <= 0) throw conflict("Cannot verify the instrument tick size");
      config.tick = ctx.position.ti = Number(data.ti);
    }
    const existing = stops.get(config.symbol, config.lotId);
    if (!lot && !existing) openLots(ctx);
    if (existing) {
      if (config.quantity !== existing.quantity || existing.trigger !== trigger || existing.target !== target || existing.step !== step) {
        await stops.edit(existing, { quantity: config.quantity, trigger, target, step });
      }
    } else await stops.arm(config);
    if (lot) lots.updateProtection(account, lot.lotId, { stopLoss: trigger, target, protectionEnabled: true });
  }
  async function configureGroup(ctx, group, trigger, target, step, allowRecovered = false, limit?: number) {
    if (!group.members.length || group.members.some(lot => isLotExitPending(lot))) {
      throw conflict("Lot group is exiting or has no open quantity");
    }
    if (!allowRecovered && group.members.some(lot => !lot.protectionEnabled)) {
      throw conflict("Entry protection settings require reconciliation before arming this lot group");
    }
    const existing = stops.list(ctx.position.tsym).filter(row =>
      row.groupId === group.groupId || group.members.some(lot => row.lotId === lot.lotId));
    const groupRow = existing.find(row => row.groupId === group.groupId);
    if (groupRow) {
      const quantity = group.members.reduce((sum, lot) => sum + lot.remainingQuantity, 0);
      if (groupRow.quantity !== quantity || groupRow.trigger !== trigger ||
          groupRow.target !== target || groupRow.step !== step) {
        await stops.edit(groupRow, { quantity, trigger, target, step });
      }
    } else if (existing.length) {
      if (existing.length !== group.members.length || existing.some(row => row.groupId)) {
        throw conflict("Existing lot-group protection is incomplete; reconcile before changing it");
      }
      for (const member of group.members) {
        const row = existing.find(item => item.lotId === member.lotId);
        if (!row) throw conflict("Existing lot-group protection is incomplete; reconcile before changing it");
        if (row.trigger !== trigger || row.target !== target || row.step !== step) {
          await stops.edit(row, { trigger, target, step });
        }
      }
    } else {
      const quantity = group.members.reduce((sum, lot) => sum + lot.remainingQuantity, 0);
      const config = { ...spec(ctx, group.anchor, trigger, target, step, group.groupId, quantity),
        ...(limit !== undefined && { limit }) };
      if (!Number.isFinite(config.tick) || config.tick <= 0) {
        throw conflict("Cannot verify the instrument tick size");
      }
      await stops.arm(config);
    }
    for (const member of group.members) {
      store.enableEntryLot(account, member.lotId);
      lots.updateProtection(account, member.lotId, {
        stopLoss: trigger, target, protectionEnabled: true, monitor: "server",
      });
    }
  }
  async function configureRule(rule, ctx, { applyTrigger = false, applyTrailing = true, applyTarget = true } = {}) {
    if (!store.matchesLifecycle(account, ctx.position, ctx.opening, rule)) throw conflict("Position lifecycle changed");
    if (!brokerEnabled(rule.tsym)) return;
    if (stops.get(rule.tsym, null)) throw conflict("Disable the legacy symbol broker stop and confirm cancellation before enabling per-lot stops");
    const slices = groups(openLots(ctx));
    if (slices.some(group => group.members.some(lot => !lot.protectionEnabled))) {
      throw conflict("Entry protection settings require reconciliation before arming this lot group");
    }
    for (const group of slices) {
      const row = stops.list(rule.tsym).find(item =>
        item.groupId === group.groupId || group.members.some(lot => item.lotId === lot.lotId));
      await configureGroup(ctx, group,
        applyTrigger ? rule.slPrice : row?.trigger ?? group.anchor.stopLoss ?? rule.slPrice,
        applyTarget ? rule.targetPrice : row?.target ?? group.anchor.target ?? rule.targetPrice,
        applyTrailing ? rule.trailPoints : row?.step ?? rule.trailPoints);
    }
  }
  return {
    stops, exclusive, lotWise, load, configureRule, account, brokerEnabled, emergencyExit,
    stopForLot,
    async setTrigger(symbol: string, trigger: number) {
      const ctx = await load(symbol);
      const rows = stops.list(symbol);
      const slices = openLots(ctx);
      for (const group of groups(slices)) {
        const groupRows = rows.filter(row => row.groupId === group.groupId ||
          !row.groupId && group.members.some(lot => lot.lotId === row.lotId));
        if (groupRows.some(row => row.state !== "armed" || !row.orderId) ||
            !(groupRows.length === 1 && groupRows[0].groupId === group.groupId) &&
            groupRows.length !== group.members.length) {
          throw conflict("Wait for confirmed SL-LMT protection for every lot group before editing");
        }
      }
      const rule = store.get(symbol);
      const next = rule?.status === "armed" ? validateRule(symbol, { ...rule, slPrice: trigger }) : null;
      for (const row of rows) await stops.edit(row, { trigger });
      if (next) store.save(next);
    },
    async ensureBrokerStops(position, trades, orders) {
      const rule = store.get(position.tsym);
      store.setLotWise(account, position.tsym, true);
      if (!brokerEnabled(position.tsym) || rule?.status !== "armed" || stops.get(position.tsym, null) ||
          stops.list(position.tsym).some(row => row.pending || row.partial)) return;
      const ctx = await contractInfo(context(position, trades, orders));
      if (!store.matchesLifecycle(account, position, ctx.opening, rule)) return;
      for (const group of groups(openLots(ctx))) {
        const existing = stops.list(position.tsym).some(row =>
          row.groupId === group.groupId || group.members.some(lot => lot.lotId === row.lotId));
        if (existing || group.members.some(lot => !lot.protectionEnabled ||
          store.lotOptedOut(account, lot.lotId, ctx.lifecycle))) continue;
        await configureGroup(ctx, group, group.anchor.stopLoss ?? rule.slPrice,
          group.anchor.target ?? rule.targetPrice, rule.trailPoints);
      }
    },
    async setBrokerEnabled(symbol: string, enabled: boolean, stopPoints?: number) {
      if (!enabled) throw conflict("Broker SL-LMT protection cannot be disabled");
      const ctx = await load(symbol);
      if (stops.get(symbol, null)) throw conflict("Cancel the legacy symbol stop before enabling per-lot SL-LMT orders");
      const rule = store.get(symbol);
      if (!rule || rule.status !== "armed") throw conflict("Reconcile position protection before enabling broker SL-LMT");
      if (rule && !store.matchesLifecycle(account, ctx.position, ctx.opening, rule)) throw conflict("Position lifecycle changed");
      store.setLotWise(account, symbol, true);
      const slices = groups(openLots(ctx));
      if (slices.some(group => group.members.some(lot => !lot.protectionEnabled))) {
        throw conflict("Entry protection settings require reconciliation before arming this lot group");
      }
      const sign = ctx.opening.side === "long" ? 1 : -1;
      const configs = slices.map(group => ({
        group,
        trigger: group.anchor.stopLoss ?? rule?.slPrice ??
          (Number.isFinite(stopPoints) && stopPoints > 0 ? rounded(group.anchor.entryAveragePrice - sign * stopPoints) : null),
        target: group.anchor.target ?? rule.targetPrice,
      }));
      if (configs.some(c => c.trigger === null || c.trigger <= 0 || c.target === null || c.target <= 0)) {
        throw conflict("Set positive SL and virtual target levels before enabling broker SL-LMT");
      }
      // Persist intent before submitting; a partial/ambiguous batch remains visible and must not be blindly retried.
      store.setBrokerStopsEnabled(account, symbol, true);
      for (const { group, trigger, target } of configs) {
        await configureGroup(ctx, group, trigger, target, rule.trailPoints);
      }
    },
    async exitPrice(position) {
      if (Number.isFinite(Number(position.lp)) && Number(position.lp) > 0) return Number(position.lp);
      const quote = await brokerRead("GetQuotes", { exch: position.exch, token: position.token });
      if (quote?.stat !== "Ok" || !Number.isFinite(Number(quote.lp)) || Number(quote.lp) <= 0 ||
          String(quote.token) !== String(position.token)) throw conflict("No broker quote for the exit");
      return Number(quote.lp);
    },
    verifySnapshot(position, trades, orders) {
      const ctx = context(position, trades, orders);
      const rows = stops.list(position.tsym);
      const covered = rows.reduce((total, row) => {
        const order = orders.find(o => o.norenordno === row.orderId);
        const remaining = row.quantity - Number(order?.fillshares || 0);
        return total + Math.max(0, remaining);
      }, 0);
      if (covered > ctx.opening.quantity) throw conflict("Protective order quantity exceeds the open position");
      if (Number(position.ls) > 0 && !rows.some(row => row.kind === "emergency_exit")) syncLots(ctx);
      for (const row of rows) verifiedAt.set(row.id, Date.now());
    },
    invalidateSnapshots: () => verifiedAt.clear(),
    isBusy: (symbol: string) => locks.has(symbol),
    ownsSymbol: (symbol: string) => stops.list(symbol).length > 0,
    canAdvance(row) {
      const rule = store.get(row.symbol);
      const members = lots.listBySymbol(account, row.symbol).filter(lot =>
        row.groupId ? groupIdFor(lot) === row.groupId : row.lotId === lot.lotId);
      return Date.now() - (verifiedAt.get(row.id) ?? 0) < 15_000 &&
        !members.some(lot => lot.remainingQuantity > 0 && lot.virtualTargetTrailStep != null) &&
        row.step !== null && row.target !== null &&
        (rule ? rule.status === "armed" : row.lotId != null);
    },
    async observe(orders: StopOrderObservation[], snapshotStartedAt: number, positions, trades, symbol?: string) {
      const membersForStop = (row) => row.groupId
        ? lots.listBySymbol(account, row.symbol).filter(lot => groupIdFor(lot) === row.groupId)
        : row.lotId ? [lots.get(account, row.lotId)].filter(Boolean) : null;
      const recordFill = (row, lotIds: string | string[] | null, order: StopOrderObservation) => {
        if (order.filledQuantity > 0) {
          lots.applyProtectiveFill(account, `${row.exchange}:${row.product}:${row.symbol}`, row.symbol, lotIds,
            order.orderId, order.filledQuantity, order.averageFillPrice);
        }
      };
      for (const row of stops.list(symbol)) {
        if (row.account !== account) continue;
        const owned = orders.filter(o => o.tsym === row.symbol && o.exch === row.exchange &&
          o.prd === row.product && o.side === (row.side === "long" ? "S" : "B"));
        const order = owned.find(o => o.orderId === row.orderId);
        const validEmergencyOrder = row.kind !== "emergency_exit" || order &&
          snapshotStartedAt >= row.pending?.since && Date.now() - snapshotStartedAt <= 15_000 &&
          order.quantity === row.quantity && order.priceType === "LMT" && Number(order.price) === row.pending?.price;
        if (order && validEmergencyOrder) {
          recordFill(row, row.groupId ? membersForStop(row).map(lot => lot.lotId) : row.lotId, order);
        }
        const child = owned.find(o => o.orderId === row.partial?.orderId);
        if (child) recordFill(row, row.partial.selectedLotId ??
          (row.groupId ? membersForStop(row).map(lot => lot.lotId) : row.lotId), child);
      }
      await stops.observe(orders, (row, order) => {
        if (order.role === "partial_exit") {
          recordFill(row, row.partial.selectedLotId ??
            (row.groupId ? membersForStop(row).map(lot => lot.lotId) : row.lotId), order);
          return;
        }
        recordFill(row, row.groupId ? membersForStop(row).map(lot => lot.lotId) : row.lotId, order);
        if (row.kind === "emergency_exit") {
          for (const lot of membersForStop(row) ?? []) store.disableEntryLot(account, lot.lotId, row.lifecycle);
          return;
        }
        if (row.groupId) {
          const members = membersForStop(row) ?? [];
          for (const lot of members) {
            store.disableEntryLot(account, lot.lotId, row.lifecycle);
            const current = lots.get(account, lot.lotId);
            if (current?.remainingQuantity > 0) {
              lots.updateProtection(account, lot.lotId, {
                stopLoss: row.trigger, target: row.target, protectionEnabled: true, monitor: "server",
              });
              lots.releaseExit(account, lot.lotId, `Broker stop ${order.status}; awaiting a replacement SL-LMT`);
              if (row.pending?.kind === "exit" || order.filledQuantity > 0) {
                store.enableEntryLot(account, lot.lotId);
              }
            }
          }
        } else if (row.lotId) {
          store.disableEntryLot(account, row.lotId, row.lifecycle);
          const lot = lots.get(account, row.lotId);
          if (lot?.remainingQuantity > 0) {
            lots.updateProtection(account, lot.lotId, {
              stopLoss: row.trigger, target: row.target, protectionEnabled: true, monitor: "server",
            });
            lots.releaseExit(account, lot.lotId, `Broker stop ${order.status}; awaiting a replacement SL-LMT`);
            if (row.pending?.kind === "exit" || order.filledQuantity > 0) {
              store.enableEntryLot(account, lot.lotId);
            }
          }
        } else {
          const matching = positions.filter(p => p.tsym === row.symbol && p.exch === row.exchange && p.prd === row.product);
          if (order.filledQuantity > 0 || (matching.length === 1 && Number(matching[0].netqty) === 0)) {
            const remaining = lots.listBySymbol(account, row.symbol).filter(l =>
              l.positionId === `${row.exchange}:${row.product}:${row.symbol}` && l.remainingQuantity > 0);
            if (matching.length !== 1 && !(matching.length === 0 && order.filledQuantity === order.quantity && !remaining.length)) {
              throw conflict("Waiting for the position book to confirm broker stop fills");
            }
            const position = matching[0];
            const opening = position ? reconstructOpeningFill(position, trades, tradingDay()) : { status: "flat" as const };
            if (opening.status === "flat") {
              for (const lot of remaining) lots.closeLot(account, lot.lotId);
            } else {
              const identity = JSON.stringify([account, position.exch, position.prd, position.token, opening.openingOrderId, opening.openingFillId]);
              if (row.lifecycle !== identity) throw conflict("Broker stop fill belongs to a different position lifecycle");
              if (Number(position.ls) > 0) syncLots({ position, trades, opening });
            }
            for (const lot of lots.listBySymbol(account, row.symbol)) {
              if (lot.remainingQuantity && !lot.executionIntentId && lot.status === "EXIT_PARTIALLY_FILLED" &&
                  lot.exitOrderIds.includes(order.orderId)) lots.releaseExit(account, lot.lotId, `Broker stop ${order.status}`);
            }
          }
          for (const entry of store.trailingEntries(account).filter(e => e.symbol === row.symbol)) store.forgetEntry(account, entry.orderId);
        }
        // A lot cancellation releases only its own scope; siblings retain their broker orders.
      }, snapshotStartedAt, symbol);
      for (const row of stops.list(symbol).filter(row => row.state === "armed" || row.state === "working")) {
        const matching = positions.filter(p => p.tsym === row.symbol && p.exch === row.exchange && p.prd === row.product);
        if (matching.length === 1 && Number(matching[0].netqty) === 0 && !locks.has(row.symbol)) {
          // A separate broker-side close can leave a resting stop capable of opening a reverse position.
          const flat = reconstructOpeningFill(matching[0], trades, tradingDay());
          if (flat.status === "flat" && row.instrument === `${row.exchange}|${matching[0].token}` &&
              trades.some(t => t.tsym === row.symbol && t.exch === row.exchange && t.prd === row.product &&
                row.lifecycle === JSON.stringify([account, t.exch, t.prd, matching[0].token, t.norenordno, t.flid]))) {
            await stops.disable(row);
          }
          continue;
        }
        if (row.state !== "armed") continue;
        if (row.groupId) {
          for (const lot of membersForStop(row) ?? []) {
            if (row.trigger !== lot.stopLoss || row.target !== lot.target) {
              lots.updateProtection(account, lot.lotId, { stopLoss: row.trigger, target: row.target, monitor: "server" });
            }
          }
        } else if (row.lotId) {
          const lot = lots.get(account, row.lotId);
          if (lot && (row.trigger !== lot.stopLoss || row.target !== lot.target)) {
            lots.updateProtection(account, row.lotId, { stopLoss: row.trigger, target: row.target, monitor: "server" });
          }
        } else {
          const rule = store.get(row.symbol);
          if (rule?.mode === "target_trail" && (row.trigger !== rule.slPrice || row.target !== rule.targetPrice)) {
            store.updateProgress(row.symbol, rule.rev, row.trigger, row.target);
          }
        }
      }
    },
    async setLotWise(symbol: string, enabled: boolean) {
      if (!enabled) throw conflict("Lot-wise protection cannot be disabled");
      if (lotWise(symbol) === enabled) return;
      const ctx = await load(symbol);
      const rule = store.get(symbol);
      if (rule && !["armed", "closed"].includes(rule.status)) throw conflict("Position exit or reconciliation is in progress");
      const slices = openLots(ctx);
      if (!rule && enabled) store.clearMissingConfiguration(account, symbol);
      if (enabled && rule?.status === "armed") {
        for (const lot of slices) lots.updateProtection(account, lot.lotId, {
          stopLoss: lot.stopLoss ?? rule.slPrice, target: lot.target ?? rule.targetPrice, monitor: rule.monitor,
        });
      }
      store.setLotWise(account, symbol, enabled);
    },
    async configureLot(lot, patch) {
      if (!brokerEnabled(lot.symbol)) throw conflict("Enable broker SL-LMT for this symbol before configuring a broker lot stop");
      const ctx = await load(lot.symbol);
      store.setLotWise(account, lot.symbol, true);
      const verifiedLots = openLots(ctx);
      const verified = verifiedLots.find(l => l.lotId === lot.lotId);
      if (!verified || !ctx.trades.some(t => t.norenordno === verified.entryOrderId)) throw conflict("Lot opening fill not found");
      const group = groups(verifiedLots).find(item => item.groupId === groupIdFor(verified));
      if (!group) throw conflict("Lot group is not available");
      if (group.members.some(member => member.virtualTrailPendingStop != null)) {
        throw conflict("Virtual SL or target trailing is awaiting broker reconciliation");
      }
      const row = stops.list(lot.symbol).find(item =>
        item.groupId === group.groupId || group.members.some(member => item.lotId === member.lotId));
      if (row && row.target === null && row.step === null && Object.keys(patch).every(key => key === "stopLoss")) {
        await stops.edit(row, { trigger: patch.stopLoss });
        return;
      }
      const rule = store.get(lot.symbol);
      const trigger = patch.stopLoss ?? row?.trigger ?? group.anchor.stopLoss ?? rule?.slPrice;
      const target = Object.hasOwn(patch, "target")
        ? patch.target
        : row?.target ?? group.anchor.target ?? rule?.targetPrice;
      const step = patch.targetTrailing === false ? null : patch.trailPoints ?? row?.step ?? rule?.trailPoints;
      const targetOnProfitSide = verified.side === "long" ? target > trigger : target < trigger;
      if (!(Number.isFinite(trigger) && trigger > 0) || !(Number.isFinite(target) && target > 0 && targetOnProfitSide) ||
          !(Number.isFinite(step) && step > 0)) {
        throw conflict("A positive SL, virtual target, and target-trailing step are required");
      }
      await configureGroup(ctx, group, trigger, target, step);
    },
    async validateManualGroupStop(lot, quantity: number, trigger: number, limit: number) {
      const startedAt = Date.now();
      const ctx = await load(lot.symbol);
      if (Date.now() - startedAt > 15000) throw conflict("Broker snapshot is stale; manual stop was not sent");
      const verified = openLots(ctx).find(member => member.lotId === lot.lotId);
      if (!verified || verified.side !== ctx.opening.side ||
          groupMembers(verified).reduce((sum, member) => sum + member.remainingQuantity, 0) !== quantity ||
          stops.list(lot.symbol).some(row => row.groupId === groupIdFor(verified) ||
            groupMembers(verified).some(member => member.lotId === row.lotId))) {
        throw conflict("Manual stop no longer uniquely covers an unprotected entry group");
      }
      validateBrokerStop({ ...spec(ctx, verified, trigger, null, null, groupIdFor(verified), quantity), limit });
    },
    isVirtualUpdatePending(lotId: string | null) {
      const lot = lotId && lots.get(account, lotId);
      return !!lot && groupMembers(lot).some(member => member.virtualTrailPendingStop != null);
    },
    async attachLotStop(lot, orderId: string, snapshot?: { position; trades; orders; startedAt: number }) {
      const existing = stops.list(lot.symbol).find(row =>
        row.groupId === groupIdFor(lot) || groupMembers(lot).some(member => member.lotId === row.lotId));
      if (existing) {
        if (existing.orderId === orderId && existing.groupId === groupIdFor(lot)) return existing;
        throw conflict("This group already has broker protection; edit its existing order instead");
      }
      if (store.manualStopIntents(account).some(intent => {
        if (intent.order_id !== orderId || !intent.lot_id) return false;
        const linked = lots.get(account, String(intent.lot_id));
        return !linked || linked.positionId !== lot.positionId || groupIdFor(linked) !== groupIdFor(lot);
      })) throw conflict("Selected stop is already associated with a different entry group");
      const startedAt = snapshot?.startedAt ?? Date.now();
      const ctx = snapshot
        ? await contractInfo(context(snapshot.position, snapshot.trades, snapshot.orders, orderId))
        : await load(lot.symbol, orderId);
      const fills = aggregateFills(ctx.trades);
      if (new Set(ctx.orders.map(order => order.norenordno)).size !== ctx.orders.length ||
          orderFillMismatch(ctx.orders, fills)) throw conflict("Broker order and trade snapshots disagree");
      const verified = openLots(ctx).find(member => member.lotId === lot.lotId);
      if (!verified || verified.side !== ctx.opening.side) throw conflict("Entry group no longer matches the position");
      const members = groupMembers(verified);
      const order = ctx.orders.find(item => item.norenordno === orderId);
      if (!order || String(order.token) !== String(ctx.position.token)) {
        throw conflict("Selected stop does not match the group's instrument");
      }
      const row = stops.attach({
        ...spec(ctx, verified, Number(order.trgprc), null, null, groupIdFor(verified),
          members.reduce((sum, member) => sum + member.remainingQuantity, 0)),
        limit: Number(order.prc),
      }, {
        orderId, tsym: order.tsym, exch: order.exch, prd: order.prd, side: order.trantype,
        status: order.status, quantity: Number(order.qty), filledQuantity: Number(order.fillshares || 0),
        averageFillPrice: null, remarks: order.remarks, priceType: order.prctyp,
        triggerPrice: order.trgprc, price: order.prc, ret: order.ret,
      }, startedAt);
      for (const member of members) lots.updateProtection(account, member.lotId, {
        stopLoss: row.trigger, protectionEnabled: true, monitor: "server",
      });
      store.clearManualStopOrder(account, orderId);
      return row;
    },
    async syncVirtualStop(lot, value: number, orderId?: string) {
      if (orderId) await this.attachLotStop(lot, orderId);
      if (stops.get(lot.symbol, null)) throw conflict("A shared broker stop cannot be edited for a single group");
      const members = groupMembers(lot);
      const ids = new Set(members.map(member => member.lotId));
      let rows = stops.list(lot.symbol).filter(row => row.groupId === groupIdFor(lot) || ids.has(row.lotId));
      if (!rows.length) {
        if (store.hasManualStops(account, lot.symbol)) {
          throw conflict("Link the group's manual SL-LMT before synchronizing its virtual SL");
        }
        return lots.setVirtualLevelGroup(account, lot.lotId, "stop", value);
      }
      const startedAt = Date.now();
      const ctx = await load(lot.symbol);
      if (Date.now() - startedAt > 15000) throw conflict("Broker snapshot is stale; SL update was not sent");
      const fills = aggregateFills(ctx.trades);
      if (new Set(ctx.orders.map(order => order.norenordno)).size !== ctx.orders.length ||
          orderFillMismatch(ctx.orders, fills)) throw conflict("Broker order and trade snapshots disagree");
      await this.observe(stopOrderObservations(ctx.orders, fills), startedAt, [ctx.position], ctx.trades, lot.symbol);
      const verified = openLots(ctx);
      rows = rows.map(row => stops.get(row.symbol, row.lotId));
      if (rows.some(row => !row || row.state !== "armed" || row.pending || row.partial || row.side !== lot.side) ||
          rows.reduce((sum, row) => sum + row.quantity - row.filledQuantity, 0) !==
            verified.filter(member => ids.has(member.lotId)).reduce((sum, member) => sum + member.remainingQuantity, 0)) {
        throw conflict("Broker stop is unconfirmed or does not cover the group");
      }
      if (rows.every(row => row.trigger === value)) return lots.setVirtualLevelGroup(account, lot.lotId, "stop", value);
      // A null pending target distinguishes a manual SL edit from target trailing.
      lots.updateVirtualGroup(account, lot.lotId, { pendingStop: value, pendingTarget: null });
      try {
        for (const row of rows) await stops.edit(row, { trigger: value });
      } catch (error) {
        if (rows.every(row => {
          const current = stops.get(row.symbol, row.lotId);
          return current?.state === "armed" && !current.pending;
        })) lots.updateVirtualGroup(account, lot.lotId, { pendingStop: null, pendingTarget: null }, true);
        throw error;
      }
      return members.map(member => lots.get(account, member.lotId));
    },
    async disableSymbol(symbol: string) {
      for (const row of stops.list(symbol)) await stops.disable(row);
    },
    async onEntry(entry, position, trades, orders) {
      const matches = orders.filter(o => (o.norenordno === entry.orderId || o.remarks === entry.orderId) && o.tsym === entry.symbol);
      if (matches.length > 1) throw conflict("Cannot identify the protected entry order");
      if (!matches.length) return;
      const matchingOrder = matches[0];
      if (entry.orderId !== matchingOrder.norenordno) {
        store.bindEntry(account, entry.orderId, matchingOrder.norenordno);
        entry.orderId = matchingOrder.norenordno;
      }
      const { settings } = entry;
      const fills = trades.filter(t => t.norenordno === entry.orderId && t.tsym === entry.symbol);
      const finish = () => store.forgetEntry(account, entry.orderId);
      if (!fills.length) {
        if (getOrderState(matchingOrder) === "final") finish();
        return;
      }
      if (!position) throw conflict("Entry has fills but its open position is not yet verified");
      const ctx = await contractInfo(context(position, trades, orders));
      const sign = ctx.opening.side === "long" ? 1 : -1;
      if (matchingOrder.trantype !== (sign > 0 ? "B" : "S")) { finish(); return; }
      const firstFill = trades.find(t => t.norenordno === ctx.opening.openingOrderId && t.flid === ctx.opening.openingFillId);
      if (!fills.some(fill => fill.fltm >= firstFill.fltm)) { finish(); return; }
      let rule = store.get(entry.symbol);
      if (settings.resizeOnly && (!stops.list(entry.symbol).length || !rule)) { finish(); return; }
      if (rule && rule.status !== "closed" && !store.matchesLifecycle(account, position, ctx.opening, rule)) {
        throw conflict("Entry lifecycle changed before protection was armed");
      }
      const entryGroups = groups(openLots(ctx).filter(l => l.entryOrderId === entry.orderId));
      if (!settings.resizeOnly) {
        for (const group of entryGroups) {
          const stop = Math.max(0.05, rounded(group.anchor.entryAveragePrice - sign * settings.stopPoints));
          const target = rounded(group.anchor.entryAveragePrice + sign * settings.targetPoints);
          if (!Number.isFinite(stop) || !Number.isFinite(target) || target <= 0 ||
              Math.round(settings.trailPoints * 100) <= 0) {
            throw conflict("Cannot initialize virtual protection from the entry fill and configured distances");
          }
          lots.initializeVirtualEntryGroup(account, group.anchor.lotId, {
            stop, target, step: settings.trailPoints,
          });
        }
      }
      const defaultTriggers = new Map<number, { trigger: number; limit?: number }>();
      const defaultTrigger = async (price: number) => {
        const raw = rounded(price - sign * settings.stopPoints);
        const tick = Number(ctx.position.ti);
        if (sign < 0 || raw >= 1 + tick) return { trigger: raw };
        const cached = defaultTriggers.get(raw);
        if (cached) return cached;
        const started = Date.now();
        let quote;
        try {
          quote = await brokerRead("GetQuotes", { exch: position.exch, token: position.token });
        } catch (error) {
          console.error("Unable to verify low-price broker SL-LMT quote", { code: error.code });
          throw conflict(ENTRY_QUOTE_REQUIRED);
        }
        const quoteAt = quoteTimestamp(quote?.request_time);
        const bid = Number(quote?.bp1);
        const depth = Number(quote?.bq1);
        const ltp = Number(quote?.lp);
        const lower = Number(quote?.lc);
        const upper = Number(quote?.uc);
        const minimum = rounded(Math.ceil((lower - 1e-8) / tick) * tick);
        const trigger = rounded(Math.max(minimum, Math.ceil((raw - 1e-8) / tick) * tick));
        if (quote?.stat !== "Ok" || quote.exch !== position.exch || quote.tsym !== entry.symbol ||
            String(quote.token) !== String(position.token) || Number(quote.ti) !== tick ||
            Date.now() - started > 5_000 || !Number.isFinite(quoteAt) ||
            quoteAt < started - 5_000 || quoteAt > Date.now() + 1_000 ||
            !Number.isFinite(bid) || !Number.isFinite(depth) || depth <= 0 || !Number.isFinite(ltp) ||
            bid < trigger + tick - 1e-8 || ltp < trigger + tick - 1e-8 ||
            !Number.isFinite(lower) || !Number.isFinite(upper) ||
            lower <= 0 || upper < Math.max(bid, ltp)) {
          throw conflict(ENTRY_QUOTE_REQUIRED);
        }
        const terms = { trigger, limit: minimum };
        defaultTriggers.set(raw, terms);
        return terms;
      };
      if (!rule || rule.status === "closed") {
        const price = ctx.opening.openingPrice;
        const fresh = validateRule(entry.symbol, { instrument: `${position.exch}|${position.token}`, side: ctx.opening.side,
          entry: price, mode: settings.targetTrailing === false ? "static" : "target_trail",
          slPrice: (await defaultTrigger(price)).trigger,
          slPoints: settings.stopPoints, targetPrice: settings.targetPoints === null ? null : rounded(price + sign * settings.targetPoints),
          trailPoints: settings.targetTrailing === false ? null : settings.trailPoints, monitor: settings.monitor });
        if (!rule) {
          store.clearMissingConfiguration(account, entry.symbol);
          store.clearEntryQuoteWarning(account, entry.symbol);
        }
        rule = store.saveDefault(account, position.prd, ctx.opening, fresh, rule?.rev ?? null);
      }
      if (!store.matchesLifecycle(account, position, ctx.opening, rule)) throw conflict("Entry lifecycle changed before protection was armed");
      if (rule.status === "reconciliation_required") {
        if (getOrderState(matchingOrder) === "final") finish();
        return;
      }
      if (stops.list(entry.symbol).some(r => r.pending || r.partial)) return;
      store.setLotWise(account, entry.symbol, true);
      if (brokerEnabled(entry.symbol)) {
        for (const group of entryGroups) {
          const prior = stops.list(entry.symbol).find(row =>
            row.groupId === group.groupId || group.members.some(lot => row.lotId === lot.lotId));
          if (!prior && group.members.some(lot => store.lotOptedOut(account, lot.lotId, ctx.lifecycle))) continue;
          const terms: { trigger: number; limit?: number } = prior ? { trigger: prior.trigger } : settings.resizeOnly
            ? { trigger: rule.slPrice } : await defaultTrigger(group.anchor.entryAveragePrice);
          const current = lots.get(account, group.anchor.lotId);
          const synchronizeDefault = !prior && !settings.resizeOnly && current.virtualTrailPendingStop == null &&
            current.virtualStopLoss === Math.max(0.05, rounded(group.anchor.entryAveragePrice - sign * settings.stopPoints)) &&
            current.virtualStopLoss !== terms.trigger;
          if (synchronizeDefault) lots.updateVirtualGroup(account, group.anchor.lotId, {
            pendingStop: terms.trigger, pendingTarget: null,
          });
          try {
            await configureGroup(ctx, group,
              terms.trigger,
              prior?.target ?? (settings.resizeOnly ? rule.targetPrice :
                rounded(group.anchor.entryAveragePrice + sign * settings.targetPoints)),
              prior?.step ?? settings.trailPoints ?? rule.trailPoints, true, terms.limit);
          } catch (error) {
            if (synchronizeDefault && !stops.list(entry.symbol).some(row => row.groupId === group.groupId)) {
              lots.updateVirtualGroup(account, group.anchor.lotId, { pendingStop: null, pendingTarget: null }, true);
            }
            throw error;
          }
        }
      }
      if (getOrderState(matchingOrder) === "final") finish();
    },
  };
}
export type TrailingProtection = ReturnType<typeof createTrailingProtection>;
