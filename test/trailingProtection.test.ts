import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Request, Response, RequestHandler } from "express";
import axios from "./helpers/axios.js";
import { createRiskStore } from "../src/stores/riskStore.js";
import { createLotLedger } from "../src/stores/lotLedger.js";
import { createFlattradeRouter } from "../src/routes/flattrade.js";
import { createTrailingProtection } from "../src/services/trailingProtection.js";
import { createReconciliationService } from "../src/services/reconciliationService.js";

const symbol = "NIFTYTESTCE";
const session = { userid: "test", usersession: "fake" };
const settings = { stopPoints: 10, targetPoints: 20, trailPoints: 10, monitor: "ui" };
const bookPosition = { tsym: symbol, exch: "NFO", prd: "M", token: "123", ti: "0.05", netqty: "150",
  ls: "75", daybuyqty: "150", daysellqty: "0", cfbuyqty: "0", cfsellqty: "0", lp: "100" };
function dispatch(router: RequestHandler, method, url, body = {}, headers = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, set() { return this; },
      json(value) { setImmediate(() => resolve({ status: this.statusCode, body: value })); } };
    router({ method, url, body, query: {}, headers } as unknown as Request, res as unknown as Response,
      err => reject(err || Error(`Unhandled ${method} ${url}`)));
  });
}
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steadfast-managed-stop-"));
  const store = createRiskStore(dir);
  const lots = createLotLedger(dir);
  const account = session.userid;
  const tradingDay = () => "2026-12-01";
  const protection = createTrailingProtection({ store, lots, account, getSession: () => session, tradingDay });
  const orders = [];
  const trades = [];
  const positions = [];
  const writes = [];
  const previous = axios.post;
  const post = async (url, payload) => {
    const action = url.split("/").pop();
    const data = JSON.parse(new URLSearchParams(payload).get("jData"));
    if (action === "OrderBook") return { status: 200, data: orders.map(o => ({ ...o })) };
    if (action === "TradeBook") return { status: 200, data: trades };
    if (action === "PositionBook") return { status: 200, data: positions };
    if (action === "GetSecurityInfo") return { status: 200, data: { stat: "Ok", token: "123", ls: "75", ti: "0.05" } };
    writes.push({ action, ...data });
    if (action === "PlaceOrder") {
      const id = String(orders.length + 1);
      orders.push({ ...data, status: data.prctyp === "SL-LMT" ? "TRIGGER_PENDING" : "OPEN",
        fillshares: "0", norenordno: id });
      return { status: 200, data: { stat: "Ok", norenordno: id } };
    }
    const order = orders.find(o => o.norenordno === data.norenordno);
    if (action === "ModifyOrder" && order) {
      Object.assign(order, data, { status: data.prctyp === "SL-LMT" ? "TRIGGER_PENDING" : "OPEN" });
      return { status: 200, data: { stat: "Ok", result: order.norenordno } };
    }
    if (action === "CancelOrder" && order) {
      order.status = "CANCELED";
      return { status: 200, data: { stat: "Ok", result: order.norenordno } };
    }
    throw Error(`Unexpected outbound request: ${action}`);
  };
  axios.post = post;
  const prevFlag = process.env.TRADING_ENABLED;
  const prevId = process.env.FLATTRADE_CLIENT_ID;
  process.env.TRADING_ENABLED = "true";
  process.env.FLATTRADE_CLIENT_ID = account;
  const scheduler = createReconciliationService({ store, lotLedger: lots, protection, account, tradingDay,
    getSession: () => session, request: post });
  const router = createFlattradeRouter({ flattrade: session }, "internal", undefined, async () => 75, null,
    "production", true, store, null, lots, undefined, protection);
  t.after(async () => {
    await scheduler.stop();
    axios.post = previous;
    if (prevFlag === undefined) delete process.env.TRADING_ENABLED; else process.env.TRADING_ENABLED = prevFlag;
    if (prevId === undefined) delete process.env.FLATTRADE_CLIENT_ID; else process.env.FLATTRADE_CLIENT_ID = prevId;
    store.close(); lots.close(); fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = (method, url, body = {}, headers = {}) => dispatch(router, method, url, body, headers);
  const internal = (method, url, body = {}) => request(method, `/risk/internal/${url}`, body,
    { "x-steadfast-internal-token": "internal" });
  const entry = async (quantity = 150, protectionSettings: {
    stopPoints: number; targetPoints: number | null; trailPoints: number | null; monitor: string; targetTrailing?: boolean;
  } = settings, metadata = true) => {
    const submitted = await request("POST", "/placeOrder", { exch: "NFO", tsym: symbol, prd: "M", trantype: "B",
      prctyp: "LMT", prc: "100", ret: "DAY", qty: String(quantity) }, { "x-steadfast-target-trail": JSON.stringify(protectionSettings) });
    assert.equal(submitted.status, 200);
    assert.equal(writes.length, 1, "do not protect an unfilled entry");
    positions.push({ ...bookPosition, netqty: String(quantity), daybuyqty: String(quantity),
      ...(!metadata && { ls: undefined, ti: undefined }) });
    Object.assign(orders[0], { status: "COMPLETE", fillshares: String(quantity) });
    trades.push({ ...bookPosition, norenordno: "1", flid: "F1", flqty: String(quantity), flprc: "100",
      fltm: "01-12-2026 09:20:00", trantype: "B" });
    await scheduler.runOnce();
    await scheduler.runOnce();
  };
  return { request, internal, entry, cycle: () => scheduler.runOnce(), writes, orders, positions, trades, store, lots, protection };
}

test("entry fill arms a stop per lot without Lot-wise; reaching 120 modifies the existing order", async t => {
  const f = fixture(t);
  await f.entry();
  const stop = f.orders[1];
  assert.deepEqual([stop.trantype, stop.qty, stop.prctyp, stop.trgprc, stop.prc], ["S", "75", "SL-LMT", "90.00", "89.00"]);
  assert.equal(f.orders[2].qty, "75");
  const rule = f.store.get(symbol);
  const virtual = await f.request("POST", "/risk/trigger", { tsym: symbol, rev: rule.rev, reason: "Stop-loss", ltp: 90 });
  assert.equal(virtual.body.handled, false);
  const [watch] = (await f.internal("GET", "rules")).body.rules;
  assert.equal(watch.slPrice, null);
  const tick = { tsym: watch.tsym, rev: watch.rev, instrument: watch.instrument, ltp: 120, reason: "Target", quoteAt: Date.now() };
  assert.equal((await f.internal("POST", "trigger", tick)).body.handled, true);
  assert.deepEqual([stop.norenordno, stop.trgprc, stop.prc], ["2", "120.00", "119.00"]);
  await f.cycle();
  assert.equal(f.protection.stops.list(symbol)[0].target, 130);
  assert.equal((await f.internal("POST", "trigger", tick)).body.handled, false);
  assert.equal((await f.request("POST", "/lots/exit", { symbol, all: true })).body.submitted, 2);
  assert.equal(stop.prctyp, "LMT");
  assert.deepEqual(f.writes.map(w => w.action), ["PlaceOrder", "PlaceOrder", "PlaceOrder", "ModifyOrder", "ModifyOrder", "ModifyOrder"]);
});

test("five lots create five distinct SL-LMT orders with trailing off and missing PositionBook contract metadata", async t => {
  const f = fixture(t);
  assert.equal(f.store.brokerStopsEnabled(session.userid, symbol), true);
  await f.entry(375, { stopPoints: 10, targetPoints: null, targetTrailing: false, trailPoints: null, monitor: "server" }, false);
  const stops = f.orders.filter(o => o.prctyp === "SL-LMT");
  assert.equal(stops.length, 5);
  assert.equal(new Set(stops.map(o => o.norenordno)).size, 5);
  assert.ok(stops.every(o => o.qty === "75" && o.trgprc === "90.00" && o.prc === "89.00"));
  assert.equal(f.protection.stops.get(symbol, null), null);
  assert.ok(f.protection.stops.list(symbol).every(row => row.lotId && row.state === "armed" && row.step === null));
  assert.equal(f.store.get(symbol).mode, "static");
  assert.deepEqual((await f.internal("GET", "rules")).body.rules, [], "static broker stops have no trailing milestones");

  const ids = stops.map(o => o.norenordno);
  assert.equal((await f.request("PATCH", `/risk/broker-stop/${symbol}`, { trigger: 95 })).status, 202);
  assert.ok(stops.every(o => o.trgprc === "95.00" && o.prc === "94.00"));
  assert.ok(f.protection.stops.list(symbol).every(row => row.state === "modifying" && row.trigger === 90));
  await f.cycle();
  assert.deepEqual(f.protection.stops.list(symbol).map(row => row.orderId).sort(), ids.sort());
  assert.ok(f.protection.stops.list(symbol).every(row => row.state === "armed" && row.trigger === 95));

  const first = f.protection.stops.list(symbol)[0];
  assert.equal((await f.request("PATCH", `/lots/${first.lotId}/protection`, { stopLoss: 96 })).status, 200);
  assert.equal(f.writes.at(-1).norenordno, first.orderId);
  assert.deepEqual([f.writes.at(-1).trgprc, f.writes.at(-1).prc], ["96.00", "95.00"]);
  await f.cycle();
  assert.equal(f.protection.stops.get(symbol, first.lotId).trigger, 96);
  assert.equal(f.protection.stops.list(symbol).filter(row => row.trigger === 95).length, 4);
});

test("a rejected broker order never becomes confirmed and is not resubmitted by reconciliation", async t => {
  const f = fixture(t);
  const original = axios.post;
  axios.post = async (url, payload, ...rest) => {
    const data = JSON.parse(new URLSearchParams(payload).get("jData"));
    if (url.endsWith("/PlaceOrder") && data.prctyp === "SL-LMT") {
      return { data: { stat: "Not_Ok", emsg: "Order rejected: insufficient margin" } };
    }
    return original(url, payload, ...rest);
  };
  await f.entry(150, { stopPoints: 10, targetPoints: null, targetTrailing: false, trailPoints: null, monitor: "server" });
  assert.equal(f.protection.stops.list(symbol).length, 0);
  assert.equal(f.store.get(symbol).status, "reconciliation_required");
  const snapshot = await f.request("GET", "/risk/rules");
  assert.match(snapshot.body.reconciliation[0].message, /rejected.*insufficient margin/);
  await f.cycle();
  assert.equal(f.orders.length, 1, "never retry an unconfirmed protection batch automatically");
});

test("an order disappearing from the broker book becomes uncertain rather than displaying protection or resubmitting", async t => {
  const f = fixture(t);
  await f.entry();
  const row = f.protection.stops.list(symbol)[0];
  f.orders.splice(f.orders.findIndex(order => order.norenordno === row.orderId), 1);
  const writes = f.writes.length;
  await f.cycle();
  await f.cycle();
  const snapshot = await f.request("GET", "/risk/rules");
  assert.equal(snapshot.body.brokerStops.find(stop => stop.lotId === row.lotId).state, "uncertain");
  assert.equal(f.writes.length, writes);
});

test("startup restores a verified lifecycle before default-On per-lot broker protection is armed", async t => {
  const f = fixture(t);
  f.store.setBrokerStopsEnabled(session.userid, symbol, false);
  f.positions.push({ ...bookPosition });
  f.trades.push({ ...bookPosition, norenordno: "ENTRY", flid: "F1", flqty: "150", flprc: "100",
    fltm: "01-12-2026 09:20:00", trantype: "B" });
  assert.equal((await f.request("POST", `/risk/rules/${symbol}/default`, {
    stopPoints: 10, targetPoints: null, targetTrailing: false, trailingStop: false, trailPoints: null, monitor: "server"
  })).status, 200);
  assert.equal(f.writes.length, 0);
  f.store.setBrokerStopsEnabled(session.userid, symbol, true);
  f.store.suspendOnStartup(session.userid);
  await f.cycle();
  assert.equal(f.writes.length, 0);
  assert.equal(f.store.get(symbol).status, "armed");
  await f.cycle();
  await f.cycle();
  assert.equal(f.writes.filter(w => w.action === "PlaceOrder").length, 2);
  assert.ok(f.protection.stops.list(symbol).every(row => row.lotId && row.state === "armed"));
});

test("manual table trailing arms a real SL-LMT and can be disabled and enabled again", async t => {
  const f = fixture(t);
  f.positions.push({ ...bookPosition });
  f.trades.push({ ...bookPosition, norenordno: "ENTRY", flid: "F1", flqty: "150", flprc: "100",
    fltm: "01-12-2026 09:20:00", trantype: "B" });
  await f.cycle();
  const defaults = { stopPoints: 10, targetPoints: 20, trailingStop: false,
    targetTrailing: true, trailPoints: 5, monitor: "server" };
  const created = await f.request("POST", `/risk/rules/${symbol}/default`, defaults);
  assert.equal(created.status, 200);
  assert.equal(f.writes.at(-1).prctyp, "SL-LMT");
  assert.equal(f.writes.at(-1).trgprc, "90.00");
  await f.cycle();
  assert.equal(f.protection.stops.list(symbol).length, 2);
  assert.ok(f.protection.stops.list(symbol).every(row => row.lotId && row.state === "armed"));
  const before = f.writes.length;
  const disabled = await f.request("PATCH", `/risk/rules/${symbol}`, { mode: "static", trailPoints: null });
  assert.equal(disabled.status, 200);
  assert.equal(f.writes.length, before, "disabling trailing must not cancel broker stops");
  await f.cycle();
  assert.ok(f.protection.stops.list(symbol).every(row => row.step === null && row.state === "armed"));
  assert.equal(f.store.get(symbol).mode, "static");
  const enabled = await f.request("PATCH", `/risk/rules/${symbol}`, { mode: "target_trail", trailPoints: 5 });
  assert.equal(enabled.status, 200);
  assert.equal(f.writes.length, before);
  assert.ok(f.protection.stops.list(symbol).every(row => row.step === 5 && row.state === "armed"));
});

test("separate symbol levels exit protected lots with Lot-wise Off through existing orders, without duplicate sells", async t => {
  const f = fixture(t);
  await f.entry();
  const [a, b] = f.lots.listBySymbol(session.userid, symbol);
  const target = { kind: "target", stopPoints: null, targetPoints: 10, trailingStop: false,
    targetTrailing: false, trailPoints: null, monitor: "server" };
  const edited = await f.request("POST", `/risk/rules/${symbol}/manual`, target);
  assert.equal(edited.status, 200);
  assert.equal(edited.body.targetPrice, 110);
  assert.equal(f.protection.stops.get(symbol, a.lotId).target, 120);
  const watched = (await f.internal("GET", "lots")).body.lots;
  assert.equal(watched.length, 2);
  assert.deepEqual(watched.map(l => l.targetPrice), [110, 110]);
  const before = f.writes.length;
  const fire = lot => f.internal("POST", "lots/trigger", {
    lotId: lot.tsym, rev: lot.rev, reason: "Target", ltp: 110, quoteAt: Date.now()
  });
  assert.equal((await fire(watched[0])).body.handled, true);
  assert.equal((await fire(watched[0])).body.handled, false);
  assert.equal((await fire(watched[1])).body.handled, true);
  assert.deepEqual(f.writes.slice(before).map(w => [w.action, w.prctyp, w.qty]),
    [["ModifyOrder", "LMT", "75"], ["ModifyOrder", "LMT", "75"]]);
  assert.notEqual(f.protection.stops.get(symbol, a.lotId).orderId, f.protection.stops.get(symbol, b.lotId).orderId);
});

test("the first crossing exits only its lot, and a later symbol target exits the remainder", async t => {
  const f = fixture(t);
  f.store.setBrokerStopsEnabled(session.userid, symbol, false);
  f.positions.push({ ...bookPosition });
  f.trades.push({ ...bookPosition, norenordno: "ENTRY", flid: "F1", flqty: "150", flprc: "100",
    fltm: "01-12-2026 09:20:00", trantype: "B" });
  assert.equal((await f.request("PUT", `/risk/lot-wise/${symbol}`, { enabled: true })).status, 200);
  const target = { kind: "target", stopPoints: null, targetPoints: 20, trailingStop: false,
    targetTrailing: false, trailPoints: null, monitor: "server" };
  const saved = await f.request("POST", `/risk/rules/${symbol}/manual`, target);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await f.request("POST", `/risk/rules/${symbol}/manual`,
    { ...target, kind: "stop", stopPoints: 10, targetPoints: null })).status, 200);
  const [a, b] = f.lots.listBySymbol(session.userid, symbol);
  await f.request("PATCH", `/lots/${a.lotId}/protection`, { target: 110, monitor: "server" });
  await f.request("PATCH", `/lots/${b.lotId}/protection`, { target: 105, protectionEnabled: false, monitor: "ui" });
  const watched = (await f.internal("GET", "lots")).body.lots;
  assert.deepEqual(watched.map(l => [l.slPrice, l.targetPrice]), [[90, 110], [90, 120]]);
  const fire = (lot, ltp) => f.internal("POST", "lots/trigger", {
    lotId: lot.tsym, rev: lot.rev, reason: "Target", ltp, quoteAt: Date.now()
  });
  assert.equal((await fire(watched[0], 110)).body.handled, true);
  assert.equal(f.lots.get(session.userid, a.lotId).status, "EXIT_PENDING");
  assert.equal(f.lots.get(session.userid, b.lotId).status, "OPEN");
  assert.equal((await fire(watched[0], 110)).body.handled, false);
  assert.equal((await fire(watched[1], 120)).body.handled, true);
  assert.deepEqual(f.writes.map(w => [w.action, w.qty]), [["PlaceOrder", "75"], ["PlaceOrder", "75"]]);
});

