import * as assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Request, RequestHandler, Response } from "express";
import axios from "./helpers/axios.js";
import { createFlattradeRouter } from "../src/routes/flattrade.js";
import { createLotLedger } from "../src/stores/lotLedger.js";
import { createRiskStore } from "../src/stores/riskStore.js";
import { effectiveLotLevels, lotRevision, planLotSync, planMissingProtectedLots } from "../src/domain/lotSync.js";

const tsym = "NIFTY01DEC26C26150";
const position = { tsym, exch: "NFO", prd: "M", netqty: "150", netavgprc: "100", ls: "75", lp: "100" };
const trades = [{ tsym, exch: "NFO", prd: "M", trantype: "B", norenordno: "A1", flqty: "150", flprc: "100", fltm: "01-12-2026 09:15:00" }];

test("independent symbol and lot protection uses the first crossing for long and short positions", () => {
  const parent = { status: "armed", slPrice: 95, targetPrice: 120 };
  assert.deepEqual(effectiveLotLevels({ side: "long", stopLoss: 90, target: 110 }, parent, true),
    { stopLoss: 95, target: 110 });
  assert.deepEqual(effectiveLotLevels({ side: "short", stopLoss: 110, target: 90 },
    { ...parent, slPrice: 105, targetPrice: 80 }, true), { stopLoss: 105, target: 90 });
});

function dispatch(router: RequestHandler, method: string, url: string, body: Record<string, any> = {},
  headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      set() { return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); },
    };
    router({ method, url, headers, query: {}, body } as unknown as Request, res as unknown as Response,
      (error) => reject(error || new Error(`No route handled ${method} ${url}`)));
  });
}

test("lot planning splits an order into contract lots and trims broker-side exits first-in-first-out", () => {
  const first = planLotSync({ position, trades, lotSize: 75, existingLots: [] });
  assert.deepEqual(first.lots.map((lot) => [lot.lotId, lot.quantity, lot.remainingQuantity]),
    [[`${tsym}:A1:L1`, 75, 75], [`${tsym}:A1:L2`, 75, 75]]);

  const afterExternalExit = planLotSync({
    position: { ...position, netqty: "75" }, trades, lotSize: 75, existingLots: first.lots,
  });
  assert.deepEqual(afterExternalExit.lots.map((lot) => lot.remainingQuantity), [0, 75]);

  const carriedForward = planLotSync({
    position: { ...position, netqty: "225" }, trades, lotSize: 75, existingLots: first.lots,
  });
  assert.deepEqual(carriedForward.lots.map((lot) => [lot.lotId, lot.remainingQuantity]).slice(-1),
    [[`${tsym}:legacy:L1`, 75]]);
});

test("discovers missing protected groups only from a complete, unambiguous current lifecycle", () => {
  const position60 = { ...position, netqty: "60", daybuyqty: "80", daysellqty: "20", cfbuyqty: "0", cfsellqty: "0" };
  const fill = (orderId, fillId, side, quantity, time) => ({
    tsym, exch: "NFO", prd: "M", trantype: side, norenordno: orderId,
    flid: fillId, flqty: String(quantity), flprc: "100", fltm: `01-12-2026 ${time}`,
  });
  const executions = [
    fill("old", "F0", "B", 20, "09:15:00"),
    fill("old-exit", "F1", "S", 20, "09:16:00"),
    fill("A", "F2", "B", 20, "09:17:00"),
    fill("B", "F3", "B", 20, "09:18:00"),
    fill("C", "F4", "B", 20, "09:19:00"),
  ];
  const existing = [{
    lotId: `${tsym}:A:L1`, positionId: `NFO:M:${tsym}`, entryOrderId: "A",
    quantity: 20, remainingQuantity: 20, side: "long", status: "OPEN",
  }];
  const plan = () => planMissingProtectedLots({
    position: position60, trades: executions, lotSize: 20, existingLots: existing, tradingDay: "2026-12-01",
  });
  assert.deepEqual(plan().map(lot => [lot.entryOrderId, lot.remainingQuantity]), [["B", 20], ["C", 20]]);
  assert.equal(existing.length, 1);
  assert.throws(() => planMissingProtectedLots({
    position: { ...position60, netqty: "40", daysellqty: "40" },
    trades: [...executions, fill("exit", "F5", "S", 20, "09:20:00")],
    lotSize: 20, existingLots: existing, tradingDay: "2026-12-01",
  }), /exit_or_reversal_unallocated/);
  assert.throws(() => planMissingProtectedLots({
    position: position60, trades: executions.slice(0, -1), lotSize: 20, existingLots: existing,
    tradingDay: "2026-12-01",
  }), /position_history_unverified/);
  assert.throws(() => planMissingProtectedLots({
    position: position60, trades: executions, lotSize: 20,
    existingLots: [{ ...existing[0], entryOrderId: "unknown" }], tradingDay: "2026-12-01",
  }), /existing_lots_mismatch/);
});

