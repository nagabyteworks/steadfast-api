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
import { effectiveLotLevels, planLotSync } from "../src/domain/lotSync.js";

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

test("lot protection exits only the triggered lot and manual exits honour the available lot count", async (t) => {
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
    { stopLoss: 90, monitor: "ui" })).status, 200);

  const untouched = await dispatch(router, "POST", `/lots/${encodeURIComponent(lotOne.lotId)}/trigger`,
    { reason: "Stop-loss", ltp: 95 });
  assert.equal(untouched.status, 409);
  assert.equal(placed.length, 0);

  const triggered = await dispatch(router, "POST", `/lots/${encodeURIComponent(lotOne.lotId)}/trigger`,
    { reason: "Stop-loss", ltp: 89 });
  assert.equal(triggered.status, 202);
  assert.equal(placed.length, 1);
  assert.equal(placed[0].qty, "75");
  assert.equal(placed[0].trantype, "S");
  assert.equal(lotLedger.get("fake-user", lotOne.lotId).status, "EXIT_PENDING");
  assert.equal(lotLedger.get("fake-user", lotTwo.lotId).status, "OPEN");

  const tooMany = await dispatch(router, "POST", "/lots/exit", { symbol: tsym, lots: 2, ltp: 100 });
  assert.equal(tooMany.status, 409);
  assert.match(tooMany.body.message, /Only 1 lot/);
  assert.equal((await dispatch(router, "POST", "/lots/exit", { symbol: tsym, lots: 0 })).status, 400);

  const exited = await dispatch(router, "POST", "/lots/exit", { symbol: tsym, lots: 1, ltp: 100 });
  assert.equal(exited.status, 202);
  assert.equal(placed.length, 2);
  assert.equal(lotLedger.get("fake-user", lotTwo.lotId).status, "EXIT_PENDING");
});

test("server-monitored lots are listed for the WebSocket service and trigger only on a fresh, current price", async (t) => {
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
  await dispatch(router, "PATCH", `/lots/${encodeURIComponent(first.lotId)}/protection`, { stopLoss: 90 });
  await dispatch(router, "PATCH", `/lots/${encodeURIComponent(second.lotId)}/protection`, { target: 120, monitor: "ui" });
  assert.equal(notifications, before + 2);
  assert.equal((await dispatch(router, "PATCH", `/lots/${encodeURIComponent(first.lotId)}/protection`,
    { monitor: "both" })).status, 400);

  const listed = (await dispatch(router, "GET", "/risk/internal/lots", {}, auth)).body.lots;
  assert.equal(listed.length, 1);
  assert.deepEqual(
    { tsym: listed[0].tsym, instrument: listed[0].instrument, slPrice: listed[0].slPrice, side: listed[0].side },
    { tsym: first.lotId, instrument: "NFO|123", slPrice: 90, side: "long" });

  const trigger = (body) => dispatch(router, "POST", "/risk/internal/lots/trigger",
    { lotId: first.lotId, reason: "Stop-loss", ltp: 89, rev: listed[0].rev, quoteAt: Date.now(), ...body }, auth);
  assert.equal((await trigger({ quoteAt: Date.now() - 60_000 })).status, 409);
  assert.equal((await trigger({ rev: "edited" })).body.handled, false);
  assert.equal((await trigger({ ltp: 95 })).status, 409);
  assert.equal(placed.length, 0);

  // The UI-monitored lot is never exited by the server monitor.
  const uiLot = await dispatch(router, "POST", "/risk/internal/lots/trigger",
    { lotId: second.lotId, reason: "Target", ltp: 121, rev: "x", quoteAt: Date.now() }, auth);
  assert.equal(uiLot.body.handled, false);

  const fired = await trigger({});
  assert.equal(fired.status, 200);
  assert.equal(fired.body.handled, true);
  assert.equal(placed.length, 1);
  assert.equal(placed[0].qty, "75");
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
    tsym, instrument: "NFO|123", side: "long", entry: 100, mode: "static", slPrice: 90, slPoints: 10,
    targetPrice: null, trailPoints: null, monitor: "server",
  }, null);
  assert.equal(riskStore.claim(tsym), true);

  const blocked = await dispatch(router, "POST", `/lots/${encodeURIComponent(lot.lotId)}/exit`, { ltp: 100 });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.message, /position-level exit/);
  assert.equal(orders, 0);
});

test("an armed position-level stop-loss or target overrides the lots' own, one kind at a time", async (t) => {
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
  const [lot] = (await dispatch(router, "POST", "/lots/sync")).body.lots;
  const lotUrl = `/lots/${encodeURIComponent(lot.lotId)}`;
  await dispatch(router, "PATCH", `${lotUrl}/protection`, { stopLoss: 95, target: 120, monitor: "server" });
  const listed = async () => (await dispatch(router, "GET", "/risk/internal/lots", {}, auth)).body.lots;
  const parent = (levels) => riskStore.save({
    tsym, instrument: "NFO|123", side: "long", entry: 100, mode: "static", slPrice: null, slPoints: null,
    targetPrice: null, trailPoints: null, monitor: "server", ...levels,
  });

  assert.deepEqual([(await listed())[0].slPrice, (await listed())[0].targetPrice], [95, 120]);

  parent({ slPrice: 90, slPoints: 10 });
  const [overridden] = await listed();
  assert.deepEqual([overridden.slPrice, overridden.targetPrice], [null, 120]);
  const staleRevision = await dispatch(router, "POST", "/risk/internal/lots/trigger",
    { lotId: lot.lotId, reason: "Stop-loss", ltp: 94, rev: "95|120|long|75", quoteAt: Date.now() }, auth);
  assert.equal(staleRevision.body.handled, false);
  await dispatch(router, "PATCH", `${lotUrl}/protection`, { monitor: "ui" });
  const ownStop = await dispatch(router, "POST", `${lotUrl}/trigger`, { reason: "Stop-loss", ltp: 94 });
  assert.equal(ownStop.status, 409);
  assert.match(ownStop.body.message, /position-level stop-loss overrides/);
  assert.equal(orders, 0);

  parent({ slPrice: null, targetPrice: 130 });
  await dispatch(router, "PATCH", `${lotUrl}/protection`, { monitor: "server" });
  const [targetOverridden] = await listed();
  await dispatch(router, "PATCH", `${lotUrl}/protection`, { monitor: "ui" });
  assert.deepEqual([targetOverridden.slPrice, targetOverridden.targetPrice], [95, null]);
  assert.match((await dispatch(router, "POST", `${lotUrl}/trigger`, { reason: "Target", ltp: 121 })).body.message,
    /position-level target overrides/);
});