test("lot-wise mode requires a fixed symbol SL rather than silently dropping symbol TSL monitoring", async t => {
  const f = fixture(t);
  f.store.setBrokerStopsEnabled(session.userid, symbol, false);
  f.positions.push({ ...bookPosition });
  f.trades.push({ ...bookPosition, norenordno: "ENTRY", flid: "F1", flqty: "150", flprc: "100",
    fltm: "01-12-2026 09:20:00", trantype: "B" });
  const settings = { kind: "stop", stopPoints: 10, targetPoints: null, trailingStop: true,
    targetTrailing: false, trailPoints: null, monitor: "server" };
  assert.equal((await f.request("POST", `/risk/rules/${symbol}/manual`, settings)).status, 200);
  const blocked = await f.request("PUT", `/risk/lot-wise/${symbol}`, { enabled: true });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.message, /Convert.*fixed SL/);
  assert.equal((await f.request("PATCH", `/risk/rules/${symbol}`, { mode: "static" })).status, 200);
  assert.equal((await f.request("PUT", `/risk/lot-wise/${symbol}`, { enabled: true })).status, 200);
  assert.equal((await f.request("POST", `/risk/rules/${symbol}/manual`, settings)).status, 400);
  assert.equal((await f.request("PATCH", `/risk/rules/${symbol}`, { mode: "trailing_sl" })).status, 400);
});