test("lot exits without an owned confirmed SL-LMT are blocked without submitting market orders", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "steadfast-lot-exit-"));
  const original = { trading: process.env.TRADING_ENABLED, client: process.env.FLATTRADE_CLIENT_ID, post: axios.post };
  process.env.TRADING_ENABLED = "true";
  delete process.env.FLATTRADE_CLIENT_ID;
  const lotLedger = createLotLedger(directory);
  t.after(() => {
    axios.post = original.post;
    if (original.trading === undefined) delete process.env.TRADING_ENABLED;
    else process.env.TRADING_ENABLED = original.trading;
    if (original.client !== undefined) process.env.FLATTRADE_CLIENT_ID = original.client;
    lotLedger.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const placed = [];
  axios.post = async (url, payload) => {
    if (url.endsWith("/PositionBook")) return { data: [position] };
    if (url.endsWith("/TradeBook")) return { data: trades };
    if (url.endsWith("/PlaceOrder")) {
      placed.push(JSON.parse(String(payload).match(/jData=(.*)&jKey/)[1]));
      return { data: { stat: "Ok", norenordno: `EXIT${placed.length}` } };
    }
    throw new Error(`Unexpected request ${url}`);
  };
  const router = createFlattradeRouter(
    { flattrade: { usersession: "fake-session", userid: "fake-user" }, shoonya: { usersession: "", userid: "" } },
    "a".repeat(32), async () => {}, undefined, null, "production", true, null, null, lotLedger);

  const synced = (await dispatch(router, "POST", "/lots/sync")).body.lots;
  assert.equal(synced.length, 2);
  const [lotOne, lotTwo] = synced;
  assert.equal((await dispatch(router, "PATCH", `/lots/${encodeURIComponent(lotOne.lotId)}/protection`,
    { stopLoss: 90, monitor: "ui" })).status, 409);

  await assert.rejects(dispatch(router, "POST", `/lots/${encodeURIComponent(lotOne.lotId)}/trigger`,
    { reason: "Stop-loss", ltp: 89 }), /No route handled/);
  const blockedLot = await dispatch(router, "POST", `/lots/${encodeURIComponent(lotOne.lotId)}/exit`,
    { ltp: 100 });
  assert.equal(blockedLot.status, 409);
  assert.match(blockedLot.body.message, /confirmed SL-LMT/);
  assert.equal(lotLedger.get("fake-user", lotOne.lotId).status, "OPEN");
  assert.equal(lotLedger.get("fake-user", lotTwo.lotId).status, "OPEN");

  const tooMany = await dispatch(router, "POST", "/lots/exit", { symbol: tsym, lots: 2, ltp: 100 });
  assert.equal(tooMany.status, 409);
  assert.match(tooMany.body.message, /Only 1 lot group/);
  assert.equal((await dispatch(router, "POST", "/lots/exit", { symbol: tsym, lots: 0 })).status, 400);

  const exited = await dispatch(router, "POST", "/lots/exit", { symbol: tsym, lots: 1, ltp: 100 });
  assert.equal(exited.status, 409);
  assert.match(exited.body.message, /confirmed SL-LMT/);
  assert.equal(placed.length, 0);
  assert.equal(lotLedger.get("fake-user", lotTwo.lotId).status, "OPEN");
});

