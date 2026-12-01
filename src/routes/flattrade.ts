import express from "express";
import { createProxyMiddleware } from "http-proxy-middleware";
import axios from "axios";
import NodeCache from "node-cache";
import fs from "node:fs";
import path from "node:path";
import * as csv from "fast-csv";
import qs from "qs";
import { parse, isBefore } from "date-fns";
import { createHash, randomUUID } from "node:crypto";
import { requireTradingEnabled } from "../middleware/requireTradingEnabled.js";
import { requireInternalToken } from "../middleware/requireInternalToken.js";
import { createRiskRouter } from "./risk.js";
import {
  effectiveLotLevels, isLotExitPending, isLotMonitorable, lotMonitorRule, lotRevision, planLotSync,
} from "../domain/lotSync.js";
import { isFreshQuote } from "../domain/quoteFreshness.js";
import { entryTrailSettings, type TrailingProtection } from "../services/trailingProtection.js";
import { getOrderState } from "../services/reconciliationService.js";
import { apiDirectory } from "../runtimePaths.js";
import type { StoredCredentials, SymbolStrike } from "../types/domain.js";

const symbolCache = new NodeCache({ stdTTL: 4 * 60 * 60 });
const MAX_ORDER_LOTS = 10;
const lotSizeCache = new NodeCache({ stdTTL: 4 * 60 * 60 });
const serverManagedOrderFields = new Set([
  "uid", "actid", "exch", "tsym", "qty", "prc", "prd",
  "trantype", "prctyp", "ret", "ordersource",
]);

const lotSizeFiles = { NFO: "Nfo_Index_Derivatives.csv", BFO: "Bfo_Index_Derivatives.csv" };
const encodeSymbol = (symbol) => encodeURIComponent(symbol).replace(/%20/g, "+")
  .replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
const readNfoLotSize = (tradingSymbol, exchange = "NFO") => new Promise((resolve, reject) => {
  const filePath = path.join(apiDirectory, "symbols", lotSizeFiles[exchange]);
  const source = fs.createReadStream(filePath);
  const parser = source.pipe(csv.parse({ headers: true }));
  let lotSize = null;

  source.on("error", reject);
  parser
    .on("data", (row) => {
      if (row.Exchange === exchange && row.Tradingsymbol === tradingSymbol) {
        const parsedLotSize = Number(row.Lotsize);
        if (Number.isSafeInteger(parsedLotSize) && parsedLotSize > 0) {
          lotSize = parsedLotSize;
        }
      }
    })
    .on("error", reject)
    .on("end", () => resolve(lotSize));
});

const getNfoLotSize = async (tradingSymbol, exchange = "NFO") => {
  const cacheKey = `${exchange}|${tradingSymbol}`;
  const cachedLotSize = lotSizeCache.get(cacheKey);
  if (cachedLotSize) {
    return cachedLotSize;
  }

  const lotSize = await readNfoLotSize(tradingSymbol, exchange);
  if (lotSize) {
    lotSizeCache.set(cacheKey, lotSize);
  }
  return lotSize;
};