test("each enabled lot owns its stop; external cancellation restores only that lot's virtual exit", async t => {
  const f = fixture(t);
  f.store.setLotWise(session.userid, symbol, true);
  await f.entry();
  const [a, b] = f.lots.listBySymbol(session.userid, symbol);
  const first = f.protection.stops.get(symbol, a.lotId);
  const second = f.protection.stops.get(symbol, b.lotId);
  assert.notEqual(first.orderId, second.orderId);
  assert.deepEqual([first.quantity, second.quantity], [75, 75]);
  const trigger = lot => f.request("POST", `/lots/${lot.lotId}/trigger`, { reason: "Stop-loss", ltp: 89 });
  assert.equal((await trigger(a)).status, 409);
  f.orders.find(o => o.norenordno === first.orderId).status = "CANCELLED";
  await f.cycle();
  assert.equal(f.protection.stops.get(symbol, a.lotId), null);
  assert.equal(f.protection.stops.get(symbol, b.lotId).orderId, second.orderId);
  assert.equal(f.lots.get(session.userid, a.lotId).stopLoss, 90);
  assert.equal((await f.request("POST", `/lots/${b.lotId}/exit`)).status, 202);
  assert.deepEqual([f.writes.at(-1).action, f.writes.at(-1).norenordno, f.writes.at(-1).qty], ["ModifyOrder", second.orderId, "75"]);
  assert.equal((await trigger(b)).status, 409);
  assert.equal((await trigger(a)).status, 202);
  assert.equal(f.writes.at(-1).qty, "75");
});