test("unprotected lots are not sent to the server monitor or exited by a virtual trigger", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "steadfast-lot-monitor-"));
  const original = { trading: process.env.TRADING_ENABLED, client: process.env.FLATTRADE_CLIENT_ID, post: axios.post };
  process.env.TRADING_ENABLED = "true";
  delete process.env.FLATTRADE_CLIENT_ID;
  const lotLedger = createLotLedger(directory);
  t.after(() => {
    axios.post = original.post;
    if (original.trading === undefined) delete process.env.TRADING_ENABLED;
    else process.env.TRADING_ENABLED = original.trading;
    if (original.client !== undefined) process.env.FLATTRADE_CLIENT_ID = original.client;
    lotLedger.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const placed = [];
  axios.post = async (url, payload) => {
    if (url.endsWith("/PositionBook")) return { data: [{ ...position, token: "123" }] };
    if (url.endsWith("/TradeBook")) return { data: trades };
    if (url.endsWith("/PlaceOrder")) {
      placed.push(JSON.parse(String(payload).match(/jData=(.*)&jKey/)[1]));
      return { data: { stat: "Ok", norenordno: `EXIT${placed.length}` } };
    }
    throw new Error(`Unexpected request ${url}`);
  };
  let notifications = 0;
  const token = "a".repeat(32);
  const auth = { "x-steadfast-internal-token": token };
  const router = createFlattradeRouter(
    { flattrade: { usersession: "fake-session", userid: "fake-user" }, shoonya: { usersession: "", userid: "" } },
    token, async () => {}, undefined, null, "production", true, null, null, lotLedger, () => { notifications++; });

  const [first, second] = (await dispatch(router, "POST", "/lots/sync")).body.lots;
  assert.equal(first.instrument, "NFO|123");
  assert.equal((await dispatch(router, "GET", "/risk/internal/lots", {}, {})).status, 403);
  assert.deepEqual((await dispatch(router, "GET", "/risk/internal/lots", {}, auth)).body.lots, []);

  const before = notifications;
  assert.equal((await dispatch(router, "PATCH", `/lots/${encodeURIComponent(first.lotId)}/protection`,
    { stopLoss: 90 })).status, 409);
  assert.equal((await dispatch(router, "PATCH", `/lots/${encodeURIComponent(second.lotId)}/protection`,
    { target: 120, monitor: "ui" })).status, 409);
  assert.equal(notifications, before);
  assert.deepEqual((await dispatch(router, "GET", "/risk/internal/lots", {}, auth)).body.lots, []);

  const blocked = await dispatch(router, "POST", "/risk/internal/lots/trigger",
    { lotId: first.lotId, reason: "Stop-loss", ltp: 89, rev: "unprotected", quoteAt: Date.now() }, auth);
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.message, /explicitly configured virtual SL/);
  assert.equal(placed.length, 0);
  assert.equal(lotLedger.get("fake-user", second.lotId).status, "OPEN");
  assert.deepEqual((await dispatch(router, "GET", "/risk/internal/lots", {}, auth)).body.lots, []);
});

