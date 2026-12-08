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
import { createRiskRouter, marketableLimitPrice } from "./risk.js";
import {
  effectiveLotLevels, isLotExitPending, isLotMonitorable, lotMonitorRule, lotRevision,
  LotDiscoveryError, planLotSync, planMissingProtectedLots,
} from "../domain/lotSync.js";
import { isFreshQuote } from "../domain/quoteFreshness.js";
import { entryTrailSettings, type TrailingProtection } from "../services/trailingProtection.js";
import { asBook, getOrderState } from "../services/reconciliationService.js";
import { diagnostic } from "../services/diagnostics.js";
import { createPendingOrderEditor } from "../services/pendingOrderEdits.js";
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
const orderPayload = (fields: Record<string, unknown>, sessionKey: string) =>
  `jData=${JSON.stringify(fields)}&jKey=${sessionKey}`;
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

  router.patch("/orders/:orderId", requireTradingEnabled, requireServerManagedTrading, async (req, res) => {
    if (!riskStore || !protection) return res.status(503).json({ message: "Server order protection is unavailable" });
    try {
      const edit = createPendingOrderEditor({ store: riskStore, protection, getSession: getStoredSession,
        account: process.env.FLATTRADE_CLIENT_ID || getStoredSession()?.userid || "" });
      const result = await edit(req.params.orderId, req.body);
      notifyRiskChanged();
      return res.set("Cache-Control", "no-store").json(result);
    } catch (error) {
      return res.status(error.status || 502).json({
        message: error.status ? error.message : "Unable to verify the pending order; modification was not sent",
        uncertain: error.code === "BROKER_UNCERTAIN" || error.uncertain === true,
      });
    } finally {
      if (reconciliationService) void reconciliationService.requestNow("pending_order_edit");
    }
  });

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
          if (protection?.isBusy(position.tsym)) continue;
          let lotSize = Number(position.ls);
          if (!Number.isSafeInteger(lotSize) || lotSize <= 0) {
            try {
              lotSize = Number(await resolveNfoLotSize(position.tsym, position.exch));
            } catch {
              lotSize = 0;
            }
          }
          if (protection?.isBusy(position.tsym)) continue;
          if (protection?.ownsSymbol(position.tsym)) {
            await protection.exclusive(position.tsym, async () => {
              const existingLots = lotLedger.listBySymbol(account, position.tsym);
              const recorded = existingLots.reduce((sum, lot) => sum + lot.remainingQuantity, 0);
              if (recorded >= Math.abs(netQuantity)) return;
              if (positions.filter(item => item.tsym === position.tsym && Number(item.netqty) !== 0).length !== 1 ||
                  !Array.isArray(tradeResponse.data)) {
                diagnostic("broker_lot_discovery_blocked", {
                  symbol: position.tsym, reason: "broker_snapshot_unverified",
                  brokerQuantity: Math.abs(netQuantity), recordedQuantity: recorded,
                });
                return;
              }
              try {
                const missing = planMissingProtectedLots({
                  position, trades, lotSize, existingLots,
                  tradingDay: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date()),
                });
                lotLedger.insertMissing(account, missing);
                if (missing.length) {
                  monitoredLotsChanged = true;
                  diagnostic("broker_lot_discovery", {
                    symbol: position.tsym, addedLots: missing.length,
                    addedGroups: new Set(missing.map(lot => lot.entryOrderId)).size,
                    brokerQuantity: Math.abs(netQuantity), recordedQuantity: recorded,
                  });
                }
              } catch (error) {
                if (!(error instanceof LotDiscoveryError)) throw error;
                diagnostic("broker_lot_discovery_blocked", {
                  symbol: position.tsym, reason: error.message,
                  brokerQuantity: Math.abs(netQuantity), recordedQuantity: recorded,
                });
              }
            });
            continue;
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

    router.post("/lots/:lotId/broker-stop", requireTradingEnabled, requireServerManagedTrading, async (req, res) => {
      const lot = lotLedger.get(lotAccount(), req.params.lotId);
      const trigger = req.body?.trigger;
      if (!lot || lot.remainingQuantity <= 0) return res.status(404).json({ message: "Active lot not found" });
      if (typeof trigger !== "number" || !Number.isFinite(trigger) || trigger <= 0) {
        return res.status(400).json({ message: "A positive SL trigger is required" });
      }
      if (!protection) return res.status(503).json({ message: "Server protection is unavailable" });
      try {
        const stop = await protection.exclusive(lot.symbol, () => protection.placeLotStop(lot, trigger));
        notifyRiskChanged();
        return res.set("Cache-Control", "no-store").json({ stop });
      } catch (error) {
        return res.status(error.status || 502).json({ message: error.status ? error.message : "Unable to place the group's SL-LMT" });
      }
    });

    router.delete("/lots/:lotId/broker-stop", requireTradingEnabled, requireServerManagedTrading, async (req, res) => {
      const lot = lotLedger.get(lotAccount(), req.params.lotId);
      if (!lot || lot.remainingQuantity <= 0) return res.status(404).json({ message: "Active lot not found" });
      if (!protection) return res.status(503).json({ message: "Server protection is unavailable" });
      try {
        const stop = await protection.exclusive(lot.symbol, () => protection.cancelLotStop(lot));
        notifyRiskChanged();
        return res.set("Cache-Control", "no-store").json({ stop });
      } catch (error) {
        return res.status(error.status || 502).json({ message: error.status ? error.message : "Unable to cancel the group's SL-LMT" });
      }
    });

    router.patch("/lots/:lotId/broker-stop", requireTradingEnabled, requireServerManagedTrading, async (req, res) => {
      const lot = lotLedger.get(lotAccount(), req.params.lotId);
      const orderId = req.body?.orderId;
      if (!lot || lot.remainingQuantity <= 0) return res.status(404).json({ message: "Active lot not found" });
      if (typeof orderId !== "string" || !orderId.trim()) return res.status(400).json({ message: "A broker order ID is required" });
      if (!protection) return res.status(503).json({ message: "Server protection is unavailable" });
      try {
        const stop = await protection.exclusive(lot.symbol, () => protection.attachLotStop(lot, orderId));
        notifyRiskChanged();
        return res.set("Cache-Control", "no-store").json({ stop });
      } catch (error) {
        return res.status(error.status || 502).json({ message: error.status ? error.message : "Unable to link the group's broker stop" });
      }
    });

    router.patch("/lots/:lotId/protection", requireTradingEnabled, async (req, res) => {
      try {
        const account = lotAccount();
        const existing = lotLedger.get(account, req.params.lotId);
        if (!existing || existing.remainingQuantity <= 0) {
          return res.status(404).json({ message: "Active lot not found" });
        }
        const body = req.body || {};
        if ("protectionEnabled" in body && body.protectionEnabled !== true ||
            "targetTrailing" in body && body.targetTrailing !== true ||
            "monitor" in body && body.monitor !== "server") {
          return res.status(409).json({ message: "Server SL-LMT and target trailing protection cannot be disabled" });
        }
        if (["trailingStopLoss", "highestFavourablePrice", "trailingActivationThreshold",
          "trailingDistance", "trailingStep", "trailingActive"].some(field => field in body)) {
          return res.status(400).json({ message: "Stop-loss trailing is not supported" });
        }
        const patch: Record<string, any> = {};
        for (const field of ["stopLoss", "target"]) {
          if (field in body) patch[field] = body[field];
        }
        for (const field of ["stopLoss", "target"]) {
          if (field in patch && patch[field] !== null &&
              (!Number.isFinite(Number(patch[field])) || Number(patch[field]) <= 0)) {
            return res.status(400).json({ message: `Invalid ${field}` });
          }
        }
        const row = protection?.stopForLot(existing);
        if (protection?.stops.get(existing.symbol, null) || protection?.isBusy(existing.symbol)) {
          return res.status(409).json({ message: "Position protection is active or changing" });
        }
        if (Object.keys(patch).length) {
          if (!protection) return res.status(409).json({ message: "Server broker protection is unavailable" });
          if ("stopLoss" in patch && patch.stopLoss == null) {
            return res.status(409).json({ message: "SL-LMT trigger cannot be removed" });
          }
          await protection.exclusive(existing.symbol, () => protection.configureLot(existing, patch));
        }
        const lot = lotLedger.updateProtection(account, req.params.lotId, patch);
        notifyRiskChanged();
        res.set("Cache-Control", "no-store").json({ lot });
      } catch (error) {
        res.status(error.status || 502).json({ message: error.status ? error.message : "Unable to confirm lot protection" });
      }
    });

    router.patch("/lots/:lotId/virtual-:level", requireTradingEnabled, requireServerManagedTrading, async (req, res) => {
      const level = req.params.level;
      if (!["stop", "target", "trailing"].includes(level)) return res.status(404).json({ message: "Unknown virtual level" });
      const value = req.body?.value;
      if (value !== null && (typeof value !== "number" || !Number.isFinite(value) || value <= 0)) {
        return res.status(400).json({ message: "A positive virtual level or null is required" });
      }
      const account = lotAccount();
      const lot = lotLedger.get(account, req.params.lotId);
      if (!lot || lot.remainingQuantity <= 0) return res.status(404).json({ message: "Active lot not found" });
      if (!protection) return res.status(503).json({ message: "Server protection is unavailable" });
      const target = req.body?.target;
      if (level === "trailing" && value !== null &&
          (typeof target !== "number" || !Number.isFinite(target) || target <= 0 ||
           Math.abs(target * 100 - Math.round(target * 100)) > 1e-6 ||
           Math.abs(value * 100 - Math.round(value * 100)) > 1e-6 || value < 0.01)) {
        return res.status(400).json({ message: "A positive target and trailing step in paise are required" });
      }
      try {
        const members = await protection.exclusive(lot.symbol, async () => {
          if (req.body?.orderId != null && (typeof req.body.orderId !== "string" || !req.body.orderId.trim())) {
            throw Object.assign(new Error("Invalid broker order ID"), { status: 400 });
          }
          if (level === "stop" && value !== null) {
            return protection.syncVirtualStop(lot, value, req.body?.orderId);
          }
          if (level === "trailing") {
            const current = lotLedger.get(account, lot.lotId);
            if (!current || current.remainingQuantity <= 0) throw Object.assign(new Error("Active lot not found"), { status: 404 });
            if (value !== null && !current.instrument) throw Object.assign(new Error("Lot instrument is unavailable for monitoring"), { status: 409 });
            if (value !== null && protection.stops.get(lot.symbol, null)) {
              throw Object.assign(new Error("A shared managed stop cannot be trailed for a single group"), { status: 409 });
            }
            if (value !== null && req.body?.orderId) await protection.attachLotStop(current, req.body.orderId);
            return lotLedger.updateVirtualGroup(account, lot.lotId,
              value === null ? { step: null } : { step: value, target: current.virtualTarget ?? target });
          }
          if (level === "target" && value === null) {
            return lotLedger.updateVirtualGroup(account, lot.lotId, { target: null, step: null });
          }
          return lotLedger.setVirtualLevelGroup(account, lot.lotId, level, value);
        });
        notifyRiskChanged();
        return res.set("Cache-Control", "no-store").json({
          lots: members, brokerSynchronized: level === "stop" && value !== null && !!protection.stopForLot(lot),
        });
      } catch (error) {
        notifyRiskChanged();
        return res.status(error.status || 502).json({ message: error.status ? error.message : "Unable to update virtual level; check broker status" });
      } finally {
        if (reconciliationService) void reconciliationService.requestNow("virtual_level_changed");
      }
    });

    const managedLots = (symbol: string) => protection && (protection.lotWise(symbol) || protection.ownsSymbol(symbol));
    const monitoredLot = lot => {
      if (!managedLots(lot.symbol)) return lot;
      const saved = riskStore?.get(lot.symbol);
      const parent = saved?.mode === "target_trail" ? null : saved;
      const managed = protection.stopForLot(lot);
      const own = managed ? { ...lot, stopLoss: null, target: managed.step === null ? lot.target : null } :
        !lot.protectionEnabled ? { ...lot, stopLoss: null, target: null } : lot;
      if (lot.virtualTargetTrailStep != null) own.target = null;
      const levels = effectiveLotLevels(own, parent, true);
      return { ...lot, ...levels, protectionEnabled: lot.protectionEnabled || parent?.status === "armed",
        monitor: parent?.status === "armed" ? parent.monitor : lot.monitor };
    };
    const reply = (status, body) => ({ status, body });
    const performLotExitCore = async (lotId, reason, ltp = null, { monitor = null, lots: requestedLots = null } = {}) => {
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
      const managedStop = protection?.stopForLot(lot) ?? protection?.stops.get(lot.symbol, null);
      if (!managedStop) {
        const groupMembers = lotLedger.listBySymbol(account, lot.symbol).filter(member =>
          member.positionId === lot.positionId && member.remainingQuantity > 0 &&
          (lot.entryOrderId ? member.entryOrderId === lot.entryOrderId : member.lotId === lot.lotId));
        const rejectedProtection = protection && groupMembers.some(member =>
          protection.stops.rejected(lot.symbol, member.lotId));
        if (reason === "Manual exit" && protection && !protection.ownsSymbol(lot.symbol) && !rejectedProtection) {
          if (riskStore?.hasManualStops(account, lot.symbol)) {
            return reply(409, { message: "A broker stop is active or unconfirmed; check broker before exiting" });
          }
          if (riskStore?.getExitOrderId(account, lot.symbol) || lotLedger.listBySymbol(account, lot.symbol).some(member =>
            member.executionIntentId && ["EXIT_PENDING", "EXIT_PARTIALLY_FILLED"].includes(member.status))) {
            return reply(409, { message: "An exit is already in progress; check broker before exiting" });
          }
          const ctx = await protection.load(lot.symbol);
          const open = Number(ctx.position.netqty);
          const size = Number(ctx.position.ls);
          const side = lot.side === "long" ? "S" : "B";
          const members = groupMembers;
          const groupQuantity = members.reduce((sum, member) => sum + member.remainingQuantity, 0);
          const quantity = requestedLots === null ? groupQuantity : requestedLots * size;
          if (ctx.position.exch !== lot.exchange || ctx.position.prd !== lot.productType ||
              !Number.isSafeInteger(open) || (lot.side === "long" ? open <= 0 : open >= 0) ||
              !Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(quantity) ||
              quantity <= 0 || quantity > groupQuantity || quantity > Math.abs(open)) {
            return reply(409, { message: "Position or selected lot quantity changed; refresh before exiting" });
          }
          if (ctx.orders.some(order => order.tsym === lot.symbol && order.exch === lot.exchange &&
              order.prd === lot.productType && getOrderState(order) !== "final" &&
              (String(order.prctyp || "").toUpperCase() === "SL-LMT" || order.trantype === side))) {
            return reply(409, { message: "A pending broker stop or exit exists; check broker before exiting" });
          }
          const selected = [];
          let left = quantity;
          for (const member of members) {
            if (member.remainingQuantity > left) continue;
            selected.push(member);
            left -= member.remainingQuantity;
            if (!left) break;
          }
          if (left) return reply(409, { message: "Selected quantity cannot be matched to open ledger lots" });
          const session = getStoredSession();
          if (!session?.usersession || session.userid !== account) return reply(401, { message: "Broker session unavailable" });
          const price = marketableLimitPrice(ctx.position.lp, side === "S");
          const submitted = [];
          for (const member of selected) {
            const intent = randomUUID();
            const reservation = lotLedger.reserveExit(account, member.lotId, intent, "Group exit submission pending");
            if (!reservation.reserved) return reply(409, {
              message: "A lot exit is already in progress; check broker before retrying", orders: submitted,
            });
            const fields = {
              uid: account, actid: account, exch: lot.exchange, tsym: encodeSymbol(lot.symbol),
              qty: String(reservation.quantity), prc: price, prd: lot.productType,
              trantype: side, prctyp: "LMT", ret: "DAY", ordersource: "API",
            };
            const { data } = await axios.post("https://piconnect.flattrade.in/PiConnectAPI/PlaceOrder",
              `jData=${JSON.stringify(fields)}&jKey=${session.usersession}`,
              { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 });
            if (data?.stat === "Not_Ok" && !data.norenordno) {
              lotLedger.releaseExit(account, member.lotId, "Broker rejected group exit");
              return reply(502, { message: "Broker rejected a group exit; check any already submitted orders", orders: submitted });
            }
            if (data?.stat !== "Ok" || typeof data.norenordno !== "string" || !data.norenordno.trim() ||
                !lotLedger.recordBrokerExit(account, member.lotId, intent, data.norenordno, "Group exit submitted")) {
              return reply(502, { message: "Group exit status is uncertain; check broker before retrying", orders: submitted });
            }
            submitted.push(data.norenordno);
          }
          return reply(202, { lot, orders: submitted });
        }
        if (reason === "Stop-loss" && protection) {
          const ctx = await protection.load(lot.symbol);
          const pendingStop = ctx.orders.find(order =>
            order.tsym === lot.symbol && order.exch === ctx.position.exch &&
            order.prd === ctx.position.prd &&
            String(order.prctyp || "").toUpperCase() === "SL-LMT" &&
            getOrderState(order) !== "final");
          if (pendingStop) {
            return reply(409, { message: "A pending SL-LMT order exists for this symbol", lot });
          }
          const intent = randomUUID();
          const reservation = lotLedger.reserveExit(account, lotId, intent);
          if (!reservation.reserved) return reply(409, { message: reservation.reason, lot: reservation.lot });
          const side = lot.side === "long" || lot.side === "BUY" ? "S" : "B";
          const body = {
            uid: account,
            actid: account,
            exch: ctx.position.exch,
            tsym: encodeSymbol(lot.symbol),
            qty: String(lot.remainingQuantity),
            prc: marketableLimitPrice(ltp, side === "S"),
            prd: ctx.position.prd,
            trantype: side,
            prctyp: "LMT",
            ret: "DAY",
            ordersource: "API",
          };
          const session = getStoredSession();
          const { data } = await axios.post(
            "https://piconnect.flattrade.in/PiConnectAPI/PlaceOrder",
            `jData=${JSON.stringify(body)}&jKey=${session.usersession}`,
            { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 }
          );
          if (data?.stat !== "Ok" || !data.norenordno) {
            lotLedger.releaseExit(account, lotId, "Fallback market-exit submission failed");
            return reply(502, { message: "Broker rejected the fallback market exit", lot });
          }
          lotLedger.recordBrokerExit(account, lotId, intent, data.norenordno,
            "Fallback market exit submitted after stop-loss crossing");
          return reply(202, { lot, brokerOrderId: data.norenordno, fallbackMarketExit: true });
        }
        if (reason === "Manual exit" && protection) {
          const order = await protection.emergencyExit(lot, requestedLots);
          return reply(202, { lot, brokerOrderId: order.orderId, emergency: true });
        }
        return reply(409, { message: "A confirmed SL-LMT is required before this position can be exited" });
      }
      if (managedStop) {
        if (reason !== "Manual exit") {
          const threshold = reason === "Stop-loss" ? watched.stopLoss : watched.target;
          if (!managedLots(lot.symbol) || threshold == null || !Number.isFinite(ltp) ||
              (reason === "Stop-loss" ? sign * (ltp - threshold) > 0 : sign * (ltp - threshold) < 0)) {
            return reply(409, { message: "Only the broker can trigger this stop unless a symbol-level protection crosses first" });
          }
        }
        const ctx = await protection.load(lot.symbol);
        const order = ctx.orders.find(o => o.norenordno === managedStop.orderId);
        const leaves = managedStop.quantity - Number(order?.fillshares || 0);
        const groupQuantity = managedStop.groupId
          ? lotLedger.listBySymbol(account, lot.symbol)
            .filter(member =>
              (member.entryOrderId || `legacy:${member.lotId}`) === managedStop.groupId &&
              member.remainingQuantity > 0)
            .reduce((sum, member) => sum + member.remainingQuantity, 0)
          : managedStop.lotId === null ? ctx.opening.quantity : lot.remainingQuantity;
        if (!order || getOrderState(order) !== "active" || managedStop.side !== ctx.opening.side ||
            managedStop.groupId && managedStop.groupId !== (lot.entryOrderId || `legacy:${lot.lotId}`) ||
            managedStop.lotId === null && !managedStop.groupId ||
            leaves > ctx.opening.quantity || leaves !== groupQuantity) {
          return reply(409, { message: "Stop quantity or side no longer matches the position" });
        }
        const size = Number(ctx.position.ls);
        const quantity = requestedLots === null ? groupQuantity : requestedLots * size;
        if (!Number.isSafeInteger(size) || size <= 0 ||
            !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > groupQuantity) {
          return reply(400, { message: "Select a valid number of open contract lots" });
        }
        await protection.stops.exit(managedStop, await protection.exitPrice(ctx.position),
          quantity === groupQuantity ? undefined : quantity);
        return reply(202, { lot, brokerOrderId: managedStop.orderId });
      }
      return reply(409, { message: "A confirmed SL-LMT is required before this position can be exited", lot });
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
    const virtualRevision = lot => `${lot.virtualStopLoss}|${lot.side}|${lot.remainingQuantity}|${lot.updatedAt}`;
    const virtualRule = lot => ({
      tsym: `@virtual:${lot.lotId}`, symbol: lot.symbol, instrument: lot.instrument, side: lot.side,
      entry: lot.entryAveragePrice, mode: "static", slPrice: lot.virtualStopLoss, slPoints: null,
      targetPrice: null, trailPoints: null, rev: virtualRevision(lot), monitor: "server",
    });
    const targetRevision = lot => `${lot.virtualTarget}|${lot.virtualTargetTrailStep}|${lot.side}|${lot.remainingQuantity}|${lot.updatedAt}`;
    const targetRule = lot => ({
      tsym: `@target:${lot.lotId}`, symbol: lot.symbol, instrument: lot.instrument, side: lot.side,
      entry: lot.entryAveragePrice, mode: "static", slPrice: null, slPoints: null,
      targetPrice: lot.virtualTarget, trailPoints: null, rev: targetRevision(lot), monitor: "server",
    });
    router.get("/risk/internal/lots", internal, (req, res) => {
      const parents = new Map<string, any>((riskStore?.list() ?? []).map((rule) => [rule.tsym, rule]));
      const account = lotAccount();
      for (const lot of lotLedger.list(account)) {
        if (lot.virtualTrailPendingStop == null || !protection || protection.isBusy(lot.symbol)) continue;
        const members = lotLedger.listBySymbol(account, lot.symbol).filter(member =>
          member.positionId === lot.positionId && member.remainingQuantity > 0 &&
          (lot.entryOrderId ? member.entryOrderId === lot.entryOrderId : member.lotId === lot.lotId));
        const ids = new Set(members.map(member => member.lotId));
        const stops = protection.stops.list(lot.symbol).filter(row =>
          row.groupId === (lot.entryOrderId || `legacy:${lot.lotId}`) || row.lotId && ids.has(row.lotId));
        const sign = lot.side === "long" ? 1 : -1;
        const manualSync = lot.virtualTrailPendingTarget == null;
        if (members.length && members.every(member => member.status === "OPEN" && !member.executionIntentId) &&
          stops.length && stops.reduce((sum, row) => sum + row.quantity - row.filledQuantity, 0) ===
            members.reduce((sum, member) => sum + member.remainingQuantity, 0) &&
          stops.every(row => row.state === "armed" && !row.pending &&
            (manualSync ? row.trigger === lot.virtualTrailPendingStop : sign * (row.trigger - lot.virtualTrailPendingStop) >= 0))) {
          lotLedger.updateVirtualGroup(account, lot.lotId, {
            stop: lot.virtualTrailPendingStop, ...(!manualSync && { target: lot.virtualTrailPendingTarget }),
            pendingStop: null, pendingTarget: null,
          }, true);
          notifyRiskChanged();
        } else if (stops.length && stops.every(row => row.state === "armed" && !row.pending) &&
          (manualSync ? stops.some(row => row.trigger !== lot.virtualTrailPendingStop) :
            stops.every(row => sign * (row.trigger - lot.virtualTrailPendingStop) < 0))) {
          lotLedger.updateVirtualGroup(account, lot.lotId, { pendingStop: null, pendingTarget: null }, true);
          console.warn("SL synchronization or target trailing was not confirmed", { symbol: lot.symbol });
          notifyRiskChanged();
        }
      }
      const all = lotLedger.list(account);
      const lots = (serverManagedAccount ? [] : all)
        .filter(lot => managedLots(lot.symbol) ||
          !protection?.stopForLot(lot) && !protection?.stops.get(lot.symbol, null))
        .map(monitoredLot)
        .filter(lot => lot.virtualStopLoss == null &&
          isLotMonitorable(lot, "server", managedLots(lot.symbol) ? null : parents.get(lot.symbol)));
      const virtual = all.filter(lot => lot.virtualStopLoss != null && lot.remainingQuantity > 0 &&
        lot.status === "OPEN" && lot.instrument && !lot.executionIntentId &&
        !protection?.ownsSymbol(lot.symbol) && !riskStore?.hasManualStops(lotAccount(), lot.symbol)).map(virtualRule);
      const groups = new Set<string>();
      const targets = all.filter(lot => {
        if (lot.virtualTarget == null || lot.remainingQuantity <= 0 || lot.status !== "OPEN" ||
            !lot.instrument || lot.executionIntentId) return false;
        const key = `${lot.positionId}|${lot.entryOrderId || lot.lotId}`;
        if (groups.has(key)) return false;
        groups.add(key);
        return true;
      }).map(targetRule);
      const virtualLevelsRevision = createHash("sha256").update(JSON.stringify(
        all.filter(lot => lot.remainingQuantity > 0)
          .map(lot => [lot.lotId, lot.virtualStopLoss, lot.virtualTarget, lot.virtualTargetTrailStep,
            lot.virtualTrailPendingStop, lot.virtualTrailPendingTarget])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      )).digest("hex");
      res.set("Cache-Control", "no-store").json({ lots: [
        ...lots.map(lot => lotMonitorRule(lot, managedLots(lot.symbol) ? null : parents.get(lot.symbol))), ...virtual, ...targets,
      ], virtualLevelsRevision });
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
        if (lotId.startsWith("@target:")) {
          if (reason !== "Target" || !protection) return res.status(409).json({ message: "Virtual target is unavailable" });
          const id = lotId.slice("@target:".length);
          const initial = lotLedger.get(lotAccount(), id);
          if (!initial) return res.set("Cache-Control", "no-store").json({ handled: false });
          try {
            const result = await protection.exclusive(initial.symbol, async () => {
              const account = lotAccount();
              const lot = lotLedger.get(account, id);
              if (!lot || lot.virtualTarget == null || lot.status !== "OPEN" || lot.executionIntentId ||
                  targetRevision(lot) !== rev ||
                  (lot.side === "long" ? ltp < lot.virtualTarget : ltp > lot.virtualTarget)) return null;
              if (lot.virtualTargetTrailStep != null) {
                if (lot.virtualTrailPendingStop != null) {
                  throw Object.assign(new Error("SL synchronization or target trailing is awaiting broker reconciliation"), { status: 409 });
                }
                const sign = lot.side === "long" ? 1 : -1;
                const step = Math.round(lot.virtualTargetTrailStep * 100);
                const current = Math.round(lot.virtualTarget * 100);
                const crossed = Math.floor((sign * (ltp * 100 - current) + 1e-8) / step);
                const stop = (current + sign * crossed * step) / 100;
                const target = (current + sign * (crossed + 1) * step) / 100;
                if (!Number.isSafeInteger(step) || step <= 0 || !Number.isFinite(target) || target <= 0 ||
                    lot.virtualStopLoss != null && sign * (stop - lot.virtualStopLoss) < 0) {
                  throw Object.assign(new Error("Cannot advance target trailing without weakening the stop or creating an invalid target"), { status: 409 });
                }
                const members = lotLedger.listBySymbol(account, lot.symbol).filter(member =>
                  member.positionId === lot.positionId && member.remainingQuantity > 0 &&
                  (lot.entryOrderId ? member.entryOrderId === lot.entryOrderId : member.lotId === lot.lotId));
                const ids = new Set(members.map(member => member.lotId));
                const stops = protection.stops.list(lot.symbol).filter(row =>
                  row.groupId === (lot.entryOrderId || `legacy:${lot.lotId}`) || row.lotId && ids.has(row.lotId));
                if (protection.stops.get(lot.symbol, null)) {
                  throw Object.assign(new Error("Shared managed stop cannot be trailed for a single group"), { status: 409 });
                }
                if (stops.length) {
                  if (stops.some(row => row.state !== "armed" || row.pending || row.partial ||
                      row.side !== lot.side) ||
                      stops.reduce((sum, row) => sum + row.quantity - row.filledQuantity, 0) !==
                        members.reduce((sum, member) => sum + member.remainingQuantity, 0)) {
                    throw Object.assign(new Error("Broker stop is unconfirmed or does not cover the group"), { status: 409 });
                  }
                  await protection.load(lot.symbol);
                  lotLedger.updateVirtualGroup(account, id, { pendingStop: stop, pendingTarget: target }, true);
                  for (const row of stops) {
                    if (sign * (row.trigger - stop) < 0) {
                      await protection.stops.edit(row, { trigger: stop, ...(row.target != null && { target }) });
                    }
                  }
                  return { trailing: "awaiting_broker_confirmation" };
                }
                lotLedger.updateVirtualGroup(account, id, {
                  stop, target, pendingStop: null, pendingTarget: null,
                }, true);
                return { trailing: "advanced" };
              }
              if (riskStore?.getExitOrderId(account, lot.symbol) || lotLedger.listBySymbol(account, lot.symbol).some(member =>
                member.executionIntentId && ["EXIT_PENDING", "EXIT_PARTIALLY_FILLED"].includes(member.status))) {
                throw Object.assign(new Error("An exit is already in progress"), { status: 409 });
              }
              const session = getStoredSession();
              if (!session?.usersession || session.userid !== account) {
                throw Object.assign(new Error("Broker session unavailable"), { status: 401 });
              }
              const read = async (endpoint: string, fields: Record<string, string>) => asBook((await axios.post(
                `https://piconnect.flattrade.in/PiConnectAPI/${endpoint}`,
                `jData=${JSON.stringify({ uid: account, ...fields })}&jKey=${session.usersession}`,
                { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 },
              )).data, endpoint);
              const positions = (await read("PositionBook", { actid: account })).filter(position =>
                position.tsym === lot.symbol && position.exch === lot.exchange && position.prd === lot.productType);
              const open = Number(positions[0]?.netqty);
              const members = lotLedger.listBySymbol(account, lot.symbol).filter(member =>
                member.positionId === lot.positionId && member.remainingQuantity > 0 &&
                (lot.entryOrderId ? member.entryOrderId === lot.entryOrderId : member.lotId === lot.lotId));
              const quantity = members.reduce((sum, member) => sum + member.remainingQuantity, 0);
              if (positions.length !== 1 || !Number.isSafeInteger(open) ||
                  (lot.side === "long" ? open <= 0 : open >= 0) || quantity <= 0 || quantity > Math.abs(open)) {
                throw Object.assign(new Error("Position changed; target exit was not sent"), { status: 409 });
              }
              const orders = await read("OrderBook", { prd: lot.productType });
              const exitSide = lot.side === "long" ? "S" : "B";
              const active = orders.filter(order => order.tsym === lot.symbol && order.exch === lot.exchange &&
                order.prd === lot.productType && order.trantype === exitSide && getOrderState(order) !== "final");
              const managedStop = protection.stopForLot(lot) ?? protection.stops.get(lot.symbol, null);
              const otherOrders = active.filter(order => order.norenordno !== managedStop?.orderId);
              if (otherOrders.some(order => String(order.prctyp || "").toUpperCase() !== "SL-LMT")) {
                throw Object.assign(new Error("A broker exit is already pending"), { status: 409 });
              }
              const ownedOrder = active.find(order => order.norenordno === managedStop?.orderId);
              if (managedStop && (managedStop.kind === "emergency_exit" || managedStop.state !== "armed" ||
                  !managedStop.orderId || !ownedOrder ||
                  String(ownedOrder.prctyp || "").toUpperCase() !== "SL-LMT")) {
                throw Object.assign(new Error("Managed protection or an exit is unconfirmed; check broker"), { status: 409 });
              }
              if (managedStop && !otherOrders.length) {
                const exit = await performLotExitCore(id, "Manual exit", ltp);
                if (exit.status !== 202) throw Object.assign(new Error(exit.body.message), { status: exit.status });
                return { brokerOrderId: exit.body.brokerOrderId };
              }
              const submitted = [];
              for (const member of members) {
                const intent = randomUUID();
                const reservation = lotLedger.reserveExit(account, member.lotId, intent, "Virtual target exit submission pending");
                if (!reservation.reserved) throw Object.assign(new Error("A group exit is already in progress"), { status: 409 });
                const body = {
                  uid: account, actid: account, exch: lot.exchange, tsym: encodeSymbol(lot.symbol),
                  qty: String(reservation.quantity), prc: marketableLimitPrice(ltp, exitSide === "S"),
                  prd: lot.productType, trantype: exitSide, prctyp: "LMT", ret: "DAY", ordersource: "API",
                };
                const { data } = await axios.post("https://piconnect.flattrade.in/PiConnectAPI/PlaceOrder",
                  `jData=${JSON.stringify(body)}&jKey=${session.usersession}`,
                  { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 });
                if (data?.stat === "Not_Ok" && !data.norenordno) {
                  lotLedger.releaseExit(account, member.lotId, "Broker rejected virtual target exit");
                  throw Object.assign(new Error("Broker rejected a target exit; check previously submitted orders"), { status: 502 });
                }
                if (data?.stat !== "Ok" || typeof data.norenordno !== "string" || !data.norenordno.trim() ||
                    !lotLedger.recordBrokerExit(account, member.lotId, intent, data.norenordno, "Virtual target exit submitted")) {
                  throw Object.assign(new Error("Target exit status is uncertain; check broker before retrying"), { status: 502 });
                }
                submitted.push(data.norenordno);
              }
              return { orders: submitted };
            });
            notifyRiskChanged();
            if (result && reconciliationService) void reconciliationService.requestNow("virtual_target_exit");
            return res.set("Cache-Control", "no-store").json({ handled: Boolean(result), ...result });
          } catch (error) {
            console.error("Virtual target exit not confirmed", { status: error.status, code: error.code });
            return res.status(error.status || 502).json({ message: error.status ? error.message : "Target exit status is uncertain; check broker" });
          }
        }
        if (lotId.startsWith("@virtual:")) {
          if (reason !== "Stop-loss" || !protection) return res.status(409).json({ message: "Virtual SL is unavailable" });
          const id = lotId.slice("@virtual:".length);
          const initial = lotLedger.get(lotAccount(), id);
          if (!initial) return res.set("Cache-Control", "no-store").json({ handled: false });
          try {
            const result = await protection.exclusive(initial.symbol, async () => {
              const account = lotAccount();
              const lot = lotLedger.get(account, id);
              if (!lot || lot.virtualStopLoss == null || lot.status !== "OPEN" ||
                  lot.executionIntentId || virtualRevision(lot) !== rev ||
                  (lot.side === "long" ? ltp > lot.virtualStopLoss : ltp < lot.virtualStopLoss)) {
                return null;
              }
              if (protection.ownsSymbol(lot.symbol) || riskStore?.hasManualStops(account, lot.symbol)) {
                throw Object.assign(new Error("Broker SL-LMT exists or is unconfirmed; virtual SL is suspended"), { status: 409 });
              }
              if (riskStore?.getExitOrderId(account, lot.symbol) ||
                  lotLedger.listBySymbol(account, lot.symbol).some(member =>
                    member.executionIntentId && ["EXIT_PENDING", "EXIT_PARTIALLY_FILLED"].includes(member.status))) {
                throw Object.assign(new Error("An exit is in progress; virtual SL is suspended"), { status: 409 });
              }
              const ctx = await protection.load(lot.symbol);
              const open = Number(ctx.position.netqty);
              if (ctx.position.exch !== lot.exchange || ctx.position.prd !== lot.productType ||
                  !Number.isSafeInteger(open) || (lot.side === "long" ? open <= 0 : open >= 0) ||
                  Math.abs(open) < lot.remainingQuantity) {
                throw Object.assign(new Error("Position changed; virtual SL exit was not sent"), { status: 409 });
              }
              const exitSide = lot.side === "long" ? "S" : "B";
              if (ctx.orders.some(order => order.tsym === lot.symbol && order.exch === lot.exchange &&
                  order.prd === lot.productType && getOrderState(order) !== "final" &&
                  (String(order.prctyp || "").toUpperCase() === "SL-LMT" || order.trantype === exitSide))) {
                throw Object.assign(new Error("A pending broker stop or exit exists; virtual SL is suspended"), { status: 409 });
              }
              const intent = randomUUID();
              const reservation = lotLedger.reserveExit(account, id, intent, "Virtual SL exit submission pending");
              if (!reservation.reserved) throw Object.assign(new Error(reservation.reason), { status: 409 });
              const session = getStoredSession();
              if (!session?.usersession || session.userid !== account) {
                lotLedger.releaseExit(account, id, "Broker session unavailable before virtual SL exit");
                throw Object.assign(new Error("Broker session unavailable"), { status: 401 });
              }
              const body = {
                uid: account, actid: account, exch: lot.exchange, tsym: encodeSymbol(lot.symbol),
                qty: String(reservation.quantity), prc: marketableLimitPrice(ltp, exitSide === "S"),
                prd: lot.productType, trantype: exitSide, prctyp: "LMT", ret: "DAY", ordersource: "API",
              };
              const { data } = await axios.post("https://piconnect.flattrade.in/PiConnectAPI/PlaceOrder",
                `jData=${JSON.stringify(body)}&jKey=${session.usersession}`,
                { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 });
              if (data?.stat === "Not_Ok" && !data.norenordno) {
                lotLedger.releaseExit(account, id, "Broker rejected virtual SL exit");
                throw Object.assign(new Error("Broker rejected the virtual SL exit"), { status: 502 });
              }
              if (data?.stat !== "Ok" || typeof data.norenordno !== "string" || !data.norenordno.trim()) {
                throw Object.assign(new Error("Virtual SL exit status is uncertain; check broker"), { status: 502 });
              }
              if (!lotLedger.recordBrokerExit(account, id, intent, data.norenordno, "Virtual SL exit submitted")) {
                throw Object.assign(new Error("Virtual SL exit acknowledgement could not be recorded; check broker"), { status: 502 });
              }
              return data.norenordno;
            });
            notifyRiskChanged();
            if (result && reconciliationService) void reconciliationService.requestNow("virtual_sl_exit");
            return res.set("Cache-Control", "no-store").json({ handled: Boolean(result), ...(result && { brokerOrderId: result }) });
          } catch (error) {
            console.error("Virtual SL exit not confirmed", { status: error.status, code: error.code });
            return res.status(error.status || 502).json({ message: error.status ? error.message : "Virtual SL exit status is uncertain; check broker" });
          }
        }
        if (serverManagedAccount) {
          return res.status(409).json({ message: "Only explicitly configured virtual SLs may trigger lot exits" });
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
        const state = protection?.stopForLot(lot)?.state;
        return lot.remainingQuantity > 0 && (!isLotExitPending(lot) || state === "working") &&
          state !== "exiting" && lot.status !== "EXIT_COMPLETED" &&
          (!exchange || lot.exchange === exchange) && (!productType || lot.productType === productType);
      });
      const groups = new Map<string, typeof eligible>();
      for (const lot of eligible) {
        const groupId = protection?.stopForLot(lot)?.groupId || lot.entryOrderId || `legacy:${lot.lotId}`;
        groups.set(groupId, [...(groups.get(groupId) ?? []), lot]);
      }
      const exitGroups = [...groups.values()];
      if (all) count = exitGroups.length;
      if (!count || count > exitGroups.length) {
        return res.status(409).json({
          message: `Only ${exitGroups.length} lot group(s) of ${symbol} are available to exit`,
        });
      }
      const results = [];
      for (const group of exitGroups.slice(0, count)) {
        const groupStop = protection?.stops.list(symbol).find(row =>
          row.groupId && group.some(lot =>
            row.groupId === (lot.entryOrderId || `legacy:${lot.lotId}`)));
        const members = groupStop || !group.some(lot => protection?.stopForLot(lot)) ? [group[0]] : group;
        const outcomes = [];
        for (const lot of members) {
          const result = await performLotExit(lot.lotId, "Manual exit", ltp);
          outcomes.push({ lotId: lot.lotId, status: result.status, message: result.body.message });
          if (result.status !== 202) break;
        }
        results.push({ groupId: groupStop?.groupId || group[0].entryOrderId || `legacy:${group[0].lotId}`, outcomes });
        if (outcomes.length !== members.length || outcomes.some(item => item.status !== 202)) break;
      }
      const submitted = results.filter(item =>
        item.outcomes.length > 0 && item.outcomes.every(outcome => outcome.status === 202)).length;
      const body = { requested: count, submitted, results };
      if (submitted === 0) {
        const failure = results.flatMap(item => item.outcomes).find(item => item.status !== 202);
        return res.status(failure?.status || 409).json({ ...body, message: failure?.message || "No lot exit was submitted" });
      }
      res.status(202).json(body);
    });
    router.post("/lots/:lotId/exit", requireTradingEnabled, requireServerManagedTrading,
      async (req, res) => {
        const requested = req.body?.lots;
        if (requested != null && (!Number.isSafeInteger(requested) || requested <= 0)) {
          return res.status(400).json({ message: "A positive whole number of lots is required" });
        }
        return sendResult(res, await performLotExit(req.params.lotId, "Manual exit", req.body?.ltp,
          { lots: requested ?? null }));
      });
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
  router.post(["/placeOrder", "/exitOrder", "/stopOrder"], requireTradingEnabled, requireServerManagedTrading, async (req, res) => {
    const manualExit = req.url.split("?")[0] === "/exitOrder";
    let manualStop = req.url.split("?")[0] === "/stopOrder";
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
    if (String(jData.prctyp || "").toUpperCase() === "SL-LMT") manualStop = true;

    let trailSettings;
    if ((manualExit || manualStop) && req.headers["x-steadfast-target-trail"] !== undefined) {
      return res.status(400).json({ message: "Manual orders do not accept entry protection settings" });
    }
    if (req.headers["x-steadfast-target-trail"] !== undefined) {
      if (!protection) return res.status(503).json({ message: "Broker target trailing is unavailable" });
      try { trailSettings = entryTrailSettings(req.headers["x-steadfast-target-trail"]); }
      catch (error) { return res.status(400).json({ message: error.message }); }
    }
    if (restrictedTrading && !manualExit && !manualStop && !trailSettings) {
      return res.status(409).json({ message: "Server target trailing and broker SL-LMT are required for every managed entry" });
    }
    if (restrictedTrading) {
      if (Object.keys(jData).some((field) => !serverManagedOrderFields.has(field) &&
          !(manualStop && ["trgprc", "lotSize"].includes(field)))) {
        return res.status(400).json({ message: "Unsupported server-managed order fields" });
      }
      if (!(manualStop ? ["SL-LMT"] : ["MKT", "LMT"]).includes(jData.prctyp)) {
        return res.status(400).json({ message: "Unsupported server-managed order type" });
      }
      if (manualExit && jData.prctyp !== "LMT") {
        return res.status(400).json({ message: "Flattrade manual exits require a marketable limit order" });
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
        (jData.prctyp !== "MKT" && Number(jData.prc) <= 0)
      ) {
        return res.status(400).json({ message: "Invalid server-managed order parameters" });
      }
      const quantity = Number(jData.qty);
      if (!/^\d+$/.test(String(jData.qty)) || !Number.isSafeInteger(quantity) || quantity <= 0) {
        return res.status(400).json({ message: "Order quantity must be a positive whole number" });
      }

      let lotSize;
      if (!manualStop) {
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
      }

      const currentSession = getSession(req);
      if (manualStop) {
        if (typeof jKey !== "string" || /[&\r\n]/.test(jKey) ||
            typeof currentSession.userid !== "string" || !currentSession.userid ||
            /[&\r\n]/.test(currentSession.userid)) {
          return res.status(503).json({ message: "Invalid broker session; order was not sent" });
        }
        const trigger = Number(jData.trgprc);
        const limit = Number(jData.prc);
        if (!/^\d+(?:\.\d+)?$/.test(String(jData.trgprc)) || !Number.isFinite(trigger) || trigger <= 0 ||
            (jData.trantype === "S"
              ? limit > trigger
              : limit < trigger && Number((trigger - limit).toFixed(2)) !== 1)) {
          return res.status(400).json({ message: "Invalid SL-LMT trigger or limit price" });
        }
        const submitted: Array<{ orderId: string; quantity: number; operation: string }> = [];
        const associatedLotId = req.headers["x-steadfast-lot-id"];
        if (associatedLotId != null) {
          const lot = typeof associatedLotId === "string" && lotLedger?.get(currentSession.userid, associatedLotId);
          const members = lot && lotLedger.listBySymbol(currentSession.userid, lot.symbol).filter(member =>
            member.positionId === lot.positionId && member.remainingQuantity > 0 &&
            (lot.entryOrderId ? member.entryOrderId === lot.entryOrderId : member.lotId === lot.lotId));
          if (!lot || lot.symbol !== jData.tsym || lot.exchange !== jData.exch || lot.productType !== jData.prd ||
              jData.trantype !== (lot.side === "long" ? "S" : "B") ||
              members.reduce((sum, member) => sum + member.remainingQuantity, 0) !== quantity ||
              protection?.stopForLot(lot) || quantity > Number(jData.lotSize) * MAX_ORDER_LOTS ||
              riskStore?.manualStopIntents(currentSession.userid).some(intent => {
                const linked = intent.lot_id && lotLedger.get(currentSession.userid, String(intent.lot_id));
                return linked?.positionId === lot.positionId &&
                  (lot.entryOrderId ? linked.entryOrderId === lot.entryOrderId : linked.lotId === lot.lotId);
              })) {
            return res.status(409).json({ message: "Manual stop must uniquely cover this unprotected entry group; edit existing protection instead" });
          }
        }
        let requestInFlight = false;
        let brokerRejection: string | null = null;
        const submitManualStop = async () => {
        try {
          if (typeof associatedLotId === "string") {
            if (!protection) return res.status(503).json({ message: "Server group protection is unavailable" });
            const current = lotLedger.get(currentSession.userid, associatedLotId);
            if (!current || current.remainingQuantity <= 0) return res.status(409).json({ message: "Entry group is no longer open" });
            await protection.validateManualGroupStop(current, quantity, trigger, limit);
          }
          if (protection && lotLedger.listBySymbol(currentSession.userid, jData.tsym).some(lot =>
            lot.executionIntentId && ["EXIT_PENDING", "EXIT_PARTIALLY_FILLED"].includes(lot.status))) {
            return res.status(409).json({ message: "An exit is in progress; confirm it before placing an SL-LMT" });
          }
          const request = async (fields: Record<string, string>) => {
            try {
              return (await axios.post(
                "https://piconnect.flattrade.in/PiConnectAPI/PlaceOrder",
                orderPayload(fields, jKey),
                { timeout: 10000, maxRedirects: 0, headers: { "Content-Type": "application/x-www-form-urlencoded" } }
              )).data;
            } catch (error) {
              const response = error.response;
              const data = response?.data;
              if (response?.status >= 400 && response.status < 500 && data?.stat === "Not_Ok" &&
                  typeof data.emsg === "string" && data.emsg.trim() && !data.norenordno && !data.result) {
                return { stat: "Not_Ok", emsg: data.emsg.split(jKey).join("[redacted]").slice(0, 500) };
              }
              throw error;
            }
          };
          const hintedLotSize = Number(jData.lotSize);
          const chunkLimit = Number.isSafeInteger(hintedLotSize) && hintedLotSize > 0
            ? hintedLotSize * MAX_ORDER_LOTS : quantity;
          let remaining = quantity;
          while (remaining > 0) {
            if (getSession(req)?.usersession !== jKey) throw Object.assign(new Error("Broker session changed; order was not sent"), { status: 401 });
            const chunk = Math.min(remaining, chunkLimit);
            const fields = {
              uid: currentSession.userid, actid: currentSession.userid, exch: jData.exch,
              tsym: encodeSymbol(jData.tsym), prd: jData.prd, trantype: jData.trantype,
              prctyp: "SL-LMT", ret: "DAY", qty: String(chunk),
              prc: limit.toFixed(2), trgprc: trigger.toFixed(2),
            };
            const intent = randomUUID();
            if (protection) riskStore.beginManualStop(intent, currentSession.userid, jData.tsym, jData.exch, jData.prd,
              typeof associatedLotId === "string" ? associatedLotId : null);
            requestInFlight = true;
            const result = await request(fields);
            if (result?.stat !== "Ok" || typeof result.norenordno !== "string" || !result.norenordno.trim()) {
              if (result?.stat === "Not_Ok" && typeof result.emsg === "string" && result.emsg.trim() && !result.norenordno) {
                if (protection) riskStore.clearManualStop(intent);
                requestInFlight = false;
                brokerRejection = result.emsg.trim().split(jKey).join("[redacted]").slice(0, 500);
                if (!submitted.length) return res.json({ stat: "Not_Ok", emsg: brokerRejection });
              }
              throw new Error("Stop order acknowledgement is missing or rejected");
            }
            if (protection) riskStore.acknowledgeManualStop(intent, result.norenordno);
            requestInFlight = false;
            submitted.push({ orderId: result.norenordno, quantity: chunk, operation: "created" });
            remaining -= chunk;
          }
          return res.json({ stat: "Ok", norenordno: submitted[0].orderId, orders: submitted });
        } catch (error) {
          console.error("Manual SL-LMT submission failed", { code: error.code, status: error.response?.status });
          return res.status(error.status || 502).json({
            message: submitted.length ? `Some stop orders were submitted.${brokerRejection
              ? ` Broker rejected the remaining quantity: ${brokerRejection}.` : ""} Check broker status before retrying.`
              : error.status ? error.message : requestInFlight
                ? "Stop order status is uncertain. Check broker status before retrying."
                : "Unable to send the stop order",
            orders: submitted,
          });
        } finally {
          if (reconciliationService) void reconciliationService.requestNow("manual_stop_order");
        }
        };
        try {
          return await (protection ? protection.exclusive(jData.tsym, submitManualStop) : submitManualStop());
        } catch (error) {
          return res.status(error.status || 502).json({
            message: error.status ? error.message : "Unable to submit the stop order",
          });
        }
      }
      const currentStop = !manualExit && protection?.stops.list(jData.tsym)[0];
      if (manualExit) {
        try {
          const positions = (await axios.post("https://piconnect.flattrade.in/PiConnectAPI/PositionBook",
            `jKey=${jKey}&jData=${JSON.stringify({ uid: currentSession.userid, actid: currentSession.userid })}`,
            { timeout: 10000, headers: { "Content-Type": "application/x-www-form-urlencoded" } })).data;
          if (!Array.isArray(positions)) {
            return res.status(502).json({ message: "Cannot verify the open position; exit was not sent" });
          }
          const matching = positions.filter(position =>
            position.tsym === jData.tsym && position.exch === jData.exch && position.prd === jData.prd);
          const open = Number(matching[0]?.netqty);
          if (matching.length !== 1 || !Number.isSafeInteger(open) || open === 0 ||
              quantity > Math.abs(open) || jData.trantype !== (open > 0 ? "S" : "B")) {
            return res.status(409).json({ message: "Exit side or quantity no longer matches the open position" });
          }
          jData.prc = marketableLimitPrice(matching[0].lp, open > 0);
        } catch (error) {
          console.error("Unable to prepare manual Flattrade exit", { code: error.code });
          return res.status(502).json({ message: "Cannot verify the position or price; exit was not sent" });
        }
      } else if (!trailSettings) {
        if (currentStop && jData.trantype === (currentStop.side === "long" ? "B" : "S")) {
          trailSettings = { resizeOnly: true };
        } else {
          return res.status(409).json({ message: "Mandatory server target trailing and SL-LMT settings are required" });
        }
      }
      if (!manualExit && (protection?.isBusy(jData.tsym) || protection?.stops.list(jData.tsym).some(stop =>
        jData.trantype === (stop.side === "long" ? "S" : "B")))) {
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
      ? { ...jData, tsym: encodeSymbol(jData.tsym) }
      : jData;
    const entryTag = trailSettings ? `ste${randomUUID().replace(/-/g, "").slice(0, 16)}` : null;
    if (entryTag) brokerOrder.remarks = entryTag;
    if (manualExit) brokerOrder.remarks = `smx${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const payload = restrictedTrading
      ? orderPayload(brokerOrder, jKey)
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