test("exiting one protected lot converts only its own stop and credits that lot", async t => {
  const f = fixture(t);
  await f.entry();
  const [first, selected] = f.lots.listBySymbol(session.userid, symbol);
  const stop = f.orders.find(o => o.norenordno === f.protection.stops.get(symbol, first.lotId).orderId);
  const child = f.orders.find(o => o.norenordno === f.protection.stops.get(symbol, selected.lotId).orderId);
  assert.equal((await f.request("POST", `/lots/${selected.lotId}/exit`)).status, 202);
  assert.equal(stop.qty, "75");
  assert.equal(f.orders.length, 3, "reuse the existing per-lot order; never submit a second sell");
  assert.deepEqual([child.prctyp, child.qty, child.trantype], ["LMT", "75", "S"]);
  Object.assign(child, { status: "COMPLETE", fillshares: "75" });
  Object.assign(f.positions[0], { netqty: "75", daysellqty: "75" });
  f.trades.push({ ...bookPosition, norenordno: child.norenordno, flid: "F2", flqty: "75", flprc: "105",
    fltm: "01-12-2026 09:25:00", trantype: "S" });
  await f.cycle();
  await f.cycle();
  assert.equal(f.lots.get(session.userid, selected.lotId).remainingQuantity, 0);
  assert.equal(f.lots.get(session.userid, first.lotId).remainingQuantity, 75);
  const remainder = f.protection.stops.get(symbol, first.lotId);
  assert.deepEqual([remainder.orderId, remainder.state, remainder.quantity], [stop.norenordno, "armed", 75]);
  assert.equal(f.orders.length, 3);
});

