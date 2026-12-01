import axios from "axios";
import { reconstructOpeningFill } from "../domain/positionLifecycle.js";
import { isLotExitPending, planLotSync } from "../domain/lotSync.js";
import { asBook, getOrderState } from "./reconciliationService.js";
import { createBrokerStops, type StopOrderObservation } from "./brokerStops.js";
import { validateRule } from "../stores/riskStore.js";

const conflict = (message: string) => Object.assign(new Error(message), { status: 409 });
const rounded = (price: number) => Number(price.toFixed(2));
const day = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
export function entryTrailSettings(raw: unknown) {
  if (typeof raw !== "string") throw conflict("Invalid target trailing entry settings");
  let settings;
  try { settings = JSON.parse(raw); } catch { throw conflict("Invalid target trailing entry settings"); }
  if (!settings || !["ui", "server"].includes(settings.monitor) ||
      !Number.isFinite(settings.stopPoints) || settings.stopPoints <= 0 ||
      (settings.targetPoints !== null && (!Number.isFinite(settings.targetPoints) || settings.targetPoints <= 0)) ||
      (settings.targetTrailing !== undefined && typeof settings.targetTrailing !== "boolean") ||
      (settings.targetTrailing !== false &&
        (!Number.isFinite(settings.trailPoints) || settings.trailPoints <= 0 || settings.targetPoints === null))) {
    throw conflict("Protection requires positive stop points; target trailing also requires target and trailing points");
  }
  return settings;
}