const createFlattradeRouter = (
  storedCredentials,
  internalToken,
  onSessionUpdated = async () => {},
  resolveNfoLotSize = getNfoLotSize,
  sessionStore = null,
  environment = process.env.NODE_ENV,
  serverManagedAccount = environment === "production" || Boolean(
    process.env.FLATTRADE_CLIENT_ID &&
    process.env.FLATTRADE_API_KEY &&
    process.env.FLATTRADE_API_SECRET
  ),
  riskStore = null,
  reconciliationService = null,
  lotLedger = null,
  // Tells the WebSocket monitor to reload SL/target rules and lots right away.
  notifyRiskChanged = () => {},
  protection: TrailingProtection | null = null,
) => {
  const router = express.Router();
  const production = environment === "production";
  const restrictedTrading = production || serverManagedAccount;
  let loginInProgress = false;
  const getStoredSession = () => sessionStore ? sessionStore.get() : storedCredentials.flattrade;
  const suspendRisk = (reason) => {
    if (riskStore && serverManagedAccount) {
      riskStore.suspendAll(process.env.FLATTRADE_CLIENT_ID || "", `Position needs reconciliation: ${reason}`);
    }
  };

  const getSession = (req) => serverManagedAccount
    ? getStoredSession()
    : {
        usersession: req.query.FLATTRADE_API_TOKEN || req.headers.authorization?.split(" ")[1],
        userid: req.query.FLATTRADE_CLIENT_ID,
      };

  const requireServerManagedTrading = (req, res, next) => {
    if (!serverManagedAccount) {
      return res.status(403).json({
        message: "Flattrade live trading requires credentials configured in the API environment",
      });
    }
    next();
  };

  if (riskStore && serverManagedAccount) {
    router.use("/risk", createRiskRouter({
      store: riskStore, getSession: getStoredSession, internalToken, reconciliationService,
      notifyChange: notifyRiskChanged, protection,
    }));
  }

  if (lotLedger) {
    router.get("/lots", (req, res) => {
      const account = serverManagedAccount ? (process.env.FLATTRADE_CLIENT_ID || "") : (req.query.FLATTRADE_CLIENT_ID || "");
      const symbol = typeof req.query.symbol === "string" ? req.query.symbol : null;
      res.set("Cache-Control", "no-store").json({
        lots: symbol ? lotLedger.listBySymbol(account, symbol) : lotLedger.list(account),
      });
    });

    router.post("/lots/sync", async (req, res) => {
      try {
        const session = getStoredSession();
        if (!session?.usersession || !session.userid) {
          return res.status(503).json({ message: "Lot reconciliation requires an active Flattrade session" });
        }
        const account = process.env.FLATTRADE_CLIENT_ID || session.userid;
        const payload = `jKey=${session.usersession}&jData=${JSON.stringify({ uid: session.userid, actid: session.userid })}`;
        const [positionResponse, tradeResponse] = await Promise.all([
          axios.post("https://piconnect.flattrade.in/PiConnectAPI/PositionBook", payload, { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 }),
          axios.post("https://piconnect.flattrade.in/PiConnectAPI/TradeBook", payload, { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 }),
        ]);
        const positionsRead = Array.isArray(positionResponse.data);
        const positions = positionsRead ? positionResponse.data : [];
        const trades = Array.isArray(tradeResponse.data) ? tradeResponse.data : [];
        const openPositionIds = new Set();
        let monitoredLotsChanged = false;
        for (const position of positions) {
          const netQuantity = Number(position.netqty);
          if (!Number.isSafeInteger(netQuantity) || netQuantity === 0) continue;
          const positionId = `${position.exch}:${position.prd}:${position.tsym}`;
          openPositionIds.add(positionId);
          if (protection?.ownsSymbol(position.tsym) || protection?.isBusy(position.tsym)) continue;
          let lotSize = Number(position.ls);
          if (!Number.isSafeInteger(lotSize) || lotSize <= 0) {
            try {
              lotSize = Number(await resolveNfoLotSize(position.tsym, position.exch));
            } catch {
              lotSize = 0;
            }
          }
          const plan = planLotSync({
            position, trades, lotSize,
            existingLots: lotLedger.listBySymbol(account, position.tsym)
              .filter((lot) => lot.positionId === positionId),
          });
          for (const lotId of plan.staleIds) {
            lotLedger.remove(account, lotId);
            monitoredLotsChanged = true;
          }
          for (const lot of plan.lots) lotLedger.save(account, lot);
        }
        // Only prune after a valid position book, so a broker error cannot close every lot.
        if (positionsRead) {
          for (const lot of lotLedger.list(account)) {
            if (lot.remainingQuantity > 0 && !isLotExitPending(lot) && !openPositionIds.has(lot.positionId) &&
                !protection?.ownsSymbol(lot.symbol) && !protection?.isBusy(lot.symbol)) {
              lotLedger.closeLot(account, lot.lotId);
              monitoredLotsChanged = true;
            }
          }
        }
        const synced = lotLedger.list(account).filter((lot) => openPositionIds.has(lot.positionId));
        if (monitoredLotsChanged) notifyRiskChanged();
        res.set("Cache-Control", "no-store").json({ lots: synced });
      } catch (error) {
        console.error("Lot synchronization failed", { code: error.code });
        res.status(502).json({ message: "Lot synchronization could not verify broker executions" });
      }
    });
    router.put("/lots/:lotId", (req, res) => {
      try {
        const account = serverManagedAccount ? (process.env.FLATTRADE_CLIENT_ID || "") : (req.query.FLATTRADE_CLIENT_ID || "");
        if (protection && [req.body?.symbol, lotLedger.get(account, req.params.lotId)?.symbol].some(symbol =>
          symbol && (protection.ownsSymbol(symbol) || protection.isBusy(symbol) || protection.lotWise(symbol)))) {
          return res.status(409).json({ message: "Managed lots must be reconciled from Flattrade" });
        }
        const lot = lotLedger.save(account, { ...req.body, lotId: req.params.lotId });
        notifyRiskChanged();
        res.set("Cache-Control", "no-store").json({ lot });
      } catch (error) {
        res.status(error.status || 400).json({ message: error.message });
      }
    });
    const lotAccount = () => serverManagedAccount
      ? (process.env.FLATTRADE_CLIENT_ID || getStoredSession()?.userid || "")
      : "";

    router.patch("/lots/:lotId/protection", requireTradingEnabled, async (req, res) => {
      try {
        const account = lotAccount();
        const existing = lotLedger.get(account, req.params.lotId);
        if (!existing || existing.remainingQuantity <= 0) {
          return res.status(404).json({ message: "Active lot not found" });
        }
        const patch: Record<string, any> = {};
        for (const field of ["stopLoss", "target", "trailingStopLoss", "protectionEnabled",
          "highestFavourablePrice", "trailingActivationThreshold", "trailingDistance",
          "trailingStep", "trailingActive", "monitor"]) {
          if (field in (req.body || {})) patch[field] = req.body[field];
        }
        if ("monitor" in patch && !["server", "ui"].includes(patch.monitor)) {
          return res.status(400).json({ message: "Invalid lot monitor" });
        }
        if ("protectionEnabled" in patch &&
            typeof patch.protectionEnabled !== "boolean") {
          return res.status(400).json({ message: "Invalid lot protection state" });
        }
        for (const field of ["stopLoss", "target", "trailingStopLoss",
          "trailingActivationThreshold", "trailingDistance", "trailingStep"]) {
          if (field in patch && patch[field] !== null &&
              (!Number.isFinite(Number(patch[field])) || Number(patch[field]) <= 0)) {
            return res.status(400).json({ message: `Invalid ${field}` });
          }
        }
        const row = protection?.stops.get(existing.symbol, existing.lotId);
        const toggling = "targetTrailing" in (req.body || {});
        if (toggling && (typeof req.body.targetTrailing !== "boolean" || !protection)) {
          return res.status(400).json({ message: "Invalid or unavailable broker target trailing" });
        }
        if (protection?.stops.get(existing.symbol, null) || protection?.isBusy(existing.symbol)) {
          return res.status(409).json({ message: "Position protection is active or changing" });
        }
        if (toggling || row && Object.keys(patch).some(k => k !== "monitor") ||
            protection?.brokerEnabled(existing.symbol) && patch.stopLoss != null) {
          if (row && "stopLoss" in patch && patch.stopLoss == null) {
            return res.status(409).json({ message: "Turn off SL-LMT and confirm broker cancellation before removing the trigger" });
          }
          await protection.exclusive(existing.symbol, () => protection.configureLot(existing, { ...patch,
            targetTrailing: req.body.targetTrailing, trailPoints: req.body.trailPoints }));
        }
        const lot = lotLedger.updateProtection(account, req.params.lotId, patch);
        notifyRiskChanged();
        res.set("Cache-Control", "no-store").json({ lot });
      } catch (error) {
        res.status(error.status || 502).json({ message: error.status ? error.message : "Unable to confirm lot protection" });
      }
    });

    const managedLots = (symbol: string) => protection && (protection.lotWise(symbol) || protection.ownsSymbol(symbol));
    const monitoredLot = lot => {
      if (!managedLots(lot.symbol)) return lot;
      const saved = riskStore?.get(lot.symbol);
      const parent = saved?.mode === "target_trail" ? null : saved;
      const managed = protection.stops.get(lot.symbol, lot.lotId);
      const own = managed ? { ...lot, stopLoss: null, target: managed.step === null ? lot.target : null } :
        !lot.protectionEnabled ? { ...lot, stopLoss: null, target: null } : lot;
      const levels = effectiveLotLevels(own, parent, true);
      return { ...lot, ...levels, protectionEnabled: lot.protectionEnabled || parent?.status === "armed",
        monitor: parent?.status === "armed" ? parent.monitor : lot.monitor };
    };
    const reply = (status, body) => ({ status, body });
    const performLotExitCore = async (lotId, reason, ltp = null, { monitor = null } = {}) => {
      const account = lotAccount();
      const lot = lotLedger.get(account, lotId);
      const sign = lot?.side === "long" ? 1 : -1;
      if (!lot) return reply(404, { message: "Lot not found" });
      if (lot.remainingQuantity <= 0) return reply(409, { message: "Lot is already closed", lot });
      const watched = monitoredLot(lot);
      if (!watched.protectionEnabled && reason !== "Manual exit") {
        return reply(409, { message: "Lot protection is disabled", lot });
      }
      if (monitor && watched.monitor !== monitor) {
        return reply(409, { message: `Lot is monitored by the ${watched.monitor}, not the ${monitor}`, lot });
      }
      const symbolRule = managedLots(lot.symbol) ? null : riskStore?.get(lot.symbol);
      const managedStop = protection?.stops.get(lot.symbol, lot.lotId) ?? protection?.stops.get(lot.symbol, null);
      if (managedStop) {
        if (reason !== "Manual exit") {
          const threshold = reason === "Stop-loss" ? watched.stopLoss : watched.target;
          if (!managedLots(lot.symbol) || threshold == null || !Number.isFinite(ltp) ||
              (reason === "Stop-loss" ? sign * (ltp - threshold) > 0 : sign * (ltp - threshold) < 0)) {
            return reply(409, { message: "Only the broker can trigger this stop unless a symbol-level protection crosses first" });
          }
        }
        const ctx = await protection.load(lot.symbol);
        const price = await protection.exitPrice(ctx.position);
        const order = ctx.orders.find(o => o.norenordno === managedStop.orderId);
        const leaves = managedStop.quantity - Number(order?.fillshares || 0);
        if (!order || getOrderState(order) !== "active" || managedStop.side !== ctx.opening.side ||
            leaves > ctx.opening.quantity || (managedStop.lotId && leaves !== lot.remainingQuantity)) {
          return reply(409, { message: "Stop quantity or side no longer matches the position" });
        }
        await protection.stops.exit(managedStop, price, managedStop.lotId ? undefined : lot.remainingQuantity,
          managedStop.lotId ? undefined : lot.lotId);
        return reply(202, { lot, brokerOrderId: managedStop.orderId });
      }
      if (symbolRule?.mode === "target_trail" && protection) {
        return reply(409, { message: "Verify broker position protection before submitting another exit" });
      }
      if (protection?.lotWise(lot.symbol)) {
        const ctx = await protection.load(lot.symbol);
        const exitSide = lot.side === "long" ? "S" : "B";
        const pending = ctx.orders.filter(o => o.tsym === lot.symbol && o.exch === lot.exchange && o.prd === lot.productType &&
          o.trantype === exitSide && getOrderState(o) !== "final");
        const reserved = pending.reduce((sum, o) => sum + Number(o.qty) - Number(o.fillshares || 0), 0);
        if (ctx.opening.side !== lot.side || !Number.isSafeInteger(reserved) || reserved < 0 ||
            reserved + lot.remainingQuantity > ctx.opening.quantity ||
            !ctx.trades.some(t => t.norenordno === lot.entryOrderId && t.tsym === lot.symbol)) {
          return reply(409, { message: "Lot size or reserved exits no longer match the open position" });
        }
      }
      if (symbolRule && ["triggered", "exit_pending", "exit_partially_filled"].includes(symbolRule.status)) {
        return reply(409, { message: "A position-level exit is already in progress for this symbol", lot });
      }
      if (reason !== "Manual exit") {
        const levels = effectiveLotLevels(watched, symbolRule);
        if ((reason === "Stop-loss" ? levels.stopLoss : levels.target) == null) {
          return reply(409, { message: `The position-level ${reason.toLowerCase()} overrides this lot's`, lot });
        }
      }
      if (ltp != null && reason !== "Manual exit") {
        const price = Number(ltp);
        if (!Number.isFinite(price) || price <= 0) return reply(400, { message: "Invalid lot trigger price" });
        if (lot.trailingStopLoss != null && lot.trailingDistance != null && lot.trailingActive) {
          const candidate = Number((price - sign * Number(lot.trailingDistance)).toFixed(2));
          if (sign * (candidate - Number(lot.trailingStopLoss)) > 0) {
            lotLedger.updateProtection(account, lotId, {
              stopLoss: candidate,
              highestFavourablePrice: price,
            });
          }
        } else if (lot.trailingDistance != null && lot.trailingActivationThreshold != null &&
            sign * (price - Number(lot.trailingActivationThreshold)) >= 0) {
          lotLedger.updateProtection(account, lotId, {
            trailingActive: true,
            highestFavourablePrice: price,
            stopLoss: Number((price - sign * Number(lot.trailingDistance)).toFixed(2)),
          });
        }
        const crossed = reason === "Stop-loss"
          ? watched.stopLoss != null && sign * (price - Number(watched.stopLoss)) <= 0
          : watched.target != null && sign * (price - Number(watched.target)) >= 0;
        if (!crossed) return reply(409, { message: "Lot trigger price has not crossed its protection level" });
      }
      if (lot.status === "EXIT_PENDING" || lot.status === "EXIT_PARTIALLY_FILLED" ||
          lot.status === "EXIT_COMPLETED") {
        return reply(409, { lot, message: "Lot exit is already in progress or complete" });
      }
      let livePrice = Number(ltp);
      if (!Number.isFinite(livePrice) || livePrice <= 0) {
        const session = getStoredSession();
        if (!session?.usersession || !session.userid) {
          return reply(503, { lot, message: "Lot exit requires an active Flattrade session" });
        }
        try {
          const positionPayload = `jKey=${session.usersession}&jData=${JSON.stringify({ uid: session.userid, actid: session.userid })}`;
          const positionResponse = await axios.post(
            "https://piconnect.flattrade.in/PiConnectAPI/PositionBook",
            positionPayload,
            { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 },
          );

          const position = Array.isArray(positionResponse.data)
            ? positionResponse.data.find((item) => item?.tsym === lot.symbol &&
              item?.exch === lot.exchange && item?.prd === lot.productType)
            : null;
          livePrice = Number(position?.lp);
        } catch (error) {
          return reply(502, { lot, message: "Lot exit requires a live price and broker reconciliation" });
        }
      }
      if (!Number.isFinite(livePrice) || livePrice <= 0) {
        return reply(400, { lot, message: "A live price is required for the lot exit" });
      }
      const intentId = `${lotId}:${randomUUID()}`;
      const reserved = lotLedger.reserveExit(account, lotId, intentId);
      if (!reserved.reserved) return reply(409, { lot: reserved.lot, message: reserved.reason });

      const session = getStoredSession();
      if (!session?.usersession || !session.userid) {
        return reply(503, { lot: reserved.lot, message: "Lot exit reservation is unresolved: Flattrade session unavailable" });
      }
      const quantity = reserved.quantity;
      const selling = lot.side === "long";
      const exitPrice = Number.isFinite(livePrice) && livePrice > 0
        ? livePrice
        : null;
      if (!exitPrice) {
        return reply(400, { lot: reserved.lot, message: "A live price is required for the lot exit" });
      }
      const ticks = (exitPrice * (selling ? 1 - 0.02 : 1 + 0.02)) / 0.05;
      const price = Math.max(0.05, (selling ? Math.floor(ticks) : Math.ceil(ticks)) * 0.05).toFixed(2);
      const order = {
        uid: session.userid,
        actid: session.userid,
        exch: lot.exchange,
        tsym: encodeSymbol(lot.symbol),
        qty: String(quantity),
        prc: price,
        prd: lot.productType,
        trantype: selling ? "S" : "B",
        prctyp: "LMT",
        ret: "DAY",
        ordersource: "API",
      };
      try {
        const orderPayload = `jData=${JSON.stringify(order)}&jKey=${session.usersession}`;
        const response = await axios.post("https://piconnect.flattrade.in/PiConnectAPI/PlaceOrder",
          orderPayload, { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 });
        if (response.data?.stat !== "Ok" || typeof response.data.norenordno !== "string" ||
            !response.data.norenordno) {
          // An explicit rejection placed nothing, so the lot can be exited or protected again.
          if (response.data?.stat === "Not_Ok") {
            lotLedger.releaseExit(account, lotId, "Flattrade rejected the lot exit order");
          }
          return reply(502, {
            lot: lotLedger.get(account, lotId),
            message: "Lot exit was rejected or returned without a broker order ID",
          });
        }
        lotLedger.recordBrokerExit(account, lotId, intentId, response.data.norenordno,
          `${reason}: Flattrade accepted exit order ${response.data.norenordno}; fill unconfirmed`);
        if (reconciliationService) void reconciliationService.requestNow("lot_exit_submitted");
        return reply(202, {
          lot: lotLedger.get(account, lotId),
          brokerOrderId: response.data.norenordno,
          intentId,
        });
      } catch (error) {
        lotLedger.updateProtection(account, lotId, {
          protectionState: "RECONCILIATION_REQUIRED",
        });
        if (reconciliationService) void reconciliationService.requestNow("lot_exit_uncertain");
        return reply(502, {
          lot: lotLedger.get(account, lotId),
          message: "Lot exit status is uncertain; automatic reconciliation will resolve the submission",
        });
      }
    };

    const sendResult = (res, result) => res.status(result.status).json(result.body);
    // Any exit attempt can take the lot out of (or back into) monitoring.
    const performLotExit = async (lotId, reason, ltp = null, options = {}) => {
      const symbol = lotLedger.get(lotAccount(), lotId)?.symbol;
      let result;
      try {
        result = protection && symbol
          ? await protection.exclusive(symbol, () => performLotExitCore(lotId, reason, ltp, options))
          : await performLotExitCore(lotId, reason, ltp, options);
      } catch (error) {
        result = reply(error.status || 502, { message: error.status ? error.message : "Cannot confirm the lot exit" });
      }
      notifyRiskChanged();
      return result;
    };

    // Internal endpoints for the WebSocket service, which monitors server-selected lots.
    const internal = requireInternalToken(internalToken);
    router.get("/risk/internal/lots", internal, (req, res) => {
      const parents = new Map<string, any>((riskStore?.list() ?? []).map((rule) => [rule.tsym, rule]));
      const lots = lotLedger.list(lotAccount())
        .filter(lot => managedLots(lot.symbol) ||
          !protection?.stops.get(lot.symbol, lot.lotId) && !protection?.stops.get(lot.symbol, null))
        .map(monitoredLot)
        .filter(lot => isLotMonitorable(lot, "server", managedLots(lot.symbol) ? null : parents.get(lot.symbol)));
      res.set("Cache-Control", "no-store").json({ lots: lots.map(lot => lotMonitorRule(lot,
        managedLots(lot.symbol) ? null : parents.get(lot.symbol))) });
    });
    router.post("/risk/internal/lots/trigger", internal, requireTradingEnabled, requireServerManagedTrading,
      async (req, res) => {
        const { lotId, reason, ltp, quoteAt, rev } = req.body || {};
        if (typeof lotId !== "string" || !["Stop-loss", "Target"].includes(reason) ||
            typeof ltp !== "number" || !Number.isFinite(ltp) || ltp <= 0) {
          return res.status(400).json({ message: "Invalid lot trigger" });
        }
        if (!isFreshQuote(quoteAt)) {
          return res.status(409).json({ message: "Trigger price is stale" });
        }
        const lot = lotLedger.get(lotAccount(), lotId);
        if (!lot || lotRevision(monitoredLot(lot), managedLots(lot.symbol) ? null : riskStore?.get(lot.symbol)) !== rev) return res.set("Cache-Control", "no-store").json({ handled: false });
        const result = await performLotExit(lotId, reason, ltp, { monitor: "server" });
        res.status(result.status === 202 ? 200 : result.status)
          .set("Cache-Control", "no-store").json({ handled: result.status === 202, ...result.body });
      });

    router.post("/lots/exit", requireTradingEnabled, requireServerManagedTrading, async (req, res) => {
      const { symbol, exchange, productType, lots: requested, ltp } = req.body || {};
      if (typeof symbol !== "string" || !symbol) return res.status(400).json({ message: "A trading symbol is required" });
      let count = Number(requested);
      const all = req.body?.all === true;
      const aggregate = symbol && protection?.stops.get(symbol, null);
      if (aggregate) {
        try {
          const submitted = await protection.exclusive(symbol, async () => {
            const ctx = await protection.load(symbol);
            const size = Number(ctx.position.ls);
            const quantity = all ? ctx.opening.quantity : size * count;
            const order = ctx.orders.find(o => o.norenordno === aggregate.orderId);
            if (!order || getOrderState(order) !== "active" ||
                aggregate.quantity - Number(order.fillshares || 0) !== ctx.opening.quantity || !Number.isSafeInteger(size) || size <= 0 ||
                !Number.isSafeInteger(quantity) || quantity <= 0 || (!all && quantity % size) || quantity > aggregate.quantity ||
                (exchange && exchange !== aggregate.exchange) || (productType && productType !== aggregate.product)) {
              throw Object.assign(new Error("Exit quantity or instrument does not match the protected position"), { status: 409 });
            }
            await protection.stops.exit(aggregate, await protection.exitPrice(ctx.position), quantity === ctx.opening.quantity ? undefined : quantity);
            return Math.ceil(quantity / size);
          });
          notifyRiskChanged();
          return res.status(202).json({ requested: submitted, submitted });
        } catch (error) {
          return res.status(error.status || 502).json({ message: error.status ? error.message : "Cannot confirm protected exit" });
        }
      }
      if (!all && (!Number.isSafeInteger(count) || count < 1)) {
        return res.status(400).json({ message: "A symbol and a whole number of lots (minimum 1) are required" });
      }
      const eligible = lotLedger.listBySymbol(lotAccount(), symbol).filter(lot => {
        const state = protection?.stops.get(symbol, lot.lotId)?.state;
        return lot.remainingQuantity > 0 && (!isLotExitPending(lot) || state === "working") &&
          state !== "exiting" && lot.status !== "EXIT_COMPLETED" &&
          (!exchange || lot.exchange === exchange) && (!productType || lot.productType === productType);
      });
      if (all) count = eligible.length;
      if (!count || count > eligible.length) {
        return res.status(409).json({
          message: `Only ${eligible.length} lot(s) of ${symbol} are available to exit`,
        });
      }
      const results = [];
      for (const lot of eligible.slice(0, count)) {
        const result = await performLotExit(lot.lotId, "Manual exit", ltp);
        results.push({ lotId: lot.lotId, status: result.status, message: result.body.message });
        if (result.status !== 202) break;
      }
      const submitted = results.filter((item) => item.status === 202).length;
      const body = { requested: count, submitted, results };
      if (submitted === 0) {
        return res.status(results[0]?.status || 409).json({ ...body, message: results[0]?.message || "No lot exit was submitted" });
      }
      res.status(202).json(body);
    });
    router.post("/lots/:lotId/exit", requireTradingEnabled, requireServerManagedTrading,
      async (req, res) => sendResult(res, await performLotExit(req.params.lotId, "Manual exit", req.body?.ltp)));
    router.post("/lots/:lotId/trigger", requireTradingEnabled, requireServerManagedTrading,
      async (req, res) => sendResult(res, await performLotExit(req.params.lotId,
        req.body?.reason === "Target" ? "Target" : "Stop-loss", req.body?.ltp, { monitor: "ui" })));
    router.delete("/lots/:lotId", (req, res) => {
      const account = serverManagedAccount ? (process.env.FLATTRADE_CLIENT_ID || "") : (req.query.FLATTRADE_CLIENT_ID || "");
      const lot = lotLedger.get(account, req.params.lotId);
      if (lot && (protection?.ownsSymbol(lot.symbol) || protection?.isBusy(lot.symbol))) {
        return res.status(409).json({ message: "Cannot remove lots while broker protection is active" });
      }
      const removed = lotLedger.remove(account, req.params.lotId);
      notifyRiskChanged();
      res.set("Cache-Control", "no-store").json({ removed });
    });
  }

  const configuredAccount = () => ({
    apiKey: process.env.FLATTRADE_API_KEY,
    apiSecret: process.env.FLATTRADE_API_SECRET,
    clientId: process.env.FLATTRADE_CLIENT_ID,
  });
  router.use(
    "/flattradeApi",
    (req, res, next) => serverManagedAccount
      ? res.status(403).json({ message: "Raw broker proxy is disabled for server-managed accounts" })
      : next(),
    requireTradingEnabled,
    createProxyMiddleware({
      target: "https://authapi.flattrade.in",
      changeOrigin: true,
      pathRewrite: {
        "^/flattradeApi": "",
      },
    })
  );
  router.post("/generateToken", async (req, res) => {
    console.log("Received generateToken request");
    if (serverManagedAccount) {
      const { apiKey, apiSecret, clientId } = configuredAccount();
      const requestCode = req.body?.request_code;
      if (!apiKey || !apiSecret || !clientId) {
        return res.status(503).json({ message: "Flattrade account is not configured on the server" });
      }
      if (typeof requestCode !== "string" || !requestCode || requestCode.length > 1024) {
        return res.status(400).json({ message: "Invalid Flattrade request code" });
      }
      if (loginInProgress) {
        return res.status(409).json({ message: "A Flattrade session exchange is already in progress" });
      }
      loginInProgress = true;
      try {
        if (sessionStore) sessionStore.clear();
        storedCredentials.flattrade = { usersession: "", userid: "" };
        const apiSecretHash = createHash("sha256")
          .update(apiKey + requestCode + apiSecret)
          .digest("hex");
        const response = await axios.post("https://authapi.flattrade.in/trade/apitoken", {
          api_key: apiKey,
          request_code: requestCode,
          api_secret: apiSecretHash,
        }, { headers: { "Content-Type": "application/json" }, timeout: 10000 });
        const status = response.data?.status ?? response.data?.stat;
        if (
          typeof status !== "string" || status.toLowerCase() !== "ok" ||
          typeof response.data?.token !== "string" || !response.data.token ||
          typeof response.data?.client !== "string" ||
          response.data.client.toUpperCase() !== clientId.toUpperCase()
        ) {
          return res.status(502).json({ message: "Flattrade did not issue a session for the configured account" });
        }
        const session = { usersession: response.data.token, userid: clientId };
        if (sessionStore) sessionStore.set(session);
        else storedCredentials.flattrade = session;
        try {
          await onSessionUpdated();
          if (reconciliationService) void reconciliationService.requestNow("session_updated");
        } catch (error) {
          console.error("Unable to restart Flattrade streaming after session exchange:", error.message);
          return res.status(503).json({ message: "Flattrade session created, but the streaming service could not be restarted" });
        }
        return res.set("Cache-Control", "no-store").json({ connected: true });
      } catch (error) {
        console.error("Flattrade session exchange failed", { code: error.code, status: error.response?.status });
        return res.status(502).json({ message: "Flattrade session exchange failed" });
      } finally {
        loginInProgress = false;
      }
    }
    try {
      if (!req.body || Object.keys(req.body).length === 0) {
        throw new Error("Empty request body");
      }
  
      const response = await axios.post(
        "https://authapi.flattrade.in/trade/apitoken",
        req.body,
        {
          headers: {
            "Content-Type": "application/json",
          },
        }
      );
      res.json(response.data);
    } catch (error) {
      console.error("Error in generateToken:", error.message);
      res
        .status(400)
        .json({ message: "Error generating token", error: error.message });
    }
  });
  router.get("/account", (req, res) => {
    if (!serverManagedAccount) {
      return res.status(404).json({ message: "Server-managed account is not enabled" });
    }
    const { apiKey, apiSecret, clientId } = configuredAccount();
    const configured = Boolean(apiKey && apiSecret && clientId);
    const session = getStoredSession();
    res.set("Cache-Control", "no-store").json({
      configured,
      clientId: configured ? clientId : null,
      hasSession: Boolean(session.usersession),
      ...(session.expiresAt && { expiresAt: new Date(session.expiresAt).toISOString() }),
    });
  });
  router.get("/auth", (req, res) => {
    const { apiKey, apiSecret, clientId } = configuredAccount();
    if (!serverManagedAccount || !apiKey || !apiSecret || !clientId) {
      return res.status(503).json({ message: "Flattrade account is not configured on the server" });
    }
    res.set("Cache-Control", "no-store").redirect(`https://auth.flattrade.in/?app_key=${encodeURIComponent(apiKey)}`);
  });
  if (!production) {
    router.get("/test", (req, res) => {
      console.log("Test route accessed");
      res.status(200).json({ message: "Flattrade router is working" });
    });

    router.head("/test", (req, res) => {
      console.log("Test route accessed (HEAD)");
      res.status(200).end();
    });
  }

  // ===> NON-TRADING API CALLS  <===

  // ===> Endpoint to store the credentials
  router.post("/setCredentials", (req, res) => {
    if (serverManagedAccount) {
      return res.status(403).json({ message: "Browser-provided credentials are disabled for server-managed accounts" });
    }
    console.log("Received POST request to set credentials");
    const { usersession, userid } = req.body;

    // Store the credentials
    storedCredentials.flattrade = {
      usersession,
      userid,
    };

    res.json({ message: "Flattrade Credentials updated successfully" });
    console.log(
      `${new Date().toLocaleTimeString()}  Updated Flattrade credentials`
    );
  });

  // ===> Endpoint to use the stored credentials
  router.get("/websocketData", requireInternalToken(internalToken), (req, res) => {
    // console.log("Received GET request for flattrade websocket data");

    // Use the stored credentials
    const { usersession, userid } = serverManagedAccount ? getStoredSession() : storedCredentials.flattrade;
    const websocketData = { usersession, userid };

    res.set("Cache-Control", "no-store").json(websocketData);
    console.log(
      `${new Date().toLocaleTimeString()}  Sending Flattrade websocket data`
    );
  });

  // ===> Get Flattrade Funds
  router.post("/fundLimit", async (req, res) => {
    const { usersession: jKey, userid: clientId } = getSession(req);

    if (!jKey || !clientId) {
      return res
        .status(400)
        .json({ message: "API token or Client ID is missing." });
    }

    const jData = JSON.stringify({
      uid: clientId,
      actid: clientId,
    });
    const payload = `jKey=${jKey}&jData=${jData}`;

    try {
      const response = await axios.post(
        "https://piconnect.flattrade.in/PiConnectAPI/Limits",
        payload,
        {
          timeout: 10000,
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
        }
      );
      res.json(response.data);
    } catch (error) {
      console.error("Error fetching Flattrade fund limits", { code: error.code, status: error.response?.status });
      res.status(502).json({ message: "Error fetching Flattrade fund limits" });
    }
  });

  router.get("/positions", async (req, res) => {
    const { usersession, userid } = getSession(req);
    if (!usersession || !userid) {
      suspendRisk("Flattrade session is unavailable");
      return res.status(401).json({ message: "Flattrade session is unavailable" });
    }
    try {
      const payload = `jKey=${usersession}&jData=${JSON.stringify({ uid: userid, actid: userid })}`;
      const response = await axios.post(
        "https://piconnect.flattrade.in/PiConnectAPI/PositionBook",
        payload,
        { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 }
      );
      if (!Array.isArray(response.data) || response.data.length === 0) suspendRisk("broker position book is unavailable or empty");
      res.json(response.data);
    } catch (error) {
      console.error("Error fetching Flattrade positions", { code: error.code, status: error.response?.status });
      suspendRisk(error.code === "ECONNABORTED" || error.code === "ETIMEDOUT"
        ? "broker position request timed out" : "broker position request failed");
      res.status(502).json({ message: "Error fetching Flattrade positions" });
    }
  });

  // ===> Get Flattrade Symbols
  router.get("/symbols", (req, res) => {
    const { exchangeSymbol, masterSymbol } = req.query as Record<string, string>;

    const cacheKey = `${exchangeSymbol}_${masterSymbol}`;

    const cachedData = symbolCache.get(cacheKey);
    if (cachedData) {
      return res.json(cachedData);
    }

    const callStrikes: SymbolStrike[] = [];
    const putStrikes: SymbolStrike[] = [];
    const expiryDates = new Set<string>();

    const csvFilePath =
      exchangeSymbol === "BFO"
        ? "./symbols/Bfo_Index_Derivatives.csv"
        : "./symbols/Nfo_Index_Derivatives.csv";

    fs.createReadStream(csvFilePath)
      .pipe(csv.parse({ headers: true }))
      .on("data", (row: Record<string, string>) => {
        if (
          row["Symbol"] === masterSymbol &&
          row["Exchange"] === exchangeSymbol
        ) {
          const parsedLotSize = Number(row["Lotsize"]);
          const strikeData = {
            tradingSymbol: row["Tradingsymbol"],
            securityId: row["Token"],
            expiryDate: row["Expiry"], // Send expiry date without parsing or formatting
            strikePrice: row["Strike"],
            lotSize: Number.isSafeInteger(parsedLotSize) && parsedLotSize > 0
              ? parsedLotSize
              : null,
          };
          if (row["Optiontype"] === "CE") {
            callStrikes.push(strikeData);
          } else if (row["Optiontype"] === "PE") {
            putStrikes.push(strikeData);
          }
          expiryDates.add(row["Expiry"]);
        }
      })
      .on("end", () => {
        console.log("\nFinished processing file");
        console.log(`Call Strikes: ${callStrikes.length}`);
        console.log(`Put Strikes: ${putStrikes.length}`);
        console.log(`Expiry Dates: ${expiryDates.size}`);

        callStrikes.sort((a, b) => Number(a.strikePrice) - Number(b.strikePrice));
        putStrikes.sort((a, b) => Number(a.strikePrice) - Number(b.strikePrice));
        // Filter out past dates and sort the remaining expiry dates
        const today = new Date();
        const sortedExpiryDates = Array.from(expiryDates)
          .filter(
            (dateStr) =>
              !isBefore(parse(dateStr, "dd-MMM-yyyy", new Date()), today) ||
              parse(dateStr, "dd-MMM-yyyy", new Date()).toDateString() ===
                today.toDateString()
          )
          .sort((a, b) => {
            const dateA = parse(a, "dd-MMM-yyyy", new Date());
            const dateB = parse(b, "dd-MMM-yyyy", new Date());
            return dateA.getTime() - dateB.getTime();
          });

        const result = {
          callStrikes,
          putStrikes,
          expiryDates: sortedExpiryDates,
        };
        symbolCache.set(cacheKey, result);

        res.json(result);
      })
      .on("error", (error) => {
        res
          .status(500)
          .json({ message: "Failed to process Flattrade CSV file" });
        console.error("Error processing Flattrade CSV file:", error);
      });
  });

  // ===> Get Flattrade Orders and Trades
  router.get("/getOrdersAndTrades", async (req, res) => {
    const { usersession: jKey, userid: clientId } = getSession(req);

    if (!jKey || !clientId) {
      suspendRisk("Flattrade session is unavailable");
      return res
        .status(400)
        .json({ message: "Token or Client ID is missing." });
    }

    const orderBookPayload = `jKey=${jKey}&jData=${JSON.stringify({
      uid: clientId,
      prd: "M",
    })}`;
    const tradeBookPayload = `jKey=${jKey}&jData=${JSON.stringify({
      uid: clientId,
      actid: clientId,
    })}`;

    try {
      // Fetch Order Book
      const orderBookRes = await axios.post(
        "https://piconnect.flattrade.in/PiConnectAPI/OrderBook",
        orderBookPayload,
        {
          timeout: 10000,
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
        }
      );

      // Fetch Trade Book
      const tradeBookRes = await axios.post(
        "https://piconnect.flattrade.in/PiConnectAPI/TradeBook",
        tradeBookPayload,
        {
          timeout: 10000,
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
        }
      );
      if (!Array.isArray(tradeBookRes.data) || tradeBookRes.data.length === 0) suspendRisk("broker trade book is unavailable or empty");

      res.json({
        orderBook: orderBookRes.data,
        tradeBook: tradeBookRes.data,
      });
    } catch (error) {
      console.error("Error fetching Flattrade orders and trades", { code: error.code, status: error.response?.status });
      suspendRisk(error.code === "ECONNABORTED" || error.code === "ETIMEDOUT"
        ? "broker history request timed out" : "broker history request failed");
      res.status(502).json({ message: "Error fetching Flattrade orders and trades" });
    }
  });

  // ===> Get Flattrade Option Greek
  router.post("/getOptionGreek", async (req, res) => {
    const { usersession: jKey } = getSession(req);
    const { jData } = req.body;

    if (!jKey) {
      return res
        .status(400)
        .json({ message: "Token is missing. Please generate a token first." });
    }

    const payload = `jKey=${jKey}&jData=${jData}`;

    try {
      const response = await axios.post(
        "https://piconnect.flattrade.in/PiConnectAPI/GetOptionGreek",
        payload,
        {
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
        }
      );
      res.json(response.data);
    } catch (error) {
      console.error("Error getting Flattrade option Greek", { code: error.code, status: error.response?.status });
      res.status(502).json({ message: "Error getting Flattrade option Greek" });
    }
  });

  //===> TRADING API CALLS <===

  // ===> Place Flattrade Order
  router.post("/placeOrder", requireTradingEnabled, requireServerManagedTrading, async (req, res) => {
    const { usersession: jKey } = getSession(req);

    if (!jKey) {
      return res
        .status(400)
        .json({ message: "Token is missing. Please generate a token first." });
    }

    const jData = typeof req.body === "string" ? qs.parse(req.body) : req.body;
    if (!jData || typeof jData !== "object" || Array.isArray(jData)) {
      return res.status(400).json({ message: "Invalid order payload" });
    }

    let trailSettings;
    if (req.headers["x-steadfast-target-trail"] !== undefined) {
      if (!protection) return res.status(503).json({ message: "Broker target trailing is unavailable" });
      try { trailSettings = entryTrailSettings(req.headers["x-steadfast-target-trail"]); }
      catch (error) { return res.status(400).json({ message: error.message }); }
    }
    if (restrictedTrading) {
      if (Object.keys(jData).some((field) => !serverManagedOrderFields.has(field))) {
        return res.status(400).json({ message: "Unsupported server-managed order fields" });
      }
      if (!["MKT", "LMT"].includes(jData.prctyp)) {
        return res.status(400).json({ message: "Unsupported server-managed order type" });
      }
      if (!["NFO", "BFO"].includes(jData.exch)) {
        return res.status(403).json({ message: "Server-managed orders are limited to NSE and BSE index derivatives" });
      }
      if (
        typeof jData.tsym !== "string" || !jData.tsym ||
        !["B", "S"].includes(jData.trantype) ||
        !["I", "M"].includes(jData.prd) ||
        jData.ret !== "DAY" ||
        (jData.ordersource !== undefined && jData.ordersource !== "API") ||
        !/^\d+(?:\.\d+)?$/.test(String(jData.prc)) ||
        !Number.isFinite(Number(jData.prc)) ||
        (jData.prctyp === "LMT" && Number(jData.prc) <= 0)
      ) {
        return res.status(400).json({ message: "Invalid server-managed order parameters" });
      }
      const quantity = Number(jData.qty);
      if (!/^\d+$/.test(String(jData.qty)) || !Number.isSafeInteger(quantity) || quantity <= 0) {
        return res.status(400).json({ message: "Order quantity must be a positive whole number" });
      }

      let lotSize;
      try {
        lotSize = await resolveNfoLotSize(jData.tsym, jData.exch);
      } catch (error) {
        console.error("Unable to verify Flattrade NFO lot size", { code: error.code });
        return res.status(503).json({ message: "Unable to verify contract lot size; order was not sent" });
      }
      if (!lotSize) {
        return res.status(400).json({ message: "Unknown index derivatives contract; order was not sent" });
      }
      if (quantity % lotSize !== 0 || quantity > lotSize * MAX_ORDER_LOTS) {
        return res.status(400).json({ message: `Server-managed orders must be 1 to ${MAX_ORDER_LOTS} whole contract lots` });
      }

      const currentSession = getSession(req);
      const currentStop = protection?.stops.list(jData.tsym)[0];
      if (!trailSettings && currentStop && jData.trantype === (currentStop.side === "long" ? "B" : "S")) {
        // Adding to an already protected symbol resizes its order, regardless of new-entry defaults.
        trailSettings = { resizeOnly: true };
      }
      if (protection?.isBusy(jData.tsym) || protection?.stops.list(jData.tsym).some(stop =>
        jData.trantype === (stop.side === "long" ? "S" : "B"))) {
        return res.status(409).json({ message: "Use the protected position exit; a second exit order was not sent" });
      }
      if (!currentSession.usersession || currentSession.usersession !== jKey) {
        return res.status(401).json({ message: "Broker session changed; order was not sent" });
      }
      jData.uid = currentSession.userid;
      jData.actid = currentSession.userid;
    }

    if (restrictedTrading && (
      typeof jKey !== "string" || /[&\r\n]/.test(jKey) ||
      typeof jData.uid !== "string" || !jData.uid || /[&\r\n]/.test(jData.uid)
    )) {
      return res.status(503).json({ message: "Invalid broker session; order was not sent" });
    }
    const brokerOrder = restrictedTrading
      ? { ...jData, tsym: encodeURIComponent(jData.tsym).replace(/%20/g, "+").replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`) }
      : jData;
    const entryTag = trailSettings ? `ste${randomUUID().replace(/-/g, "").slice(0, 16)}` : null;
    if (entryTag) brokerOrder.remarks = entryTag;
    const payload = restrictedTrading
      ? `jData=${JSON.stringify(brokerOrder)}&jKey=${jKey}`
      : `jKey=${jKey}&jData=${JSON.stringify(jData)}`;

    try {
      if (entryTag) riskStore.trackEntry(jData.uid, entryTag, jData.tsym, trailSettings);
      const response = await axios.post(
        "https://piconnect.flattrade.in/PiConnectAPI/PlaceOrder",
        payload,
        {
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
        }
      );
      if (entryTag && response.data?.stat === "Ok" && typeof response.data.norenordno === "string") {
        riskStore.bindEntry(jData.uid, entryTag, response.data.norenordno);
      } else if (entryTag && response.data?.stat === "Not_Ok") {
        riskStore.forgetEntry(jData.uid, entryTag);
      }
      if (reconciliationService) void reconciliationService.requestNow("order_submitted");
      res.json(response.data);
    } catch (error) {
      if (reconciliationService) void reconciliationService.requestNow("order_status_uncertain");
      const brokerResponse = error.response?.data;
      const brokerMessage = brokerResponse?.stat === "Not_Ok" &&
        typeof brokerResponse.emsg === "string" && brokerResponse.emsg.trim()
        ? brokerResponse.emsg.split(jKey).join("[redacted]").slice(0, 500)
        : null;
      const rejected = error.response?.status >= 400 && error.response.status < 500 && brokerMessage;
      console.error("Error placing Flattrade order", { code: error.code, status: error.response?.status });
      res.status(502).json({
        message: rejected
          ? `Flattrade rejected the order: ${brokerMessage}`
          : "Order status is uncertain; automatic reconciliation is in progress. Do not retry yet.",
      });
    }
  });

  // ===> Cancel Flattrade Order
  router.post("/cancelOrder", requireTradingEnabled, requireServerManagedTrading, async (req, res) => {
    const { norenordno } = req.body;
    const session = getSession(req);
    const uid = serverManagedAccount ? session.userid : req.body.uid;
    const jKey = session.usersession;

    if (!jKey) {
      return res
        .status(400)
        .json({ message: "Token is missing. Please generate a token first." });
    }

    const jData = JSON.stringify({ norenordno, uid });
    const payload = `jKey=${jKey}&jData=${jData}`;

    try {
      const response = await axios.post(
        "https://piconnect.flattrade.in/PiConnectAPI/CancelOrder",
        payload,
        {
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
        }
      );
      if (reconciliationService) void reconciliationService.requestNow("order_cancelled");
      res.json(response.data);
    } catch (error) {
      if (reconciliationService) void reconciliationService.requestNow("cancellation_status_uncertain");
      res.status(500).json({
        message: "Error cancelling Flattrade order",
        error: error.message,
      });
      console.error("Error cancelling Flattrade order:", error.message);
    }
  });

  return router;
};

export { createFlattradeRouter };