test("Close All converts remaining lot stops without resubmitting a lot already exiting", async t => {
  const f = fixture(t);
  f.store.setLotWise(session.userid, symbol, true);
  await f.entry();
  const [first] = f.lots.listBySymbol(session.userid, symbol);
  assert.equal((await f.request("POST", `/lots/${first.lotId}/exit`)).status, 202);
  const response = await f.request("POST", "/lots/exit", { symbol, all: true });
  assert.equal(response.status, 202);
  assert.equal(response.body.submitted, 1);
  assert.deepEqual(f.writes.filter(w => w.action === "ModifyOrder").map(w => w.norenordno), ["2", "3"]);
  assert.equal(f.orders.length, 3);
});

test("SL-LMT disable waits for every cancellation and does not change the separate target trailing rule", async t => {
  const f = fixture(t);
  await f.entry();
  const res = await f.request("PUT", `/risk/broker-stop/${symbol}`, { enabled: false });
  assert.equal(res.status, 202);
  assert.ok(f.protection.stops.list(symbol).every(row => row.state === "cancelling"));
  assert.deepEqual((await f.internal("GET", "rules")).body.rules, []);
  await f.cycle();
  assert.equal(f.protection.stops.list(symbol).length, 0);
  assert.equal(f.store.get(symbol).mode, "target_trail");
  f.store.save({ ...f.store.get(symbol), monitor: "server" });
  const [restored] = (await f.internal("GET", "rules")).body.rules;
  assert.deepEqual([restored.tsym, restored.mode, restored.slPrice, restored.targetPrice], [symbol, "target_trail", 90, 120]);
  assert.deepEqual((await f.request("GET", "/risk/rules")).body.brokerStopsDisabledSymbols, [symbol]);
  assert.equal((await f.request("PUT", `/risk/broker-stop/${symbol}`, { enabled: true, stopPoints: 10 })).status, 202);
  assert.ok(f.protection.stops.list(symbol).every(row => row.state === "placing"));
  await f.cycle();
  assert.equal(f.protection.stops.list(symbol).length, 2);
  assert.ok(f.protection.stops.list(symbol).every(row => row.state === "armed"));
  assert.equal(f.store.get(symbol).mode, "target_trail");
});