export function createTrailingProtection({ store, lots, getSession, account, tradingDay = day }) {
  const stops = createBrokerStops({ db: store.db, getSession, beforePartialExit: async row => {
    const ctx = await load(row.symbol);
    const current = ctx.orders.find(o => o.norenordno === row.orderId);
    const lotId = row.partial.selectedLotId;
    return ctx.lifecycle === row.lifecycle && ctx.opening.quantity === row.quantity + row.partial.quantity &&
      String(current?.status ?? current?.ordstatus).toUpperCase().replace(/ /g, "_") === "TRIGGER_PENDING" &&
      Number(current.qty) === row.quantity && Number(current.fillshares || 0) === 0 &&
      (!lotId || lots.get(account, lotId)?.remainingQuantity === row.partial.quantity);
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
  const load = async (symbol: string) => {
    const book = async (name: string, fields) => asBook(await brokerRead(name, fields), name);
    const positions = (await book("PositionBook", { actid: account })).filter(p => p.tsym === symbol && Number(p.netqty) !== 0);
    if (positions.length !== 1) throw conflict("No unique open Flattrade position; reconcile before trading");
    const position = positions[0];
    const trades = await book("TradeBook", { actid: account });
    const orders = await book("OrderBook", { prd: position.prd });
    return contractInfo(context(position, trades, orders));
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
  function context(position, trades, orders) {
    const opening = reconstructOpeningFill(position, trades, tradingDay());
    if (opening.status !== "open" || !["NFO", "BFO"].includes(position.exch) || !["M", "I"].includes(position.prd)) {
      throw conflict("Broker stops require a verified open derivatives position");
    }
    const symbol = position.tsym;
    const active = stops.list(symbol);
    const exitSide = opening.side === "long" ? "S" : "B";
    if (orders.some(o => o.tsym === symbol && o.exch === position.exch && o.prd === position.prd &&
        o.trantype === exitSide && getOrderState(o) !== "final" &&
        !active.some(s => s.orderId === o.norenordno || s.partial?.orderId === o.norenordno) &&
        !(lotWise(symbol) && lots.listBySymbol(account, symbol).some(l => l.brokerOrderId === o.norenordno)))) {
      throw conflict("A conflicting exit order is active; reconcile before changing protection");
    }
    const lifecycle = JSON.stringify([account, position.exch, position.prd, position.token, opening.openingOrderId, opening.openingFillId]);
    if (active.some(row => row.lifecycle !== lifecycle)) throw conflict("Broker protection belongs to a different position lifecycle");
    return { position, opening, trades, lifecycle, orders };
  }
  const syncLots = ({ position, trades }) => {
    const lotSize = Number(position.ls);
    if (!Number.isSafeInteger(lotSize) || lotSize < 1) throw conflict("Broker contract lot size is unavailable");
    const previous = lots.listBySymbol(account, position.tsym);
    const plan = planLotSync({ position, trades, lotSize, existingLots: previous });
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
    return result;
  };
  const spec = (ctx, lot, trigger, target, step) => ({
    symbol: ctx.position.tsym, lotId: lot?.lotId ?? null, exchange: ctx.position.exch, product: ctx.position.prd,
    instrument: `${ctx.position.exch}|${ctx.position.token}`, side: ctx.opening.side,
    quantity: lot?.remainingQuantity ?? ctx.opening.quantity, trigger, target, step,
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
  async function configureRule(rule, ctx, { applyTrigger = false, applyTrailing = true, applyTarget = true } = {}) {
    if (!store.matchesLifecycle(account, ctx.position, ctx.opening, rule)) throw conflict("Position lifecycle changed");
    if (!brokerEnabled(rule.tsym)) return;
    if (stops.get(rule.tsym, null)) throw conflict("Disable the legacy symbol broker stop and confirm cancellation before enabling per-lot stops");
    for (const lot of openLots(ctx)) {
      const row = stops.get(rule.tsym, lot.lotId);
      await configure(ctx, lot, applyTrigger ? rule.slPrice : row?.trigger ?? (lotWise(rule.tsym) ? lot.stopLoss ?? rule.slPrice : rule.slPrice),
        lotWise(rule.tsym) || !applyTarget ? row?.target ?? lot.target ?? rule.targetPrice : rule.targetPrice,
        applyTrailing ? rule.mode === "target_trail" ? rule.trailPoints : null : row?.step ?? null);
    }
  }
  return {
    stops, exclusive, lotWise, load, configureRule, account, brokerEnabled,
    async setTrigger(symbol: string, trigger: number) {
      const ctx = await load(symbol);
      const rows = stops.list(symbol);
      const slices = openLots(ctx);
      if (!rows.length || rows.length !== slices.length ||
          rows.some(row => row.lotId === null || row.state !== "armed" || !row.orderId ||
            !slices.some(lot => lot.lotId === row.lotId))) {
        throw conflict("Wait for a confirmed SL-LMT order for every open lot before editing all triggers");
      }
      const rule = store.get(symbol);
      const next = rule?.status === "armed" ? validateRule(symbol, { ...rule, slPrice: trigger }) : null;
      for (const row of rows) await stops.edit(row, { trigger });
      if (next) store.save(next);
    },
    async ensureBrokerStops(position, trades, orders) {
      const rule = store.get(position.tsym);
      if (!brokerEnabled(position.tsym) || rule?.status !== "armed" || rule.mode === "trailing_sl" || rule.slPrice == null ||
          stops.get(position.tsym, null) || stops.list(position.tsym).some(row => row.pending || row.partial)) return;
      const ctx = await contractInfo(context(position, trades, orders));
      if (!store.matchesLifecycle(account, position, ctx.opening, rule)) return;
      for (const lot of openLots(ctx)) {
        if (stops.get(position.tsym, lot.lotId) || store.lotOptedOut(account, lot.lotId, ctx.lifecycle)) continue;
        await configure(ctx, lot, lot.stopLoss ?? rule.slPrice, lot.target ?? rule.targetPrice,
          rule.mode === "target_trail" ? rule.trailPoints : null);
      }
    },
    async setBrokerEnabled(symbol: string, enabled: boolean, stopPoints?: number) {
      if (!enabled) {
        store.setBrokerStopsEnabled(account, symbol, false);
        for (const row of stops.list(symbol)) await stops.disable(row);
        return;
      }
      const ctx = await load(symbol);
      if (stops.get(symbol, null)) throw conflict("Cancel the legacy symbol stop before enabling per-lot SL-LMT orders");
      const rule = store.get(symbol);
      if (rule && rule.status !== "armed") throw conflict("Reconcile position protection before enabling broker SL-LMT");
      if (rule?.mode === "trailing_sl") throw conflict("Convert virtual Trailing Stoploss to a fixed SL before enabling broker SL-LMT");
      if (rule && !store.matchesLifecycle(account, ctx.position, ctx.opening, rule)) throw conflict("Position lifecycle changed");
      const slices = openLots(ctx);
      const sign = ctx.opening.side === "long" ? 1 : -1;
      const configs = slices.map(lot => ({
        lot,
        trigger: (lotWise(symbol) ? lot.stopLoss : rule?.slPrice) ??
          (Number.isFinite(stopPoints) && stopPoints > 0 ? rounded(lot.entryAveragePrice - sign * stopPoints) : null),
        target: lotWise(symbol) ? lot.target ?? rule?.targetPrice ?? null : rule?.targetPrice ?? lot.target ?? null,
      }));
      if (configs.some(c => c.trigger === null || c.trigger <= 0)) {
        throw conflict("Set a positive SL trigger or stop-loss distance before enabling broker SL-LMT");
      }
      // Persist intent before submitting; a partial/ambiguous batch remains visible and must not be blindly retried.
      store.setBrokerStopsEnabled(account, symbol, true);
      for (const { lot, trigger, target } of configs) {
        await configure(ctx, lot, trigger, target, rule?.mode === "target_trail" ? rule.trailPoints : null);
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
      if (Number(position.ls) > 0) syncLots(ctx);
      for (const row of rows) verifiedAt.set(row.id, Date.now());
    },
    invalidateSnapshots: () => verifiedAt.clear(),
    isBusy: (symbol: string) => locks.has(symbol),
    ownsSymbol: (symbol: string) => stops.list(symbol).length > 0,
    canAdvance(row) {
      const rule = store.get(row.symbol);
      return Date.now() - (verifiedAt.get(row.id) ?? 0) < 15_000 &&
        row.step !== null && row.target !== null &&
        (rule ? rule.status === "armed" : row.lotId != null);
    },
    async observe(orders: StopOrderObservation[], snapshotStartedAt: number, positions, trades) {
      const recordFill = (row, lotId: string | null, order: StopOrderObservation) => {
        if (order.filledQuantity > 0) {
          lots.applyProtectiveFill(account, `${row.exchange}:${row.product}:${row.symbol}`, row.symbol, lotId ?? null,
            order.orderId, order.filledQuantity, order.averageFillPrice);
        }
      };
      for (const row of stops.list()) {
        if (row.account !== account) continue;
        const owned = orders.filter(o => o.tsym === row.symbol && o.exch === row.exchange &&
          o.prd === row.product && o.side === (row.side === "long" ? "S" : "B"));
        const order = owned.find(o => o.orderId === row.orderId);
        if (order) recordFill(row, row.lotId, order);
        const child = owned.find(o => o.orderId === row.partial?.orderId);
        if (child) recordFill(row, row.partial.selectedLotId, child);
      }
      await stops.observe(orders, (row, order) => {
        if (order.role === "partial_exit") {
          recordFill(row, row.partial.selectedLotId, order);
          return;
        }
        recordFill(row, row.lotId, order);
        if (row.lotId) {
          store.disableEntryLot(account, row.lotId, row.lifecycle);
          const lot = lots.get(account, row.lotId);
          if (lot?.remainingQuantity > 0) {
            lots.updateProtection(account, lot.lotId, { stopLoss: row.trigger, target: row.target, protectionEnabled: true });
            lots.releaseExit(account, lot.lotId, `Broker stop ${order.status}; remaining lot uses virtual protection`);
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
              if (Number(position.ls) > 0) syncLots({ position, trades });
            }
            for (const lot of lots.listBySymbol(account, row.symbol)) {
              if (lot.remainingQuantity && !lot.executionIntentId && lot.status === "EXIT_PARTIALLY_FILLED" &&
                  lot.exitOrderIds.includes(order.orderId)) lots.releaseExit(account, lot.lotId, `Broker stop ${order.status}`);
            }
          }
          for (const entry of store.trailingEntries(account).filter(e => e.symbol === row.symbol)) store.forgetEntry(account, entry.orderId);
        }
        // A lot cancellation releases only its own scope; siblings retain their broker orders.
        if (!row.lotId) store.restoreVirtualLevels(row.symbol, row.trigger, row.target);
      }, snapshotStartedAt);
      for (const row of stops.list().filter(row => row.state === "armed" || row.state === "working")) {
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
        if (row.lotId) {
          const lot = lots.get(account, row.lotId);
          if (lot && (row.trigger !== lot.stopLoss || row.target !== lot.target)) {
            lots.updateProtection(account, row.lotId, { stopLoss: row.trigger, target: row.target });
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
      if (lotWise(symbol) === enabled) return;
      const ctx = await load(symbol);
      const rule = store.get(symbol);
      if (enabled && rule?.mode === "trailing_sl") {
        throw conflict("Convert the symbol trailing stop-loss to a fixed SL before enabling Lot-wise");
      }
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
      const row = stops.get(lot.symbol, lot.lotId);
      if (!brokerEnabled(lot.symbol)) throw conflict("Enable broker SL-LMT for this symbol before configuring a broker lot stop");
      const ctx = await load(lot.symbol);
      const verified = openLots(ctx).find(l => l.lotId === lot.lotId);
      if (!verified || !ctx.trades.some(t => t.norenordno === verified.entryOrderId)) throw conflict("Lot opening fill not found");
      await configure(ctx, verified, patch.stopLoss ?? row?.trigger ?? lot.stopLoss,
        Object.hasOwn(patch, "target") ? patch.target : row?.target ?? lot.target,
        patch.targetTrailing === false ? null : patch.trailPoints ?? row?.step ?? null);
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
      if (!fills.length || !position) {
        if (getOrderState(matchingOrder) === "final") finish();
        return;
      }
      const ctx = await contractInfo(context(position, trades, orders));
      const sign = ctx.opening.side === "long" ? 1 : -1;
      if (matchingOrder.trantype !== (sign > 0 ? "B" : "S")) { finish(); return; }
      const firstFill = trades.find(t => t.norenordno === ctx.opening.openingOrderId && t.flid === ctx.opening.openingFillId);
      if (!fills.some(fill => fill.fltm >= firstFill.fltm)) { finish(); return; }
      let rule = store.get(entry.symbol);
      if (settings.resizeOnly && (!stops.list(entry.symbol).length || !rule)) { finish(); return; }
      if (!rule || rule.status === "closed") {
        if (!rule) store.clearMissingConfiguration(account, entry.symbol);
        const price = ctx.opening.openingPrice;
        const fresh = validateRule(entry.symbol, { instrument: `${position.exch}|${position.token}`, side: ctx.opening.side,
          entry: price, mode: settings.targetTrailing === false ? "static" : "target_trail",
          slPrice: rounded(price - sign * settings.stopPoints),
          slPoints: settings.stopPoints, targetPrice: settings.targetPoints === null ? null : rounded(price + sign * settings.targetPoints),
          trailPoints: settings.targetTrailing === false ? null : settings.trailPoints, monitor: settings.monitor });
        rule = store.saveDefault(account, position.prd, ctx.opening, fresh, rule?.rev ?? null);
      }
      if (!store.matchesLifecycle(account, position, ctx.opening, rule)) throw conflict("Entry lifecycle changed before protection was armed");
      if (rule.status === "reconciliation_required" || stops.list(entry.symbol).some(r => r.pending || r.partial)) return;
      if (brokerEnabled(entry.symbol)) {
        for (const lot of openLots(ctx).filter(l => l.entryOrderId === entry.orderId)) {
          const prior = stops.get(entry.symbol, lot.lotId);
          if (!prior && store.lotOptedOut(account, lot.lotId, ctx.lifecycle)) continue;
          await configure(ctx, lot, prior?.trigger ?? (settings.resizeOnly ? rule.slPrice : rounded(lot.entryAveragePrice - sign * settings.stopPoints)),
            prior?.target ?? (settings.resizeOnly ? rule.targetPrice : settings.targetPoints === null ? null :
              rounded(lot.entryAveragePrice + sign * settings.targetPoints)),
            prior ? prior.step : settings.resizeOnly ? rule.trailPoints : settings.targetTrailing === false ? null : settings.trailPoints);
          if (!prior) lots.updateProtection(account, lot.lotId, { monitor: settings.monitor ?? rule.monitor });
        }
      }
      if (getOrderState(matchingOrder) === "final") finish();
    },
  };
}
export type TrailingProtection = ReturnType<typeof createTrailingProtection>;