test("a lot is not exited while a position-level exit is already running for its symbol", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "steadfast-lot-guard-"));
  const original = { trading: process.env.TRADING_ENABLED, client: process.env.FLATTRADE_CLIENT_ID, post: axios.post };
  process.env.TRADING_ENABLED = "true";
  delete process.env.FLATTRADE_CLIENT_ID;
  const lotLedger = createLotLedger(directory);
  const riskStore = createRiskStore(directory);
  t.after(() => {
    axios.post = original.post;
    if (original.trading === undefined) delete process.env.TRADING_ENABLED;
    else process.env.TRADING_ENABLED = original.trading;
    if (original.client !== undefined) process.env.FLATTRADE_CLIENT_ID = original.client;
    lotLedger.close();
    riskStore.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  let orders = 0;
  axios.post = async (url) => {
    if (url.endsWith("/PositionBook")) return { data: [position] };
    if (url.endsWith("/TradeBook")) return { data: trades };
    if (url.endsWith("/PlaceOrder")) { orders++; return { data: { stat: "Ok", norenordno: "EXIT" } }; }
    throw new Error(`Unexpected request ${url}`);
  };
  const router = createFlattradeRouter(
    { flattrade: { usersession: "fake-session", userid: "fake-user" }, shoonya: { usersession: "", userid: "" } },
    "a".repeat(32), async () => {}, undefined, null, "production", true, riskStore, null, lotLedger);
  const [lot] = (await dispatch(router, "POST", "/lots/sync")).body.lots;
  riskStore.saveDefault("fake-user", "M", { openingOrderId: "A1", openingFillId: "1", openingPrice: 100 }, {
    tsym, instrument: "NFO|123", side: "long", entry: 100, mode: "target_trail", slPrice: 90, slPoints: 10,
    targetPrice: 120, trailPoints: 10, monitor: "server",
  }, null);
  assert.equal(riskStore.claim(tsym), true);

  const blocked = await dispatch(router, "POST", `/lots/${encodeURIComponent(lot.lotId)}/exit`, { ltp: 100 });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.message, /confirmed SL-LMT/);
  assert.equal(orders, 0);
});

test("legacy virtual lot triggers cannot exit without a confirmed broker SL-LMT", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "steadfast-lot-priority-"));
  const original = { trading: process.env.TRADING_ENABLED, client: process.env.FLATTRADE_CLIENT_ID, post: axios.post };
  process.env.TRADING_ENABLED = "true";
  delete process.env.FLATTRADE_CLIENT_ID;
  const lotLedger = createLotLedger(directory);
  const riskStore = createRiskStore(directory);
  t.after(() => {
    axios.post = original.post;
    if (original.trading === undefined) delete process.env.TRADING_ENABLED;
    else process.env.TRADING_ENABLED = original.trading;
    if (original.client !== undefined) process.env.FLATTRADE_CLIENT_ID = original.client;
    lotLedger.close();
    riskStore.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  let orders = 0;
  axios.post = async (url) => {
    if (url.endsWith("/PositionBook")) return { data: [{ ...position, token: "123" }] };
    if (url.endsWith("/TradeBook")) return { data: trades };
    if (url.endsWith("/PlaceOrder")) { orders++; return { data: { stat: "Ok", norenordno: "EXIT" } }; }
    throw new Error(`Unexpected request ${url}`);
  };
  const token = "a".repeat(32);
  const auth = { "x-steadfast-internal-token": token };
  const router = createFlattradeRouter(
    { flattrade: { usersession: "fake-session", userid: "fake-user" }, shoonya: { usersession: "", userid: "" } },
    token, async () => {}, undefined, null, "production", true, riskStore, null, lotLedger);
  await dispatch(router, "POST", "/lots/sync");
  const [lot] = lotLedger.listBySymbol("fake-user", tsym);
  for (const lot of lotLedger.listBySymbol("fake-user", tsym)) {
    lotLedger.updateProtection("fake-user", lot.lotId, {
      stopLoss: 90, target: 120, protectionEnabled: true, monitor: "server",
    });
  }
  const revision = lotRevision({
    ...lot, stopLoss: 90, target: 120, protectionEnabled: true, monitor: "server",
  });
  const blocked = await dispatch(router, "POST", "/risk/internal/lots/trigger", {
    lotId: lot.lotId, reason: "Stop-loss", ltp: 89, rev: revision, quoteAt: Date.now(),
  }, auth);
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.message, /explicitly configured virtual SL/);
  assert.equal(orders, 0);
});