test("confirmed per-lot stop fills close the lots; Close All cannot sell them again", async t => {
  const f = fixture(t);
  await f.entry();
  for (const order of f.orders.slice(1)) Object.assign(order, { status: "COMPLETE", fillshares: "75" });
  Object.assign(f.positions[0], { netqty: "0", daysellqty: "150" });
  for (const order of f.orders.slice(1)) f.trades.push({ ...bookPosition, norenordno: order.norenordno,
    flid: `F${order.norenordno}`, flqty: "75", flprc: "89.50", fltm: "01-12-2026 09:25:00", trantype: "S" });
  await f.cycle();
  assert.equal(f.protection.stops.get(symbol, null), null);
  assert.equal(f.store.get(symbol).status, "closed");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(l => [l.remainingQuantity, l.exitAveragePrice]),
    [[0, 89.5], [0, 89.5]]);
  assert.equal((await f.request("POST", "/lots/exit", { symbol, all: true })).status, 409);
  assert.equal(f.orders.length, 3);
});

test("a separately confirmed flat position cancels its orphaned stop instead of placing another sell", async t => {
  const f = fixture(t);
  await f.entry();
  Object.assign(f.positions[0], { netqty: "0", daysellqty: "150" });
  f.orders.push({ ...f.orders[0], trantype: "S", norenordno: "external", fillshares: "150" });
  f.trades.push({ ...bookPosition, norenordno: "external", flid: "F2", flqty: "150", flprc: "106",
    fltm: "01-12-2026 09:25:00", trantype: "S" });
  await f.cycle();
  assert.equal(f.writes.at(-1).action, "CancelOrder");
  assert.deepEqual(f.writes.filter(w => w.action === "CancelOrder").map(w => w.norenordno), ["2", "3"]);
  await f.cycle();
  assert.equal(f.protection.stops.get(symbol, null), null);
});
