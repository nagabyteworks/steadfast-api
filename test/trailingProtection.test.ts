import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Request, Response, RequestHandler } from "express";
import axios from "./helpers/axios.js";
import { createRiskStore, validateRule } from "../src/stores/riskStore.js";
import { reconstructOpeningFill } from "../src/domain/positionLifecycle.js";
import { createLotLedger } from "../src/stores/lotLedger.js";
import { createFlattradeRouter } from "../src/routes/flattrade.js";
import { createTrailingProtection } from "../src/services/trailingProtection.js";
import { createReconciliationService } from "../src/services/reconciliationService.js";

const symbol = "NIFTYTESTCE";
const session = { userid: "test", usersession: "fake" };
const settings = { stopPoints: 10, targetPoints: 20, trailPoints: 10, monitor: "server",
  trailingStop: false, targetTrailing: true };
const bookPosition = { tsym: symbol, exch: "NFO", prd: "M", token: "123", ti: "0.05", netqty: "150",
  ls: "75", daybuyqty: "150", daysellqty: "0", cfbuyqty: "0", cfsellqty: "0", lp: "100", ret: "DAY" };
function depthQuote() {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit",
    year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value;
  return { stat: "Ok", exch: "NFO", tsym: symbol, token: "123", ti: "0.05",
    bp1: "99.95", bq1: "100", sp1: "100.05", sq1: "100", lc: "50", uc: "150",
    request_time: `${part("hour")}:${part("minute")}:${part("second")} ${part("day")}-${part("month")}-${part("year")}` };
}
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
  const quote = { data: { stat: "Not_Ok" } as Record<string, string> };
  const previous = axios.post;
  const post = async (url, payload) => {
    const action = url.split("/").pop();
    const data = JSON.parse(new URLSearchParams(payload).get("jData"));
    if (action === "OrderBook") return { status: 200, data: orders.map(o => ({ ...o })) };
    if (action === "TradeBook") return { status: 200, data: trades };
    if (action === "PositionBook") return { status: 200, data: positions };
    if (action === "GetSecurityInfo") return { status: 200, data: { stat: "Ok", token: "123", ls: "75", ti: "0.05" } };
    if (action === "GetQuotes") return { status: 200, data: quote.data };
    writes.push({ action, ...data });
    if (action === "PlaceOrder") {
      const id = String(orders.length + 1);
      orders.push({ token: "123", ...data, status: data.prctyp === "SL-LMT" ? "TRIGGER_PENDING" : "OPEN",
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
  const fillEntry = async (quantity = 150, protectionSettings: {
    stopPoints: number; targetPoints: number | null; trailPoints: number | null; monitor: string; targetTrailing?: boolean;
  } = settings, metadata = true, side: "long" | "short" = "long") => {
    const submitted = await request("POST", "/placeOrder", { exch: "NFO", tsym: symbol, prd: "M", trantype: side === "long" ? "B" : "S",
      prctyp: "LMT", prc: "100", ret: "DAY", qty: String(quantity) }, { "x-steadfast-target-trail": JSON.stringify(protectionSettings) });
    assert.equal(submitted.status, 200);
    assert.equal(writes.length, 1, "do not protect an unfilled entry");
    positions.push({ ...bookPosition, netqty: String(side === "long" ? quantity : -quantity),
      daybuyqty: side === "long" ? String(quantity) : "0", daysellqty: side === "short" ? String(quantity) : "0",
      ...(!metadata && { ls: undefined, ti: undefined }) });
    Object.assign(orders[0], { status: "COMPLETE", fillshares: String(quantity) });
    trades.push({ ...bookPosition, norenordno: "1", flid: "F1", flqty: String(quantity), flprc: "100",
      fltm: "01-12-2026 09:20:00", trantype: side === "long" ? "B" : "S" });
    await scheduler.runOnce();
    await scheduler.runOnce();
  };
  // Existing-stop regressions explicitly enable broker protection after filling.
  const entry = async (...args: Parameters<typeof fillEntry>) => {
    await fillEntry(...args);
    for (const lot of lots.listBySymbol(account, symbol)) {
      lots.updateProtection(account, lot.lotId, { protectionEnabled: true });
    }
    const opening = reconstructOpeningFill(positions[0], trades, tradingDay());
    if (opening.status === "flat") throw Error("Expected an open entry");
    const sign = opening.side === "long" ? 1 : -1;
    const config = args[1] ?? settings;
    const rule = store.saveDefault(account, "M", opening, validateRule(symbol, {
      instrument: "NFO|123", side: opening.side, entry: 100, mode: "target_trail",
      slPrice: 100 - sign * config.stopPoints, slPoints: config.stopPoints,
      targetPrice: 100 + sign * config.targetPoints, trailPoints: config.trailPoints, monitor: "server",
    }), null);
    let rejection: Error | null = null;
    try {
      await protection.exclusive(symbol, async () => {
        await protection.configureRule(rule, await protection.load(symbol));
      });
    } catch (error) {
      if (error.code !== "BROKER_REJECTED") throw error;
      rejection = error;
    }
    await scheduler.runOnce();
    await scheduler.runOnce();
    if (rejection) store.markReconciliationRequired(account, symbol, store.get(symbol).rev, rejection.message);
  };
  return { dir, request, internal, entry, fillEntry, cycle: () => scheduler.runOnce(), status: () => scheduler.getStatus(),
    writes, orders, positions, trades, store, lots, protection, quote };
}

function addUnprotectedLots(f, side: "long" | "short" = "long") {
  f.positions.push({ ...bookPosition, ...(side === "short" && { netqty: "-150", daybuyqty: "0", daysellqty: "150" }) });
  f.orders.push({ ...bookPosition, norenordno: "1", trantype: side === "long" ? "B" : "S", prctyp: "LMT",
    qty: "150", status: "COMPLETE", fillshares: "150" });
  f.trades.push({ ...bookPosition, norenordno: "1", flid: "F1", flqty: "150", flprc: "100",
    fltm: "01-12-2026 09:20:00", trantype: side === "long" ? "B" : "S" });
  for (let i = 1; i <= 2; i++) f.lots.save(session.userid, {
    lotId: `${symbol}:1:L${i}`, positionId: `NFO:M:${symbol}`, symbol, exchange: "NFO",
    productType: "M", side, quantity: 75, remainingQuantity: 75, entryOrderId: "1",
    entryAveragePrice: 100, status: "OPEN", instrument: "NFO|123", protectionEnabled: false,
  });
  return f.lots.listBySymbol(session.userid, symbol);
}

test("filled managed entries initialize virtual levels without placing a broker stop", async t => {
  const f = fixture(t);
  await f.fillEntry();
  const members = f.lots.listBySymbol(session.userid, symbol);
  assert.deepEqual(members.map(lot => [lot.virtualStopLoss, lot.virtualTarget, lot.virtualTargetTrailStep]),
    [[90, 120, 10], [90, 120, 10]]);
  assert.equal((await f.internal("GET", "lots")).body.lots.filter(rule => rule.tsym.startsWith("@target:")).length, 1);
  assert.equal((await f.internal("GET", "lots")).body.lots.filter(rule => rule.tsym.startsWith("@virtual:")).length, 2);
  assert.equal(f.writes.length, 1);
  assert.equal(f.protection.stops.list(symbol).length, 0);
  await f.cycle();
  assert.equal(f.writes.length, 1, "periodic reconciliation must not arm a new stop");
});

test("group plus places the saved SL, blocks duplicates and update modifies the original order", async t => {
  const f = fixture(t);
  await f.fillEntry();
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  const endpoint = `/lots/${lot.lotId}/broker-stop`;
  assert.equal((await f.request("POST", endpoint, { trigger: 91 })).status, 409);
  assert.equal((await f.request("POST", endpoint, { trigger: 90 })).status, 200);
  assert.deepEqual([f.writes.at(-1).prctyp, f.writes.at(-1).qty, f.writes.at(-1).trgprc, f.writes.at(-1).prc],
    ["SL-LMT", "150", "90.00", "89.00"]);
  assert.equal((await f.request("POST", endpoint, { trigger: 90 })).status, 409);
  await f.cycle();
  const id = f.protection.stops.list(symbol)[0].orderId;
  f.lots.setVirtualLevelGroup(session.userid, lot.lotId, "stop", 96);
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/protection`, { stopLoss: 96 })).status, 200);
  assert.deepEqual([f.writes.at(-1).action, f.writes.at(-1).norenordno, f.writes.at(-1).trgprc, f.writes.at(-1).prc],
    ["ModifyOrder", id, "96.00", "95.00"]);
  await f.cycle();
  const { lifecycle } = f.protection.stops.list(symbol)[0];
  assert.equal((await f.request("DELETE", endpoint)).status, 200);
  assert.equal(f.store.lotOptedOut(session.userid, lot.lotId, lifecycle), true);
  assert.equal(f.writes.at(-1).action, "CancelOrder");
  assert.equal(f.writes.at(-1).norenordno, id);
  assert.equal((await f.request("POST", endpoint, { trigger: 96 })).status, 409);
  await f.cycle();
  await f.cycle();
  assert.equal(f.protection.stops.list(symbol).length, 0);
  assert.equal(f.writes.filter(write => write.action === "PlaceOrder").length, 2);
  assert.equal((await f.request("POST", endpoint, { trigger: 96 })).status, 200);
});

test("short group plus uses the buy-stop limit one rupee above SL", async t => {
  const f = fixture(t);
  await f.fillEntry(150, settings, true, "short");
  assert.equal(f.writes.length, 1);
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  assert.equal((await f.request("POST", `/lots/${lot.lotId}/broker-stop`, { trigger: 110 })).status, 200);
  assert.deepEqual([f.writes.at(-1).trantype, f.writes.at(-1).trgprc, f.writes.at(-1).prc], ["B", "110.00", "111.00"]);
});

test("a filled entry keeps its defaults until the position book catches up", async t => {
  const f = fixture(t);
  const submitted = await f.request("POST", "/placeOrder", {
    exch: "NFO", tsym: symbol, prd: "M", trantype: "B", prctyp: "LMT",
    prc: "100", ret: "DAY", qty: "75",
  }, { "x-steadfast-target-trail": JSON.stringify(settings) });
  assert.equal(submitted.status, 200);
  Object.assign(f.orders[0], { status: "COMPLETE", fillshares: "75" });
  f.trades.push({ ...bookPosition, norenordno: "1", flid: "F1", flqty: "75", flprc: "100",
    fltm: "01-12-2026 09:20:00", trantype: "B" });
  await f.cycle();
  assert.equal(f.store.trailingEntries(session.userid).length, 1);
  assert.equal(f.lots.listBySymbol(session.userid, symbol).length, 0);
  assert.equal(f.status().currentStatus, "unresolved");
  assert.equal(f.status().positions[symbol], "RECOVERING");

  f.positions.push({ ...bookPosition, netqty: "75", daybuyqty: "75" });
  await f.cycle();
  const [lot] = (await f.request("GET", "/lots")).body.lots;
  assert.deepEqual([lot.virtualStopLoss, lot.virtualTarget, lot.virtualTargetTrailStep], [90, 120, 10]);
});

test("each additional managed entry gets its own fill-based virtual defaults", async t => {
  const f = fixture(t);
  await f.entry(75);
  const secondSettings = { ...settings, stopPoints: 12, targetPoints: 30, trailPoints: 5 };
  const submitted = await f.request("POST", "/placeOrder", {
    exch: "NFO", tsym: symbol, prd: "M", trantype: "B", prctyp: "LMT",
    prc: "125", ret: "DAY", qty: "75",
  }, { "x-steadfast-target-trail": JSON.stringify(secondSettings) });
  assert.equal(submitted.status, 200);
  const second = f.orders.find(order => order.norenordno === submitted.body.norenordno);
  Object.assign(second, { status: "COMPLETE", fillshares: "75" });
  Object.assign(f.positions[0], { netqty: "150", daybuyqty: "150" });
  f.trades.push({ ...bookPosition, norenordno: second.norenordno, flid: "F2", flqty: "75", flprc: "125",
    fltm: "01-12-2026 09:21:00", trantype: "B" });
  await f.cycle();
  await f.cycle();
  const groups = (await f.request("GET", "/lots")).body.lots;
  assert.deepEqual(groups.map(lot => [lot.entryOrderId, lot.virtualStopLoss, lot.virtualTarget, lot.virtualTargetTrailStep]),
    [["1", 90, 120, 10], [second.norenordno, 113, 155, 5]]);
  const firstStop = f.orders.find(order => order.prctyp === "SL-LMT" && order.trgprc === "90.00");
  assert.equal(f.orders.some(order => order.prctyp === "SL-LMT" && order.trgprc === "113.00"), false);
  assert.equal((await f.request("POST", `/lots/${groups[1].lotId}/broker-stop`, { trigger: 113 })).status, 200);
  await f.cycle();
  const secondStop = f.orders.find(order => order.prctyp === "SL-LMT" && order.trgprc === "113.00");
  assert.equal((await f.request("PATCH", `/lots/${groups[1].lotId}/virtual-stop`, { value: 115 })).status, 200);
  assert.equal(f.writes.at(-1).norenordno, secondStop.norenordno);
  assert.equal(firstStop.trgprc, "90.00", "another entry group must not be modified");
  await f.cycle();
  await f.internal("GET", "lots");
  assert.equal(f.lots.get(session.userid, groups[0].lotId).virtualStopLoss, 90);
  assert.equal(f.lots.get(session.userid, groups[1].lotId).virtualStopLoss, 115);
});

test("low-premium entries keep virtual defaults and reject a nonpositive one-rupee stop limit", async t => {
  const f = fixture(t);
  f.quote.data = { ...depthQuote(), lp: "2.10", bp1: "2.05", lc: "0.10", uc: "20" };
  const response = await f.request("POST", "/placeOrder", {
    exch: "NFO", tsym: symbol, prd: "M", trantype: "B", prctyp: "LMT",
    prc: "2.15", ret: "DAY", qty: "75",
  }, { "x-steadfast-target-trail": JSON.stringify({ ...settings, targetPoints: 10 }) });
  assert.equal(response.status, 200);
  f.positions.push({ ...bookPosition, netqty: "75", daybuyqty: "75", lp: "2.10" });
  Object.assign(f.orders[0], { status: "COMPLETE", fillshares: "75" });
  f.trades.push({ ...bookPosition, norenordno: "1", flid: "F1", flqty: "75", flprc: "2.15",
    fltm: "01-12-2026 09:20:00", trantype: "B" });
  await f.cycle();
  assert.equal(f.writes.length, 1);
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  assert.deepEqual([lot.virtualStopLoss, lot.virtualTarget, lot.virtualTargetTrailStep], [0.05, 12.15, 10]);
  const added = await f.request("POST", `/lots/${lot.lotId}/broker-stop`, { trigger: 0.05 });
  assert.equal(added.status, 400);
  assert.match(added.body.message, /positive.*limit/i);
  await f.cycle();
  assert.equal(f.protection.stops.list(symbol).length, 0);
  const [target] = (await f.internal("GET", "lots")).body.lots.filter(rule => rule.tsym.startsWith("@target:"));
  const trailed = await f.internal("POST", "lots/trigger", {
    lotId: target.tsym, rev: target.rev, reason: "Target", quoteAt: Date.now(), ltp: 12.15,
  });
  assert.equal(trailed.status, 200);
  assert.equal(f.writes.length, 1, "virtual trailing must not place a broker stop");
  await f.cycle();
  await f.internal("GET", "lots");
  assert.equal(f.lots.get(session.userid, lot.lotId).virtualStopLoss, 12.15);
});

test("entry initialization does not submit broker stops regardless of quote availability", async t => {
  for (const [name, overrides] of [
    ["stale", { request_time: "09:00:00 01-01-2020" }],
    ["market at trigger", { bp1: "0.10", lp: "0.10" }],
    ["wrong instrument", { token: "999" }],
  ] as const) {
    await t.test(name, async t => {
      const f = fixture(t);
      f.quote.data = { ...depthQuote(), lp: "2.10", bp1: "2.05", lc: "0.10", uc: "20", ...overrides };
      await f.request("POST", "/placeOrder", {
        exch: "NFO", tsym: symbol, prd: "M", trantype: "B", prctyp: "LMT",
        prc: "2.15", ret: "DAY", qty: "75",
      }, { "x-steadfast-target-trail": JSON.stringify({ ...settings, targetPoints: 10 }) });
      f.positions.push({ ...bookPosition, netqty: "75", daybuyqty: "75", lp: "2.10" });
      Object.assign(f.orders[0], { status: "COMPLETE", fillshares: "75" });
      f.trades.push({ ...bookPosition, norenordno: "1", flid: "F1", flqty: "75", flprc: "2.15",
        fltm: "01-12-2026 09:20:00", trantype: "B" });
      await f.cycle();
      assert.equal(f.writes.length, 1);
      assert.equal(f.status().positions[symbol], "OPEN – LOT-WISE");
      assert.equal(f.lots.listBySymbol(session.userid, symbol)[0].virtualTarget, 12.15);
      if (name === "stale") {
        f.quote.data = { ...depthQuote(), lp: "2.10", bp1: "2.05", lc: "0.10", uc: "20" };
        await f.cycle();
        assert.equal(f.writes.length, 1);
      }
    });
  }
});

test("low-premium fills retain virtual defaults when the broker stop cannot be placed", async t => {
  const f = fixture(t);
  const lowSettings = { ...settings, targetPoints: 10 };
  const response = await f.request("POST", "/placeOrder", {
    exch: "NFO", tsym: symbol, prd: "M", trantype: "B", prctyp: "LMT",
    prc: "2.15", ret: "DAY", qty: "150",
  }, { "x-steadfast-target-trail": JSON.stringify(lowSettings) });
  assert.equal(response.status, 200);
  f.positions.push({ ...bookPosition, netqty: "75", daybuyqty: "75", lp: "2.10" });
  Object.assign(f.orders[0], { status: "OPEN", fillshares: "75" });
  f.trades.push({ ...bookPosition, norenordno: "1", flid: "F1", flqty: "75", flprc: "2.15",
    fltm: "01-12-2026 09:20:00", trantype: "B" });
  await f.cycle();
  const [first] = f.lots.listBySymbol(session.userid, symbol);
  assert.deepEqual([first.virtualStopLoss, first.virtualTarget, first.virtualTargetTrailStep], [0.05, 12.15, 10]);
  const [displayed] = (await f.request("GET", "/lots")).body.lots;
  assert.deepEqual([displayed.virtualStopLoss, displayed.virtualTarget, displayed.virtualTargetTrailStep], [0.05, 12.15, 10]);
  assert.equal(f.writes.length, 1, "an invalid broker stop must not be submitted");
  assert.equal(f.status().positions[symbol], "OPEN – LOT-WISE");
  const internal = (await f.internal("GET", "lots")).body.lots;
  assert.equal(internal.filter(rule => rule.tsym.startsWith("@virtual:")).length, 1);
  assert.equal(internal.filter(rule => rule.tsym.startsWith("@target:")).length, 1);

  assert.equal((await f.request("PATCH", `/lots/${first.lotId}/virtual-target`, { value: 15 })).status, 200);
  Object.assign(f.positions[0], { netqty: "150", daybuyqty: "150" });
  Object.assign(f.orders[0], { status: "COMPLETE", fillshares: "150" });
  f.trades.push({ ...bookPosition, norenordno: "1", flid: "F2", flqty: "75", flprc: "2.20",
    fltm: "01-12-2026 09:21:00", trantype: "B" });
  await f.cycle();
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(lot =>
    [lot.virtualStopLoss, lot.virtualTarget, lot.virtualTargetTrailStep]), [[0.05, 15, 10], [0.05, 15, 10]]);
  assert.equal(f.writes.length, 1);
});

test("partial fills retain virtual defaults when the broker stop limit is invalid", async t => {
  const f = fixture(t);
  const response = await f.request("POST", "/placeOrder", {
    exch: "NFO", tsym: symbol, prd: "M", trantype: "B", prctyp: "LMT",
    prc: "10.50", ret: "DAY", qty: "150",
  }, { "x-steadfast-target-trail": JSON.stringify(settings) });
  assert.equal(response.status, 200);
  f.positions.push({ ...bookPosition, netqty: "75", daybuyqty: "75", lp: "10.50" });
  Object.assign(f.orders[0], { status: "OPEN", fillshares: "75" });
  f.trades.push({ ...bookPosition, norenordno: "1", flid: "F1", flqty: "75", flprc: "10.50",
    fltm: "01-12-2026 09:20:00", trantype: "B" });
  await f.cycle();
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  assert.deepEqual([lot.virtualStopLoss, lot.virtualTarget, lot.virtualTargetTrailStep], [0.5, 30.5, 10]);
  assert.equal(f.writes.length, 1);
  assert.equal(f.status().positions[symbol], "OPEN – LOT-WISE");
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-target`, { value: 35 })).status, 200);
  Object.assign(f.positions[0], { netqty: "150", daybuyqty: "150" });
  Object.assign(f.orders[0], { status: "COMPLETE", fillshares: "150" });
  f.trades.push({ ...bookPosition, norenordno: "1", flid: "F2", flqty: "75", flprc: "10.55",
    fltm: "01-12-2026 09:21:00", trantype: "B" });
  await f.cycle();
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(member =>
    [member.virtualStopLoss, member.virtualTarget, member.virtualTargetTrailStep]), [[0.5, 35, 10], [0.5, 35, 10]]);
  assert.equal(f.writes.length, 1);
});

test("short entries initialize levels in the opposite direction", async t => {
  const f = fixture(t);
  await f.entry(150, settings, true, "short");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(lot =>
    [lot.virtualStopLoss, lot.virtualTarget, lot.virtualTargetTrailStep]), [[110, 80, 10], [110, 80, 10]]);
});

test("later lots inherit edited or deleted group levels without restoring defaults", async t => {
  const f = fixture(t);
  await f.entry();
  const [first, second] = f.lots.listBySymbol(session.userid, symbol);
  await f.request("PATCH", `/lots/${first.lotId}/virtual-stop`, { value: null });
  await f.request("PATCH", `/lots/${first.lotId}/virtual-target`, { value: 130 });
  f.lots.save(session.userid, { ...second, lotId: `${symbol}:1:L3` });
  f.lots.initializeVirtualEntryGroup(session.userid, first.lotId, { stop: 90, target: 120, step: 10 });
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(lot =>
    [lot.virtualStopLoss, lot.virtualTarget, lot.virtualTargetTrailStep]),
  [[null, 130, 10], [null, 130, 10], [null, 130, 10]]);
});

test("partial entry fills keep group edits as additional lots fill", async t => {
  const f = fixture(t);
  const response = await f.request("POST", "/placeOrder", {
    exch: "NFO", tsym: symbol, prd: "M", trantype: "B", prctyp: "LMT",
    prc: "100", ret: "DAY", qty: "150",
  }, { "x-steadfast-target-trail": JSON.stringify(settings) });
  assert.equal(response.status, 200);
  f.positions.push({ ...bookPosition, netqty: "75", daybuyqty: "75" });
  Object.assign(f.orders[0], { status: "OPEN", fillshares: "75" });
  f.trades.push({ ...bookPosition, norenordno: "1", flid: "F1", flqty: "75", flprc: "100",
    fltm: "01-12-2026 09:20:00", trantype: "B" });
  await f.cycle();
  await f.cycle();
  const [first] = f.lots.listBySymbol(session.userid, symbol);
  assert.equal((await f.request("PATCH", `/lots/${first.lotId}/virtual-stop`, { value: 95 })).status, 200);
  Object.assign(f.positions[0], { netqty: "150", daybuyqty: "150" });
  Object.assign(f.orders[0], { status: "COMPLETE", fillshares: "150" });
  f.trades.push({ ...bookPosition, norenordno: "1", flid: "F2", flqty: "75", flprc: "110",
    fltm: "01-12-2026 09:21:00", trantype: "B" });
  await f.cycle();
  await f.cycle();
  await f.internal("GET", "lots");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(lot =>
    [lot.virtualStopLoss, lot.virtualTarget, lot.virtualTargetTrailStep]), [[95, 120, 10], [95, 120, 10]]);
});

test("virtual SL edits synchronize the same broker order after confirmation; deletion leaves it intact", async t => {
  const f = fixture(t);
  await f.entry();
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  const writes = f.writes.length;
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 85 })).status, 200);
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(item => item.virtualStopLoss), [90, 90]);
  assert.equal(f.writes.at(-1).norenordno, f.orders[1].norenordno);
  assert.equal(f.writes.at(-1).trgprc, "85.00");
  assert.equal(f.writes.at(-1).prc, "84.00");
  await f.cycle();
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/protection`, { stopLoss: 95 })).status, 409);
  assert.equal((await f.request("PATCH", `/orders/${f.orders[1].norenordno}`, {
    expected: expectedOrder(f.orders[1]), trigger: 95,
  })).status, 409, "do not overwrite an unfinalized virtual SL synchronization");
  await f.internal("GET", "lots");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(item => item.virtualStopLoss), [85, 85]);
  assert.equal((await f.internal("GET", "lots")).body.lots.filter(rule => rule.tsym.startsWith("@virtual:")).length, 0);
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: null })).status, 200);
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(item => item.virtualStopLoss), [null, null]);
  assert.equal(f.writes.length, writes + 1);
  assert.equal(f.orders[1].prctyp, "SL-LMT");
});

test("virtual level change revision includes suspended stops, targets and removals", async t => {
  const f = fixture(t);
  await f.entry();
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  const revision = async () => (await f.internal("GET", "lots")).body.virtualLevelsRevision;
  const initial = await revision();
  assert.equal(typeof initial, "string");
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 85 });
  const withStop = await revision();
  assert.notEqual(withStop, initial);
  assert.equal((await f.internal("GET", "lots")).body.lots.some(rule => rule.tsym.startsWith("@virtual:")), false);
  await f.cycle();
  await revision();
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-target`, { value: 125 });
  const withTarget = await revision();
  assert.notEqual(withTarget, withStop);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: null });
  assert.notEqual(await revision(), withTarget);
  assert.equal(await revision(), await revision());
});

test("group target trailing catches up without exiting and disabling restores fixed target", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-target`, { value: 120 });
  const [fixedRule] = (await f.internal("GET", "lots")).body.lots;
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: 10, target: 125 })).status, 200);
  assert.equal((await f.internal("POST", "lots/trigger", {
    lotId: fixedRule.tsym, rev: fixedRule.rev, reason: "Target", quoteAt: Date.now(), ltp: 120,
  })).body.handled, false);
  const reopened = createLotLedger(f.dir);
  try {
    assert.deepEqual(reopened.listBySymbol(session.userid, symbol).map(item => item.virtualTargetTrailStep), [10, 10]);
    assert.deepEqual(reopened.listBySymbol(session.userid, symbol).map(item => item.virtualTarget), [120, 120]);
  } finally {
    reopened.close();
  }
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  const tick = { lotId: rule.tsym, rev: rule.rev, reason: "Target", quoteAt: Date.now(), ltp: 145 };
  assert.equal((await f.internal("POST", "lots/trigger", tick)).body.trailing, "advanced");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(item =>
    [item.virtualStopLoss, item.virtualTarget, item.virtualTargetTrailStep]), [[140, 150, 10], [140, 150, 10]]);
  assert.equal(f.writes.length, 0);
  assert.equal((await f.internal("POST", "lots/trigger", tick)).body.handled, false);
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: null })).status, 200);
  const fixed = (await f.internal("GET", "lots")).body.lots.find(item => item.tsym.startsWith("@target:"));
  assert.equal((await f.internal("POST", "lots/trigger", {
    lotId: fixed.tsym, rev: fixed.rev, reason: "Target", quoteAt: Date.now(), ltp: 150,
  })).body.handled, true);
  assert.equal(f.writes.filter(write => write.action === "PlaceOrder").length, 2);
});

for (const step of [10, null]) {
  test(`deleting a group target clears its trailing step (${step}) without changing other legs or SL`, async t => {
    const f = fixture(t);
    const [lot] = addUnprotectedLots(f);
    f.lots.initializeVirtualEntryGroup(session.userid, lot.lotId, { stop: 90, target: 120, step: 10 });
    if (step === null) {
      assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: null })).status, 200);
      assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(item =>
        [item.virtualTarget, item.virtualTargetTrailStep]), [[120, null], [120, null]]);
      assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`,
        { value: 10, target: 120 })).status, 200);
      assert.equal(f.lots.get(session.userid, lot.lotId).virtualTargetTrailStep, 10);
      await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: null });
    }
    const other = f.lots.save(session.userid, {
      ...lot, lotId: "other-leg", entryOrderId: "other-entry",
      virtualStopLoss: 95, virtualTarget: 130, virtualTargetTrailStep: 5,
    });
    const oldRule = (await f.internal("GET", "lots")).body.lots.find(item => item.tsym.startsWith("@target:"));
    const response = await f.request("PATCH", `/lots/${lot.lotId}/virtual-target`, { value: null });
    assert.equal(response.status, 200);
    assert.equal(response.body.lots.length, 2);
    assert.deepEqual(response.body.lots.map(item =>
      [item.virtualStopLoss, item.virtualTarget, item.virtualTargetTrailStep]), [[90, null, null], [90, null, null]]);
    f.lots.initializeVirtualEntryGroup(session.userid, lot.lotId, { stop: 90, target: 120, step: 10 });
    const reopened = createLotLedger(f.dir);
    try {
      assert.deepEqual(reopened.listBySymbol(session.userid, symbol).filter(item => item.entryOrderId === "1")
        .map(item => [item.virtualTarget, item.virtualTargetTrailStep]), [[null, null], [null, null]]);
      assert.deepEqual(reopened.get(session.userid, other.lotId), other);
    } finally {
      reopened.close();
    }
    assert.equal((await f.internal("POST", "lots/trigger", {
      lotId: oldRule.tsym, rev: oldRule.rev, reason: "Target", quoteAt: Date.now(), ltp: 120,
    })).body.handled, false);
    assert.equal(f.writes.length, 0);
  });
}

test("target trailing advances at the exact target and exits only after the new SL is hit", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: 10, target: 120 });
  const target = (await f.internal("GET", "lots")).body.lots.find(rule => rule.tsym.startsWith("@target:"));
  const hit = await f.internal("POST", "lots/trigger", {
    lotId: target.tsym, rev: target.rev, reason: "Target", quoteAt: Date.now(), ltp: 120,
  });
  assert.equal(hit.body.trailing, "advanced");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(member =>
    [member.virtualStopLoss, member.virtualTarget]), [[120, 130], [120, 130]]);
  assert.equal(f.writes.length, 0);

  const stop = (await f.internal("GET", "lots")).body.lots.find(rule => rule.tsym === `@virtual:${lot.lotId}`);
  assert.equal((await f.internal("POST", "lots/trigger", {
    lotId: stop.tsym, rev: stop.rev, reason: "Stop-loss", quoteAt: Date.now(), ltp: 120,
  })).body.handled, true);
  assert.deepEqual(f.writes.map(order => [order.action, order.prctyp, order.trantype, order.qty]),
    [["PlaceOrder", "LMT", "S", "75"]]);
});

test("short group target trailing moves stop and target down without selling", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f, "short");
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: 10, target: 80 });
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  assert.equal((await f.internal("POST", "lots/trigger", {
    lotId: rule.tsym, rev: rule.rev, reason: "Target", quoteAt: Date.now(), ltp: 59,
  })).body.trailing, "advanced");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(item =>
    [item.virtualStopLoss, item.virtualTarget]), [[60, 50], [60, 50]]);
  assert.equal(f.writes.length, 0);
});

test("trailing modifies an owned broker stop and advances levels only after confirmation", async t => {
  const f = fixture(t);
  await f.entry();
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  assert.equal(lot.virtualTargetTrailStep, 10);
  const riskRules = (await f.internal("GET", "rules")).body.rules;
  assert.equal(riskRules.length, 0, "the older broker milestone must not race the group target");
  const [rule] = (await f.internal("GET", "lots")).body.lots.filter(item => item.tsym.startsWith("@target:"));
  const writes = f.writes.length;
  assert.equal((await f.internal("POST", "lots/trigger", {
    lotId: rule.tsym, rev: rule.rev, reason: "Target", quoteAt: Date.now(), ltp: 135,
  })).body.trailing, "awaiting_broker_confirmation");
  assert.equal(f.writes.length, writes + 1);
  assert.equal(f.writes.at(-1).action, "ModifyOrder");
  assert.equal(f.writes.at(-1).trgprc, "130.00");
  assert.equal(f.writes.at(-1).norenordno, f.orders[1].norenordno);
  assert.equal(f.lots.get(session.userid, lot.lotId).virtualTarget, 120);
  assert.equal(f.lots.get(session.userid, lot.lotId).virtualStopLoss, 90);
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: null })).status, 409);
  await f.cycle();
  await f.internal("GET", "lots");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(item =>
    [item.virtualStopLoss, item.virtualTarget, item.virtualTrailPendingStop]), [[130, 140, null], [130, 140, null]]);
});

test("unlinked manual broker stop is left unchanged during virtual target trailing", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  f.orders.push({ ...bookPosition, norenordno: "manual", trantype: "S",
    prctyp: "SL-LMT", qty: "150", status: "TRIGGER_PENDING", fillshares: "0" });
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: 10, target: 120 });
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  assert.equal((await f.internal("POST", "lots/trigger", {
    lotId: rule.tsym, rev: rule.rev, reason: "Target", quoteAt: Date.now(), ltp: 120,
  })).body.trailing, "advanced");
  assert.equal(f.orders[1].status, "TRIGGER_PENDING");
  assert.equal(f.writes.length, 0);
});

test("an explicitly linked manual group stop follows SL edits and target trailing on its original ID", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  f.orders.push({ ...bookPosition, norenordno: "manual", trantype: "S",
    prctyp: "SL-LMT", qty: "150", prc: "89", trgprc: "90", status: "TRIGGER_PENDING", fillshares: "0" });
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 95, orderId: "manual" })).status, 200);
  assert.equal(f.protection.stopForLot(lot).orderId, "manual");
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].action, "ModifyOrder");
  await f.cycle();
  await f.internal("GET", "lots");
  assert.equal(f.lots.get(session.userid, lot.lotId).virtualStopLoss, 95);
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: 10, target: 120 })).status, 200);
  const rule = (await f.internal("GET", "lots")).body.lots.find(item => item.tsym.startsWith("@target:"));
  const result = await f.internal("POST", "lots/trigger", {
    lotId: rule.tsym, rev: rule.rev, reason: "Target", quoteAt: Date.now(), ltp: 130,
  });
  assert.equal(result.body.trailing, "awaiting_broker_confirmation");
  assert.equal(f.writes.at(-1).norenordno, "manual");
  assert.equal(f.writes.at(-1).trgprc, "130.00");
  await f.cycle();
  await f.internal("GET", "lots");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(member =>
    [member.virtualStopLoss, member.virtualTarget]), [[130, 140], [130, 140]]);
  const reverse = await f.request("PATCH", `/lots/${lot.lotId}/protection`, { stopLoss: 125 });
  assert.equal(reverse.status, 200);
  await f.cycle();
  assert.equal(f.lots.get(session.userid, lot.lotId).virtualStopLoss, 130, "direct broker edit must not reverse-sync");
});

test("manual stop association requires the selected ID, instrument and exact group coverage", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  f.orders.push({ ...bookPosition, norenordno: "manual", trantype: "S", prctyp: "SL-LMT",
    qty: "75", prc: "89", trgprc: "90", status: "TRIGGER_PENDING", fillshares: "0" });
  const route = `/lots/${lot.lotId}/broker-stop`;
  assert.equal((await f.request("PATCH", route, { orderId: "manual" })).status, 409);
  assert.equal(f.protection.stops.list().length, 0);
  f.orders[1].qty = "150";
  f.orders[1].token = "999";
  assert.equal((await f.request("PATCH", route, { orderId: "manual" })).status, 409);
  f.orders[1].token = "123";
  f.orders[1].status = "MODIFY_PENDING";
  assert.equal((await f.request("PATCH", route, { orderId: "manual" })).status, 409);
  assert.equal(f.writes.length, 0);
  f.orders[1].status = "TRIGGER_PENDING";
  assert.equal((await f.request("PATCH", route, { orderId: "manual" })).status, 200);
  assert.equal((await f.request("PATCH", route, { orderId: "manual" })).status, 200, "linking is idempotent");
  assert.equal(f.protection.stops.list().length, 1);
  assert.equal(f.writes.length, 0, "linking never creates a second stop");
});

test("associated manual placements are durably linked after a verified broker book", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  f.lots.initializeVirtualEntryGroup(session.userid, lot.lotId, { stop: 90, target: 120, step: 10 });
  const result = await f.request("POST", "/placeOrder", {
    exch: "NFO", tsym: symbol, prd: "M", trantype: "S", prctyp: "SL-LMT", qty: "150",
    lotSize: "75", prc: "89", trgprc: "90", ret: "DAY",
  }, { "x-steadfast-lot-id": lot.lotId });
  assert.equal(result.status, 200);
  assert.equal(f.store.manualStopIntents(session.userid)[0].lot_id, lot.lotId);
  assert.equal(f.protection.stops.list().length, 0, "HTTP acknowledgement alone cannot bind ownership");
  await f.cycle();
  assert.equal(f.protection.stopForLot(lot).orderId, result.body.norenordno);
  assert.equal(f.store.manualStopIntents(session.userid).length, 0);
  assert.equal(f.writes.length, 1);
});

test("SL synchronization remains pending on uncertainty and rejects duplicate edits", async t => {
  const f = fixture(t);
  await f.entry();
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  const original = axios.post;
  let modifications = 0;
  axios.post = async (url, payload, ...rest) => {
    if (url.endsWith("/ModifyOrder")) { modifications++; throw new Error("timeout"); }
    return original(url, payload, ...rest);
  };
  const route = `/lots/${lot.lotId}/virtual-stop`;
  assert.equal((await f.request("PATCH", route, { value: 85 })).status, 502);
  assert.equal((await f.request("PATCH", route, { value: 95 })).status, 409);
  const rule = (await f.internal("GET", "lots")).body.lots.find(item => item.tsym.startsWith("@target:"));
  assert.equal((await f.internal("POST", "lots/trigger", {
    lotId: rule.tsym, rev: rule.rev, reason: "Target", quoteAt: Date.now(), ltp: 120,
  })).status, 409);
  await f.internal("GET", "lots");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(member =>
    [member.virtualStopLoss, member.virtualTrailPendingStop]), [[90, 85], [90, 85]]);
  assert.equal(modifications, 1);
  Object.assign(f.orders[1], { trgprc: "85", prc: "84" });
  await f.cycle();
  await f.internal("GET", "lots");
  assert.equal(f.lots.get(session.userid, lot.lotId).virtualStopLoss, 85);
});

test("a rejected virtual SL edit preserves confirmed levels and can be retried", async t => {
  const f = fixture(t);
  await f.entry();
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  const original = axios.post;
  axios.post = async (url, payload, ...rest) => url.endsWith("/ModifyOrder")
    ? { status: 200, data: { stat: "Not_Ok", emsg: "price rejected" } } : original(url, payload, ...rest);
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 85 })).status, 502);
  assert.equal(f.lots.get(session.userid, lot.lotId).virtualStopLoss, 90);
  await f.cycle();
  await f.internal("GET", "lots");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(member =>
    [member.virtualStopLoss, member.virtualTrailPendingStop]), [[90, null], [90, null]]);
  axios.post = original;
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 95 })).status, 200);
  await f.cycle();
  await f.internal("GET", "lots");
  assert.equal(f.lots.get(session.userid, lot.lotId).virtualStopLoss, 95);
});

test("short SL synchronization preserves the target and uses the buy-stop limit offset", async t => {
  const f = fixture(t);
  await f.entry(150, settings, true, "short");
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 115 })).status, 200);
  assert.equal(f.writes.at(-1).trgprc, "115.00");
  assert.equal(f.writes.at(-1).prc, "116.00");
  await f.cycle();
  await f.internal("GET", "lots");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(member =>
    [member.virtualStopLoss, member.virtualTarget]), [[115, 80], [115, 80]]);
});

const expectedOrder = order => ({
  tsym: order.tsym, exch: order.exch, prd: order.prd, trantype: order.trantype, prctyp: order.prctyp,
  token: String(order.token),
  qty: Number(order.qty), prc: Number(order.prc), fillshares: Number(order.fillshares || 0),
  ...(order.prctyp === "SL-LMT" && { trgprc: Number(order.trgprc) }),
});

test("pending entry price and total quantity can be modified on the original broker order", async t => {
  const f = fixture(t);
  const placed = await f.request("POST", "/placeOrder", {
    exch: "NFO", tsym: symbol, prd: "M", trantype: "B", prctyp: "LMT", prc: "100", ret: "DAY", qty: "150",
  }, { "x-steadfast-target-trail": JSON.stringify(settings) });
  assert.equal(placed.status, 200);
  Object.assign(f.orders[0], { fillshares: "25", status: "PARTIALLY_FILLED" });
  f.trades.push({ ...bookPosition, norenordno: "1", flid: "F1", flqty: "25", flprc: "100",
    fltm: "01-12-2026 09:20:00", trantype: "B" });
  const result = await f.request("PATCH", "/orders/1", { expected: expectedOrder(f.orders[0]), price: 101, quantity: 75 });
  assert.equal(result.status, 200);
  assert.equal(result.body.awaitingConfirmation, true);
  assert.equal(f.writes.at(-1).norenordno, "1");
  assert.equal(f.writes.at(-1).qty, "75", "broker modification quantity is TOTAL, not 50 unfilled");
  assert.equal(f.writes.at(-1).prc, "101.00");
  assert.equal(f.store.hasOrderEdit(session.userid, "1"), true);
  assert.equal((await f.request("PATCH", "/orders/1", { expected: expectedOrder(f.orders[0]), price: 102 })).status, 200);
  assert.equal(f.writes.at(-1).prc, "102.00", "fresh matching terms release the previous modification intent");
});

test("pending order edits preserve validity and reject unknown validity rather than changing it", async t => {
  const f = fixture(t);
  f.orders.push({ ...bookPosition, norenordno: "pending", trantype: "B", prctyp: "LMT", qty: "150",
    prc: "100", status: "OPEN", fillshares: "0", ret: "IOC" });
  assert.equal((await f.request("PATCH", "/orders/pending", { expected: expectedOrder(f.orders[0]), price: 101 })).status, 200);
  assert.equal(f.writes.at(-1).ret, "IOC");
  f.store.clearOrderEdit(session.userid, "pending");
  f.orders[0].ret = undefined;
  const before = f.writes.length;
  assert.equal((await f.request("PATCH", "/orders/pending", { expected: expectedOrder(f.orders[0]), price: 102 })).status, 409);
  assert.equal(f.writes.length, before);
});

test("pending stop edits do not write back to virtual SL and cannot resize automatic coverage", async t => {
  const f = fixture(t);
  await f.entry();
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  const order = f.orders[1];
  const route = `/orders/${order.norenordno}`;
  const before = f.writes.length;
  assert.equal((await f.request("PATCH", route, { expected: expectedOrder(order), quantity: 75 })).status, 409);
  assert.equal(f.writes.length, before);
  assert.equal((await f.request("PATCH", route, { expected: expectedOrder(order), trigger: 95 })).status, 200);
  assert.equal(f.writes.at(-1).trgprc, "95.00");
  assert.equal(f.writes.at(-1).prc, "94.00");
  await f.cycle();
  assert.equal(f.lots.get(session.userid, lot.lotId).virtualStopLoss, 90);
  assert.equal((await f.request("PATCH", route, { expected: expectedOrder(order), price: 93.5 })).status, 200);
  assert.equal(f.writes.at(-1).prc, "93.50");
});

test("pending-order editing rejects stale terms, in-flight statuses and invalid prices without sending", async t => {
  const f = fixture(t);
  f.orders.push({ ...bookPosition, norenordno: "pending", trantype: "B", prctyp: "LMT", qty: "150",
    prc: "100", status: "OPEN", fillshares: "0" });
  const order = f.orders[0];
  const expected = expectedOrder(order);
  for (const status of ["PENDING", "MODIFY_PENDING", "CANCEL_PENDING", "VALIDATION_PENDING", "COMPLETE"]) {
    order.status = status;
    assert.equal((await f.request("PATCH", "/orders/pending", { expected, price: 101 })).status, 409);
  }
  order.status = "OPEN";
  assert.equal((await f.request("PATCH", "/orders/pending", { expected: { ...expected, prc: 99 }, price: 101 })).status, 409);
  assert.equal((await f.request("PATCH", "/orders/pending", { expected, price: 100.03 })).status, 400);
  assert.equal((await f.request("PATCH", "/orders/pending", { expected, quantity: 76 })).status, 400);
  assert.equal((await f.request("PATCH", "/orders/pending", { expected, quantity: 825 })).status, 400);
  assert.equal(f.writes.length, 0);
});

test("uncertain pending-order modifications remain durably blocked across store reopening", async t => {
  const f = fixture(t);
  f.orders.push({ ...bookPosition, norenordno: "pending", trantype: "B", prctyp: "LMT", qty: "150",
    prc: "100", status: "OPEN", fillshares: "0" });
  const original = axios.post;
  let modifications = 0;
  axios.post = async (url, payload, ...rest) => {
    if (url.endsWith("/ModifyOrder")) { modifications++; throw new Error("timeout"); }
    return original(url, payload, ...rest);
  };
  const patch = { expected: expectedOrder(f.orders[0]), price: 101 };
  const result = await f.request("PATCH", "/orders/pending", patch);
  assert.equal(result.status, 502);
  assert.equal(result.body.uncertain, true);
  const reopened = createRiskStore(f.dir);
  try { assert.equal(reopened.hasOrderEdit(session.userid, "pending"), true); } finally { reopened.close(); }
  assert.equal((await f.request("PATCH", "/orders/pending", patch)).status, 409);
  assert.equal(modifications, 1);
});

test("pending-order rejection clears its intent only for a definite broker rejection", async t => {
  const f = fixture(t);
  f.orders.push({ ...bookPosition, norenordno: "pending", trantype: "B", prctyp: "LMT", qty: "150",
    prc: "100", status: "OPEN", fillshares: "0" });
  const original = axios.post;
  let message = "Invalid price rejected";
  axios.post = async (url, payload, ...rest) => {
    if (url.endsWith("/ModifyOrder")) {
      throw { isAxiosError: true, response: { status: 400, data: { stat: "Not_Ok", emsg: message } } };
    }
    return original(url, payload, ...rest);
  };
  const patch = { expected: expectedOrder(f.orders[0]), price: 101 };
  const rejected = await f.request("PATCH", "/orders/pending", patch);
  assert.equal(rejected.status, 502);
  assert.equal(rejected.body.uncertain, false);
  assert.equal(f.store.hasOrderEdit(session.userid, "pending"), false);
  message = "Gateway unavailable";
  const uncertain = await f.request("PATCH", "/orders/pending", patch);
  assert.equal(uncertain.status, 502);
  assert.equal(uncertain.body.uncertain, true);
  assert.equal(f.store.hasOrderEdit(session.userid, "pending"), true);
});

test("manual pending stop edits validate aggregate exit quantity and trigger/limit terms", async t => {
  const f = fixture(t);
  addUnprotectedLots(f);
  f.orders.push({ ...bookPosition, norenordno: "manual", trantype: "S", prctyp: "SL-LMT", qty: "75",
    prc: "89", trgprc: "90", status: "TRIGGER_PENDING", fillshares: "0" });
  const expected = expectedOrder(f.orders[1]);
  assert.equal((await f.request("PATCH", "/orders/manual", { expected, quantity: 225 })).status, 409);
  assert.equal((await f.request("PATCH", "/orders/manual", { expected, trigger: 90, price: 91 })).status, 400);
  assert.equal((await f.request("PATCH", "/orders/manual", { expected, trigger: 95, quantity: 150 })).status, 200);
  assert.equal(f.writes.at(-1).qty, "150");
  assert.equal(f.writes.at(-1).prc, "94.00");
  assert.equal(f.protection.stops.list().length, 0, "explicit editing does not adopt an unrelated manual stop");
});

test("target trailing never weakens an existing virtual stop", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 125 });
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: 10, target: 120 });
  const rule = (await f.internal("GET", "lots")).body.lots.find(item => item.tsym.startsWith("@target:"));
  const result = await f.internal("POST", "lots/trigger", {
    lotId: rule.tsym, rev: rule.rev, reason: "Target", quoteAt: Date.now(), ltp: 120,
  });
  assert.equal(result.status, 409);
  assert.equal(f.lots.get(session.userid, lot.lotId).virtualStopLoss, 125);
  assert.equal(f.writes.length, 0);
});

test("uncertain broker stop modifications remain pending and are not submitted twice", async t => {
  const f = fixture(t);
  await f.entry();
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: 10, target: 120 });
  const rule = (await f.internal("GET", "lots")).body.lots.find(item => item.tsym.startsWith("@target:"));
  const original = axios.post;
  let modifications = 0;
  axios.post = async (url, payload, ...rest) => {
    if (url.endsWith("/ModifyOrder")) {
      modifications++;
      throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    }
    return original(url, payload, ...rest);
  };
  const tick = { lotId: rule.tsym, rev: rule.rev, reason: "Target", quoteAt: Date.now(), ltp: 120 };
  assert.equal((await f.internal("POST", "lots/trigger", tick)).status, 502);
  const next = (await f.internal("GET", "lots")).body.lots.find(item => item.tsym.startsWith("@target:"));
  assert.equal((await f.internal("POST", "lots/trigger", { ...tick, rev: next.rev })).status, 409);
  assert.equal(modifications, 1);
  assert.equal(f.lots.get(session.userid, lot.lotId).virtualTrailPendingStop, 120);
});

test("independent target submits tracked exits for its whole group without an SL-LMT", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-target`, { value: 120 })).status, 200);
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(item => item.virtualTarget), [120, 120]);
  const rules = (await f.internal("GET", "lots")).body.lots;
  assert.equal(rules.length, 1);
  const tick = { lotId: rules[0].tsym, rev: rules[0].rev, reason: "Target", quoteAt: Date.now() };
  assert.equal((await f.internal("POST", "lots/trigger", { ...tick, ltp: 119 })).body.handled, false);
  assert.equal((await f.internal("POST", "lots/trigger", { ...tick, ltp: 121 })).body.handled, true);
  assert.deepEqual(f.orders.slice(1).map(order => [order.prctyp, order.trantype, order.qty]),
    [["LMT", "S", "75"], ["LMT", "S", "75"]]);
  assert.equal((await f.internal("POST", "lots/trigger", { ...tick, ltp: 121 })).body.handled, false);
  await f.cycle();
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(item => item.virtualTarget), [120, 120]);
});

test("changed targets and outstanding exits prevent stale or duplicate target orders", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-target`, { value: 120 });
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  const tick = { lotId: rule.tsym, rev: rule.rev, reason: "Target", quoteAt: Date.now(), ltp: 121 };
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-target`, { value: 130 });
  assert.equal((await f.internal("POST", "lots/trigger", tick)).body.handled, false);
  const [updated] = (await f.internal("GET", "lots")).body.lots;
  f.orders.push({ ...bookPosition, norenordno: "other", trantype: "S",
    prctyp: "LMT", qty: "75", status: "OPEN", fillshares: "0" });
  assert.equal((await f.internal("POST", "lots/trigger", { ...tick, rev: updated.rev, ltp: 131 })).status, 409);
  assert.equal(f.writes.length, 0);
});

test("an uncertain target order remains reserved and is not submitted twice", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-target`, { value: 120 });
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  const original = axios.post;
  let submissions = 0;
  axios.post = async (url, payload, ...rest) => {
    if (url.endsWith("/PlaceOrder")) {
      submissions++;
      throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    }
    return original(url, payload, ...rest);
  };
  const tick = { lotId: rule.tsym, rev: rule.rev, reason: "Target", quoteAt: Date.now(), ltp: 121 };
  assert.equal((await f.internal("POST", "lots/trigger", tick)).status, 502);
  assert.equal((await f.internal("POST", "lots/trigger", tick)).body.handled, false);
  assert.equal(f.lots.get(session.userid, lot.lotId).status, "EXIT_PENDING");
  f.orders.push({ ...bookPosition, norenordno: "external", trantype: "S",
    prctyp: "LMT", qty: "75", status: "OPEN", fillshares: "0" });
  await f.cycle();
  assert.equal(f.lots.get(session.userid, lot.lotId).brokerOrderId, null);
  assert.equal(submissions, 1);
});

test("independent target leaves a manual SL-LMT in place when submitting the exit", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  f.orders.push({ ...bookPosition, norenordno: "manual", trantype: "S",
    prctyp: "SL-LMT", qty: "150", status: "TRIGGER_PENDING", fillshares: "0" });
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-target`, { value: 120 });
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  const result = await f.internal("POST", "lots/trigger", {
    lotId: rule.tsym, rev: rule.rev, reason: "Target", ltp: 121, quoteAt: Date.now(),
  });
  assert.equal(result.body.handled, true);
  assert.equal(f.orders[1].status, "TRIGGER_PENDING");
  assert.deepEqual(f.writes.map(write => write.action), ["PlaceOrder", "PlaceOrder"]);
});

test("independent target coordinates the exit through its confirmed managed broker stop", async t => {
  const f = fixture(t);
  const original = axios.post;
  axios.post = async (url, payload, ...rest) =>
    url.endsWith("/GetQuotes") ? { data: depthQuote() } : original(url, payload, ...rest);
  await f.entry();
  const [lot] = f.lots.list(session.userid);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: null });
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-target`, { value: 120 });
  const [rule] = (await f.internal("GET", "lots")).body.lots.filter(item => item.tsym.startsWith("@target:"));
  const result = await f.internal("POST", "lots/trigger", {
    lotId: rule.tsym, rev: rule.rev, reason: "Target", ltp: 121, quoteAt: Date.now(),
  });
  assert.equal(result.body.handled, true);
  assert.equal(f.writes.at(-1).action, "ModifyOrder");
  assert.equal(f.writes.at(-1).prctyp, "LMT");
  assert.equal(f.orders.length, 2);
});

test("a target cannot duplicate an already pending managed exit even with an external stop", async t => {
  const f = fixture(t);
  const original = axios.post;
  axios.post = async (url, payload, ...rest) =>
    url.endsWith("/GetQuotes") ? { data: depthQuote() } : original(url, payload, ...rest);
  await f.entry();
  const [lot] = f.lots.list(session.userid);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-target`, { value: 120 });
  const [rule] = (await f.internal("GET", "lots")).body.lots.filter(item => item.tsym.startsWith("@target:"));
  assert.equal((await f.request("POST", `/lots/${lot.lotId}/exit`, {})).status, 202);
  f.orders.push({ ...bookPosition, norenordno: "manual", trantype: "S",
    prctyp: "SL-LMT", qty: "75", status: "TRIGGER_PENDING", fillshares: "0" });
  const writes = f.writes.length;
  assert.equal((await f.internal("POST", "lots/trigger", {
    lotId: rule.tsym, rev: rule.rev, reason: "Target", ltp: 121, quoteAt: Date.now(),
  })).status, 409);
  assert.equal(f.writes.length, writes);
});

test("short virtual targets trigger only when the price falls to the saved level", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f, "short");
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-target`, { value: 80 });
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  const tick = { lotId: rule.tsym, rev: rule.rev, reason: "Target", quoteAt: Date.now() };
  assert.equal((await f.internal("POST", "lots/trigger", { ...tick, ltp: 81 })).body.handled, false);
  assert.equal((await f.internal("POST", "lots/trigger", { ...tick, ltp: 79 })).body.handled, true);
  assert.deepEqual(f.orders.slice(1).map(order => order.trantype), ["B", "B"]);
});

test("virtual SL submits one tracked marketable exit when no broker stop or exit exists", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  assert.equal((await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 90 })).status, 200);
  const rules = (await f.internal("GET", "lots")).body.lots;
  assert.equal(rules.length, 2);
  const rule = rules.find(item => item.tsym.endsWith(lot.lotId));
  const tick = { lotId: rule.tsym, rev: rule.rev, reason: "Stop-loss", ltp: 89, quoteAt: Date.now() };
  const result = await f.internal("POST", "lots/trigger", tick);
  assert.equal(result.body.handled, true);
  assert.deepEqual([f.orders.at(-1).prctyp, f.orders.at(-1).trantype, f.orders.at(-1).qty], ["LMT", "S", "75"]);
  assert.equal(f.lots.get(session.userid, lot.lotId).status, "EXIT_PENDING");
  assert.equal((await f.internal("POST", "lots/trigger", tick)).body.handled, false);
  assert.equal(f.orders.length, 2);
});

test("virtual SL partial fills reconcile once and block a new broker stop until the exit completes", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 90 });
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  assert.equal((await f.internal("POST", "lots/trigger", {
    lotId: rule.tsym, rev: rule.rev, reason: "Stop-loss", ltp: 89, quoteAt: Date.now(),
  })).body.handled, true);
  const exit = f.orders.at(-1);
  Object.assign(exit, { status: "PARTIALLY_FILLED", fillshares: "25" });
  Object.assign(f.positions[0], { netqty: "125", daysellqty: "25" });
  f.trades.push({ ...bookPosition, norenordno: exit.norenordno, flid: "F2", flqty: "25", flprc: "89",
    fltm: "01-12-2026 09:25:00", trantype: "S" });
  await f.cycle();
  await f.cycle();
  assert.equal(f.lots.get(session.userid, lot.lotId).remainingQuantity, 50);
  assert.equal((await f.request("POST", "/placeOrder", {
    exch: "NFO", tsym: symbol, prd: "M", trantype: "S", prctyp: "SL-LMT",
    prc: "88", trgprc: "89", ret: "DAY", qty: "75",
  })).status, 409);
  Object.assign(exit, { status: "COMPLETE", fillshares: "75" });
  Object.assign(f.positions[0], { netqty: "75", daysellqty: "75" });
  f.trades.push({ ...bookPosition, norenordno: exit.norenordno, flid: "F3", flqty: "50", flprc: "91",
    fltm: "01-12-2026 09:26:00", trantype: "S" });
  await f.cycle();
  await f.cycle();
  assert.equal(f.lots.get(session.userid, lot.lotId).remainingQuantity, 0);
  assert.ok(Math.abs(f.lots.get(session.userid, lot.lotId).exitAveragePrice - 271 / 3) < 1e-8);
});

test("an ambiguous broker stop submission keeps virtual SL suspended", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 90 });
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  const original = axios.post;
  axios.post = async (url, payload, ...rest) => {
    if (url.endsWith("/PlaceOrder")) throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    return original(url, payload, ...rest);
  };
  assert.equal((await f.request("POST", "/placeOrder", {
    exch: "NFO", tsym: symbol, prd: "M", trantype: "S", prctyp: "SL-LMT",
    prc: "88", trgprc: "89", ret: "DAY", qty: "75",
  })).status, 502);
  assert.equal(f.store.hasManualStops(session.userid, symbol), true);
  assert.equal((await f.internal("POST", "lots/trigger", {
    lotId: rule.tsym, rev: rule.rev, reason: "Stop-loss", ltp: 89, quoteAt: Date.now(),
  })).status, 409);
  assert.equal(f.writes.length, 0);
});

test("a stale virtual trigger or an external pending stop cannot submit an exit", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 90 });
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: null });
  const tick = { lotId: rule.tsym, rev: rule.rev, reason: "Stop-loss", ltp: 89, quoteAt: Date.now() };
  assert.equal((await f.internal("POST", "lots/trigger", tick)).body.handled, false);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 90 });
  const [updated] = (await f.internal("GET", "lots")).body.lots;
  f.orders.push({ ...bookPosition, norenordno: "external", trantype: "S",
    prctyp: "SL-LMT", qty: "75", status: "TRIGGER_PENDING", fillshares: "0" });
  assert.equal((await f.internal("POST", "lots/trigger", { ...tick, rev: updated.rev })).status, 409);
  assert.equal(f.writes.length, 0);
});

test("short virtual SL exits by buying only after the stop is crossed", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f, "short");
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 110 });
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  const tick = { lotId: rule.tsym, rev: rule.rev, reason: "Stop-loss", quoteAt: Date.now() };
  assert.equal((await f.internal("POST", "lots/trigger", { ...tick, ltp: 109 })).body.handled, false);
  assert.equal((await f.internal("POST", "lots/trigger", { ...tick, ltp: 111 })).body.handled, true);
  assert.deepEqual([f.orders.at(-1).trantype, f.orders.at(-1).qty], ["B", "75"]);
});

test("an uncertain virtual exit stays reserved rather than being submitted twice", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 90 });
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  const original = axios.post;
  let submissions = 0;
  axios.post = async (url, payload, ...rest) => {
    if (url.endsWith("/PlaceOrder")) {
      submissions++;
      throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    }
    return original(url, payload, ...rest);
  };
  const tick = { lotId: rule.tsym, rev: rule.rev, reason: "Stop-loss", ltp: 89, quoteAt: Date.now() };
  assert.equal((await f.internal("POST", "lots/trigger", tick)).status, 502);
  assert.equal(f.lots.get(session.userid, lot.lotId).status, "EXIT_PENDING");
  assert.equal((await f.internal("POST", "lots/trigger", tick)).body.handled, false);
  f.orders.push({ ...bookPosition, norenordno: "external", trantype: "S",
    prctyp: "LMT", qty: "75", status: "OPEN", fillshares: "0" });
  await f.cycle();
  assert.equal(f.lots.get(session.userid, lot.lotId).brokerOrderId, null);
  assert.equal(submissions, 1);
});

test("an unprotected group can exit a selected contract lot without exiting the whole group", async t => {
  const f = fixture(t);
  const [first, second] = addUnprotectedLots(f);
  const response = await f.request("POST", `/lots/${first.lotId}/exit`, { lots: 1 });
  assert.equal(response.status, 202);
  assert.deepEqual([f.orders.at(-1).trantype, f.orders.at(-1).qty], ["S", "75"]);
  assert.equal(f.lots.get(session.userid, first.lotId).status, "EXIT_PENDING");
  assert.equal(f.lots.get(session.userid, second.lotId).status, "OPEN");
  assert.equal((await f.request("POST", `/lots/${first.lotId}/exit`, { lots: 1 })).status, 409);
  assert.equal(f.writes.length, 1);
});

test("removing virtual SL does not reactivate an old mirrored broker trigger", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  f.lots.updateProtection(session.userid, lot.lotId, { stopLoss: 95, protectionEnabled: true });
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 90 });
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: null });
  assert.deepEqual((await f.internal("GET", "lots")).body.lots, []);
});

test("an unconfirmed manual SL-LMT suspends virtual SL without requiring virtual settings", async t => {
  const f = fixture(t);
  const [lot] = addUnprotectedLots(f);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-stop`, { value: 90 });
  const [rule] = (await f.internal("GET", "lots")).body.lots;
  const response = await f.request("POST", "/placeOrder", {
    exch: "NFO", tsym: symbol, prd: "M", trantype: "S", prctyp: "SL-LMT",
    prc: "88", trgprc: "89", ret: "DAY", qty: "75",
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.stat, "Ok");
  assert.equal(f.store.hasManualStops(session.userid, symbol), true);
  assert.equal((await f.internal("GET", "lots")).body.lots.length, 0);
  assert.equal((await f.internal("POST", "lots/trigger", {
    lotId: rule.tsym, rev: rule.rev, reason: "Stop-loss", ltp: 89, quoteAt: Date.now(),
  })).status, 409);
  assert.equal(f.orders.length, 2);
  f.orders[1].status = "CANCELLED";
  await f.cycle();
  await f.cycle();
  assert.equal(f.store.hasManualStops(session.userid, symbol), false,
    JSON.stringify({ intents: f.store.manualStopIntents(session.userid), order: f.orders[1] }));
});

test("explicitly enabled grouped SL-LMT supports server target trailing", async t => {
  const f = fixture(t);
  await f.entry();
  const stop = f.orders[1];
  assert.deepEqual([stop.trantype, stop.qty, stop.prctyp, stop.trgprc, stop.prc], ["S", "150", "SL-LMT", "90.00", "89.00"]);
  assert.equal(f.orders.length, 2);
  const rule = f.store.get(symbol);
  const virtual = await f.request("POST", "/risk/trigger", { tsym: symbol, rev: rule.rev, reason: "Stop-loss", ltp: 90 });
  assert.equal(virtual.status, 409);
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  await f.request("PATCH", `/lots/${lot.lotId}/virtual-trailing`, { value: null });
  const [watch] = (await f.internal("GET", "rules")).body.rules;
  assert.equal(watch.tsym, `@stop:${f.protection.stops.list(symbol)[0].id}`);
  const tick = { tsym: watch.tsym, rev: watch.rev, instrument: watch.instrument, ltp: 120, reason: "Target", quoteAt: Date.now() };
  assert.equal((await f.internal("POST", "trigger", tick)).body.handled, true);
  assert.deepEqual([stop.norenordno, stop.trgprc, stop.prc], ["2", "120.00", "119.00"]);
  await f.cycle();
  assert.equal(f.protection.stops.list(symbol)[0].target, 130);
  assert.equal((await f.internal("POST", "trigger", tick)).body.handled, false);
  assert.equal((await f.request("POST", "/lots/exit", { symbol, all: true })).body.submitted, 1);
  assert.equal(stop.prctyp, "LMT");
  assert.deepEqual(f.writes.map(w => w.action), ["PlaceOrder", "PlaceOrder", "ModifyOrder", "ModifyOrder"]);
});

test("manual position exits submit fresh marketable orders and leave existing stops unchanged", async t => {
  for (const side of ["long", "short"] as const) {
    await t.test(side, async t => {
      const f = fixture(t);
      await f.entry(150, settings, true, side);
      const stop = { ...f.orders[1] };
      const result = await f.request("POST", "/exitOrder", {
        exch: "NFO", tsym: symbol, prd: "M", trantype: side === "long" ? "S" : "B",
        prctyp: "LMT", prc: "999", ret: "DAY", qty: "150",
      });
      assert.equal(result.status, 200);
      assert.deepEqual(f.orders[1], stop, "the user cancels pending stops manually");
      assert.deepEqual(f.writes.at(-1).action, "PlaceOrder");
      assert.deepEqual([f.orders.at(-1).prctyp, f.orders.at(-1).prc, f.orders.at(-1).qty],
        ["LMT", side === "long" ? "98.00" : "102.00", "150"]);
      assert.match(f.orders.at(-1).remarks, /^smx/);
    });
  }
});

test("manual exits need no stop but validate current position side, quantity and price", async t => {
  const f = fixture(t);
  f.positions.push({ ...bookPosition });
  const body = { exch: "NFO", tsym: symbol, prd: "M", trantype: "S", prctyp: "LMT",
    prc: "100", ret: "DAY", qty: "75" };
  assert.equal((await f.request("POST", "/exitOrder", { ...body, trantype: "B" })).status, 409);
  assert.equal((await f.request("POST", "/exitOrder", { ...body, qty: "225" })).status, 409);
  assert.equal((await f.request("POST", "/exitOrder", { ...body, prctyp: "MKT", prc: "0" })).status, 400);
  f.positions[0].lp = "N/A";
  assert.equal((await f.request("POST", "/exitOrder", body)).status, 502);
  assert.equal(f.writes.length, 0);
  f.positions[0].lp = "100";
  assert.equal((await f.request("POST", "/exitOrder", body)).status, 200);
  assert.equal(f.orders[0].qty, "75");
  f.positions[0].netqty = "0";
  assert.equal((await f.request("POST", "/exitOrder", body)).status, 409);
  assert.equal(f.writes.length, 1);
});

test("manual SL-LMT uses the working limit-order wire format with explicit stop prices", async t => {
  const f = fixture(t);
  f.positions.push({ ...bookPosition });
  const original = axios.post;
  const payloads: string[] = [];
  axios.post = async (url, payload, config) => {
    if (url.endsWith("/PlaceOrder")) payloads.push(payload);
    return original(url, payload, config);
  };
  const body = { exch: "NFO", tsym: symbol, prd: "M", trantype: "S",
    prc: "89", ret: "DAY", qty: "75" };
  assert.equal((await f.request("POST", "/exitOrder", { ...body, prctyp: "LMT" })).status, 200);
  const stop = await f.request("POST", "/stopOrder", {
    ...body, tsym: "TEST & OPTION+CE", prctyp: "SL-LMT", trgprc: "90", lotSize: "75",
  });
  assert.equal(stop.status, 200);
  assert.equal(payloads.length, 2);
  for (const payload of payloads) {
    assert.ok(payload.startsWith('jData={"'), "use the same literal JSON envelope as working limit orders");
    assert.ok(payload.endsWith(`&jKey=${session.usersession}`));
  }
  const brokerOrder = JSON.parse(payloads[1].slice("jData=".length).split("&jKey=")[0]);
  assert.equal(brokerOrder.tsym, "TEST+%26+OPTION%2BCE");
  assert.equal(brokerOrder.prctyp, "SL-LMT");
  assert.equal(brokerOrder.trantype, "S");
  assert.equal(brokerOrder.trgprc, "90.00");
  assert.equal(brokerOrder.prc, "89.00");
  assert.equal(brokerOrder.uid, session.userid);
  assert.equal(brokerOrder.actid, session.userid);
  assert.equal("lotSize" in brokerOrder, false);
  assert.equal("remarks" in brokerOrder, false);
  assert.equal("ordersource" in brokerOrder, false);
});

test("manual SL-LMT surfaces HTTP 400 broker rejection instead of uncertainty without retrying", async t => {
  const f = fixture(t);
  const original = axios.post;
  let submissions = 0;
  let rejectRemaining = false;
  axios.post = async (url, payload, config) => {
    if (url.endsWith("/PlaceOrder")) {
      submissions++;
      if (!rejectRemaining || submissions > 1) {
        throw Object.assign(new Error("Request failed with status code 400"), {
          response: { status: 400, data: { stat: "Not_Ok", emsg: `Invalid input ${session.usersession}` } },
        });
      }
    }
    return original(url, payload, config);
  };
  const body = { exch: "NFO", tsym: symbol, prd: "M", trantype: "S", prctyp: "SL-LMT",
    prc: "89", trgprc: "90", ret: "DAY", qty: "1650", lotSize: "75" };
  const rejected = await f.request("POST", "/stopOrder", body);
  assert.equal(rejected.body.stat, "Not_Ok");
  assert.equal(rejected.body.emsg, "Invalid input [redacted]");
  assert.equal(submissions, 1);
  assert.equal(f.orders.length, 0);
  submissions = 0;
  rejectRemaining = true;
  const partial = await f.request("POST", "/stopOrder", body);
  assert.equal(partial.status, 502);
  assert.match(partial.body.message, /Broker rejected the remaining quantity: Invalid input \[redacted\]/);
  assert.equal(partial.body.message.includes(session.usersession), false);
  assert.deepEqual(partial.body.orders.map(order => order.quantity), [750]);
  assert.equal(submissions, 2);
});

test("manual SL-LMT retains uncertainty for timeouts and HTTP 500 responses without retrying", async t => {
  const f = fixture(t);
  let submissions = 0;
  const body = { exch: "NFO", tsym: symbol, prd: "M", trantype: "S", prctyp: "SL-LMT",
    prc: "89", trgprc: "90", ret: "DAY", qty: "75" };
  for (const error of [
    Object.assign(new Error("Timeout"), { code: "ECONNABORTED" }),
    Object.assign(new Error("Server failure"), {
      response: { status: 500, data: { stat: "Not_Ok", emsg: "Invalid input" } },
    }),
    Object.assign(new Error("Bad response"), {
      response: { status: 400, data: { stat: "Not_Ok", emsg: "Invalid input", norenordno: "possible-order" } },
    }),
  ]) {
    axios.post = async () => { submissions++; throw error; };
    const result = await f.request("POST", "/stopOrder", body);
    assert.equal(result.status, 502);
    assert.match(result.body.message, /uncertain/);
  }
  assert.equal(submissions, 3);
});

test("manual SL-LMT always places a fresh order and leaves matching stops unchanged", async t => {
  const f = fixture(t);
  const body = { exch: "NFO", tsym: symbol, prd: "M", trantype: "S", prctyp: "SL-LMT",
    prc: "89.50", trgprc: "90", ret: "DAY", qty: "150" };
  assert.equal((await f.request("POST", "/stopOrder", body)).status, 200);
  assert.equal(f.writes[0].action, "PlaceOrder");
  assert.equal(f.orders[0].trgprc, "90.00");
  assert.equal(f.lots.listBySymbol(session.userid, symbol).length, 0);
  const update = await f.request("POST", "/stopOrder", { ...body, trgprc: "95", prc: "94.50" });
  assert.equal(update.status, 200);
  assert.equal(update.body.orders[0].operation, "created");
  assert.equal(f.writes.at(-1).action, "PlaceOrder");
  assert.equal(f.orders.length, 2);
  assert.equal(f.orders[0].trgprc, "90.00");
  assert.equal(f.orders[0].prc, "89.50");
  assert.equal(f.orders[1].trgprc, "95.00");
  assert.equal((await f.request("POST", "/stopOrder", { ...body, prc: "91" })).status, 400);
  const unmatched = await f.request("POST", "/stopOrder", { ...body, qty: "75" });
  assert.equal(unmatched.body.orders[0].operation, "created");
  assert.equal(f.orders.length, 3);
});

test("manual SL-LMT splits larger lot counts using the captured lot size without modifying prior orders", async t => {
  const f = fixture(t);
  const body = { exch: "NFO", tsym: symbol, prd: "M", trantype: "B", prctyp: "SL-LMT",
    prc: "111", trgprc: "110", ret: "DAY", qty: "1650", lotSize: "75" };
  const placed = await f.request("POST", "/stopOrder", body);
  assert.equal(placed.status, 200);
  assert.deepEqual(placed.body.orders.map(order => order.quantity), [750, 750, 150]);
  const updated = await f.request("POST", "/stopOrder", { ...body, prc: "116", trgprc: "115" });
  assert.equal(updated.status, 200);
  assert.equal(new Set(updated.body.orders.map(order => order.orderId)).size, 3);
  assert.equal(f.orders.length, 6);
  assert.ok(f.orders.slice(0, 3).every(order => order.trgprc === "110.00"));
  assert.ok(f.orders.slice(3).every(order => order.trgprc === "115.00"));
  assert.ok(f.orders.every(order => !("lotSize" in order)));
});

test("manual SL-LMT does not change owned protection or its recorded lifecycle", async t => {
  const f = fixture(t);
  await f.entry();
  const originalStops = structuredClone(f.protection.stops.list(symbol));
  const originalOrder = structuredClone(f.orders[1]);
  const result = await f.request("POST", "/stopOrder", {
    exch: "NFO", tsym: symbol, prd: "M", trantype: "S", prctyp: "SL-LMT",
    prc: "94.50", trgprc: "95", ret: "DAY", qty: "150",
  });
  assert.equal(result.status, 200);
  assert.equal(f.orders.length, 3);
  assert.deepEqual(f.protection.stops.list(symbol), originalStops);
  assert.deepEqual(f.orders[1], originalOrder);
  assert.equal(f.orders[2].trgprc, "95.00");
});

test("manual SL-LMT never reads OrderBook or requires the contract CSV", async t => {
  const f = fixture(t);
  const original = axios.post;
  let bookReads = 0;
  axios.post = async (url, body, config) => {
    if (url.endsWith("/OrderBook")) {
      bookReads++;
      throw new Error("OrderBook unavailable");
    }
    return original(url, body, config);
  };
  const body = { exch: "NFO", tsym: symbol, prd: "M", trantype: "S", prctyp: "SL-LMT",
    prc: "89", trgprc: "90", ret: "DAY", qty: "75" };
  assert.equal((await f.request("POST", "/stopOrder", body)).status, 200);
  assert.equal((await f.request("POST", "/stopOrder", { ...body, tsym: "NIFTY30DEC99C99999" })).status, 200);
  assert.equal(bookReads, 0);
  assert.equal(f.writes.length, 2);
});

test("manual SL-LMT can submit alongside an unconfirmed owned stop but never retries an ambiguous acknowledgement", async t => {
  const f = fixture(t);
  await f.entry();
  await f.protection.stops.edit(f.protection.stops.list(symbol)[0], { trigger: 95 });
  const body = { exch: "NFO", tsym: symbol, prd: "M", trantype: "S", prctyp: "SL-LMT",
    prc: "94", trgprc: "95", ret: "DAY", qty: "150" };
  assert.equal((await f.request("POST", "/stopOrder", body)).status, 200);
  assert.equal(f.orders.length, 3);
  const original = axios.post;
  axios.post = async (url, fields, config) => {
    const response = await original(url, fields, config);
    return url.endsWith("/PlaceOrder") ? { ...response, data: { stat: "Ok" } } : response;
  };
  const uncertain = await f.request("POST", "/stopOrder", { ...body, qty: "75" });
  assert.equal(uncertain.status, 502);
  assert.match(uncertain.body.message, /uncertain/);
  assert.equal(f.orders.length, 4);
});

test("manual SL-LMT surfaces broker rejection and reports partial totals without retrying", async t => {
  const f = fixture(t);
  const original = axios.post;
  let placeCalls = 0;
  let acceptFirst = false;
  axios.post = async (url, fields, config) => {
    if (url.endsWith("/PlaceOrder")) {
      placeCalls++;
      if (!acceptFirst || placeCalls > 1) return { status: 200, data: { stat: "Not_Ok", emsg: "Insufficient margin" } };
    }
    return original(url, fields, config);
  };
  const body = { exch: "NFO", tsym: symbol, prd: "M", trantype: "S", prctyp: "SL-LMT",
    prc: "89", trgprc: "90", ret: "DAY", qty: "1650", lotSize: "75" };
  const rejected = await f.request("POST", "/stopOrder", body);
  assert.equal(rejected.body.emsg, "Insufficient margin");
  assert.equal(placeCalls, 1);
  assert.equal(f.orders.length, 0);
  acceptFirst = true;
  placeCalls = 0;
  const partial = await f.request("POST", "/stopOrder", body);
  assert.equal(partial.status, 502);
  assert.match(partial.body.message, /Some stop orders.*submitted/);
  assert.match(partial.body.message, /Insufficient margin/);
  assert.deepEqual(partial.body.orders.map(order => order.quantity), [750]);
  assert.equal(placeCalls, 2);
  assert.equal(f.orders.length, 1);
});

test("lot sync discovers later entry groups without changing an owned stop", async t => {
  const f = fixture(t);
  await f.entry(75);
  const [year, month, day] = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" })
    .format(new Date()).split("-");
  const date = `${day}-${month}-${year}`;
  f.trades[0].fltm = `${date} 09:20:00`;
  f.trades.push(
    { ...f.trades[0], norenordno: "ENTRY-B", flid: "FB", fltm: `${date} 09:21:00` },
    { ...f.trades[0], norenordno: "ENTRY-C", flid: "FC", fltm: `${date} 09:22:00` },
  );
  Object.assign(f.positions[0], { netqty: "225", daybuyqty: "225" });
  const originalStop = structuredClone(f.protection.stops.list(symbol));
  const writeCount = f.writes.length;

  const missingFill = f.trades.pop();
  const incomplete = await f.request("POST", "/lots/sync");
  assert.equal(incomplete.body.lots.length, 1);
  assert.equal(f.writes.length, writeCount);
  f.trades.push(missingFill);
  const result = await f.request("POST", "/lots/sync");
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.lots.map(lot => [lot.entryOrderId, lot.remainingQuantity]),
    [["1", 75], ["ENTRY-B", 75], ["ENTRY-C", 75]]);
  assert.deepEqual(result.body.lots.map(lot => lot.protectionEnabled), [true, false, false]);
  assert.deepEqual(f.protection.stops.list(symbol), originalStop);
  assert.equal(f.writes.length, writeCount);
  const repeated = await f.request("POST", "/lots/sync");
  assert.equal(repeated.body.lots.length, 3);
  assert.deepEqual(f.protection.stops.list(symbol), originalStop);
  assert.equal(f.writes.length, writeCount);
  f.trades.forEach((fill, index) => { fill.fltm = `01-12-2026 09:2${index}:00`; });
  f.trades.unshift(
    { ...f.trades[0], norenordno: "OLD-ENTRY", flid: "OLD-B", fltm: "01-12-2026 09:10:00" },
    { ...f.trades[0], norenordno: "OLD-EXIT", flid: "OLD-S", fltm: "01-12-2026 09:11:00", trantype: "S" },
  );
  Object.assign(f.positions[0], { daybuyqty: "300", daysellqty: "75" });
  await f.protection.ensureBrokerStops(f.positions[0], f.trades, f.orders);
  assert.deepEqual(f.protection.stops.list(symbol), originalStop);
  assert.equal(f.writes.length, writeCount);
  assert.equal(f.lots.listBySymbol(session.userid, symbol).some(lot => lot.entryOrderId === "OLD-ENTRY"), false);
  const recovered = f.lots.listBySymbol(session.userid, symbol).find(lot => lot.entryOrderId === "ENTRY-B");
  await assert.rejects(f.protection.configureLot(recovered, { stopLoss: 90 }), /settings require reconciliation/);
  assert.equal(f.writes.length, writeCount);
  f.orders.push({ ...bookPosition, norenordno: "ENTRY-B", trantype: "B", qty: "75",
    status: "COMPLETE", fillshares: "75" });
  await f.protection.onEntry({ symbol, orderId: "ENTRY-B", settings }, f.positions[0], f.trades, f.orders);
  assert.equal(f.writes.length, writeCount);
  assert.equal(f.lots.get(session.userid, recovered.lotId).protectionEnabled, false);
  const grouped = f.lots.listBySymbol(session.userid, symbol);
  assert.deepEqual(grouped.find(lot => lot.entryOrderId === "ENTRY-B").virtualTarget, 120);
  assert.equal(grouped.find(lot => lot.entryOrderId === "ENTRY-C").virtualTarget, null);
});

test("contract lots from one entry share a target-trailing SL-LMT group", async t => {
  const f = fixture(t);
  assert.equal(f.store.brokerStopsEnabled(session.userid, symbol), true);
  await f.entry(375, { stopPoints: 10, targetPoints: 20, targetTrailing: true, trailPoints: 10, monitor: "server" }, false);
  const stops = f.orders.filter(o => o.prctyp === "SL-LMT");
  assert.equal(stops.length, 1);
  assert.equal(new Set(stops.map(o => o.norenordno)).size, 1);
  assert.ok(stops.every(o => o.qty === "375" && o.trgprc === "90.00" && o.prc === "89.00"));
  assert.equal(f.protection.stops.get(symbol, null), null);
  assert.ok(f.protection.stops.list(symbol).every(row => row.groupId && row.state === "armed" && row.step === 10));
  assert.equal(f.store.get(symbol).mode, "target_trail");
  assert.equal((await f.internal("GET", "rules")).body.rules.length, 0);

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
  assert.equal(f.protection.stops.list(symbol).filter(row => row.trigger === 95).length, 0);
  assert.equal(f.protection.stops.list(symbol).length, 1);
  assert.equal(f.protection.stops.list(symbol)[0].trigger, 96);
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
  await f.entry(150, { stopPoints: 10, targetPoints: 20, targetTrailing: true, trailPoints: 10, monitor: "server" });
  assert.equal(f.protection.stops.list(symbol).length, 0);
  assert.equal(f.store.get(symbol).status, "reconciliation_required");
  const snapshot = await f.request("GET", "/risk/rules");
  assert.match(snapshot.body.reconciliation[0].message, /rejected.*Order rejected: insufficient margin/);
  await f.cycle();
  assert.equal(f.orders.length, 1, "never retry an unconfirmed protection batch automatically");
});

test("an HTTP 400 broker rejection is surfaced and not resubmitted after reconciliation", async t => {
  const f = fixture(t);
  const original = axios.post;
  let attempts = 0;
  axios.post = async (url, payload, ...rest) => {
    const data = JSON.parse(new URLSearchParams(payload).get("jData"));
    if (url.endsWith("/PlaceOrder") && data.prctyp === "SL-LMT") {
      attempts++;
      throw Object.assign(new Error("request failed"), {
        isAxiosError: true, code: "ERR_BAD_REQUEST",
        response: { status: 400, data: { stat: "Not_Ok", emsg: "Invalid input" } },
      });
    }
    return original(url, payload, ...rest);
  };
  await f.entry();
  assert.equal(f.protection.stops.list(symbol).length, 0);
  const snapshot = await f.request("GET", "/risk/rules");
  assert.match(snapshot.body.reconciliation[0].message, /rejected.*Invalid input/);
  await f.cycle();
  assert.equal(attempts, 1);
});

test("a definitely rejected stop permits one tracked emergency exit at fresh bid, reconciled through fills", async t => {
  const f = fixture(t);
  const original = axios.post;
  axios.post = async (url, payload, ...rest) => {
    const data = JSON.parse(new URLSearchParams(payload).get("jData"));
    if (url.endsWith("/PlaceOrder") && data.prctyp === "SL-LMT") {
      return { data: { stat: "Not_Ok", emsg: "Invalid input" } };
    }
    if (url.endsWith("/GetQuotes")) {
      return { data: depthQuote() };
    }
    return original(url, payload, ...rest);
  };
  await f.entry();
  const results = await Promise.all([
    f.request("POST", "/lots/exit", { symbol, all: true }),
    f.request("POST", "/lots/exit", { symbol, all: true }),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [202, 409]);
  assert.deepEqual([f.orders[1].prctyp, f.orders[1].trantype, f.orders[1].qty, f.orders[1].prc],
    ["LMT", "S", "150", "99.95"]);
  assert.equal((await f.request("POST", "/lots/exit", { symbol, all: true })).status, 409);
  assert.equal(f.orders.length, 2);
  await f.cycle();
  f.store.remove(symbol);
  f.store.clearReconciliationForSymbol(session.userid, symbol);
  await f.cycle();
  assert.equal(f.status().positions[symbol], "EXITING");
  Object.assign(f.orders[1], { status: "OPEN", fillshares: "75", prc: "99.90" });
  Object.assign(f.positions[0], { netqty: "75", daysellqty: "75" });
  f.trades.push({ ...bookPosition, norenordno: "2", flid: "F2", flqty: "75", flprc: "99.95",
    fltm: "01-12-2026 09:21:00", trantype: "S" });
  await f.cycle();
  assert.equal(f.lots.list(session.userid).reduce((sum, item) => sum + item.remainingQuantity, 0), 150,
    "mismatched order terms must not change the lot ledger");
  assert.equal(f.protection.stops.list(symbol)[0].state, "uncertain");
  assert.equal(f.status().positions[symbol], "ACTION REQUIRED");
  f.orders[1].prc = "99.95";
  await f.cycle();
  assert.equal(f.protection.stops.list(symbol)[0].state, "exiting");
  assert.equal(f.status().positions[symbol], "EXITING");
  assert.equal(f.lots.list(session.userid).reduce((sum, item) => sum + item.remainingQuantity, 0), 75);
  Object.assign(f.orders[1], { status: "COMPLETE", fillshares: "150" });
  Object.assign(f.positions[0], { netqty: "0", daysellqty: "150" });
  f.trades.push({ ...bookPosition, norenordno: "2", flid: "F3", flqty: "75", flprc: "99.95",
    fltm: "01-12-2026 09:22:00", trantype: "S" });
  await f.cycle();
  assert.equal(f.lots.list(session.userid).reduce((sum, item) => sum + item.remainingQuantity, 0), 0);
  assert.equal(f.protection.stops.list(symbol).length, 0);
});

test("rejected protection cannot trigger an emergency exit on invalid broker depth", async t => {
  const f = fixture(t);
  const original = axios.post;
  let quote = depthQuote();
  axios.post = async (url, payload, ...rest) => {
    const data = JSON.parse(new URLSearchParams(payload).get("jData"));
    if (url.endsWith("/PlaceOrder") && data.prctyp === "SL-LMT") {
      return { data: { stat: "Not_Ok", emsg: "Invalid input" } };
    }
    if (url.endsWith("/GetQuotes")) {
      return { data: quote };
    }
    return original(url, payload, ...rest);
  };
  await f.entry();
  for (const change of [
    { request_time: "09:00:00 01-01-2020" }, { bp1: "99.94" }, { bq1: "0" },
    { uc: "90" }, { token: "different" }, { ti: "0.1" },
  ]) {
    quote = { ...depthQuote(), ...change };
    const result = await f.request("POST", "/lots/exit", { symbol, all: true });
    assert.equal(result.status, 409);
    assert.match(result.body.message, /fresh matching broker depth/);
  }
  f.orders.push({ ...f.orders[0], norenordno: "other", status: "OPEN", fillshares: "0" });
  const conflict = await f.request("POST", "/lots/exit", { symbol, all: true });
  assert.equal(conflict.status, 409);
  assert.match(conflict.body.message, /active or unknown broker order/);
  assert.equal(f.writes.length, 1);
});

test("a rejected short stop permits an emergency buy at the verified ask", async t => {
  const f = fixture(t);
  const original = axios.post;
  axios.post = async (url, payload, ...rest) => {
    const data = JSON.parse(new URLSearchParams(payload).get("jData"));
    if (url.endsWith("/PlaceOrder") && data.prctyp === "SL-LMT") {
      return { data: { stat: "Not_Ok", emsg: "Invalid input" } };
    }
    if (url.endsWith("/GetQuotes")) return { data: depthQuote() };
    return original(url, payload, ...rest);
  };
  await f.entry(150, settings, true, "short");
  assert.equal((await f.request("POST", "/lots/exit", { symbol, all: true })).status, 202);
  assert.deepEqual([f.orders[1].prctyp, f.orders[1].trantype, f.orders[1].prc], ["LMT", "B", "100.05"]);
});

test("a definitely rejected stop permits an emergency exit for selected group lots", async t => {
  const f = fixture(t);
  const original = axios.post;
  axios.post = async (url, payload, ...rest) => {
    const data = JSON.parse(new URLSearchParams(payload).get("jData"));
    if (url.endsWith("/PlaceOrder") && data.prctyp === "SL-LMT") {
      return { data: { stat: "Not_Ok", emsg: "Invalid input" } };
    }
    if (url.endsWith("/GetQuotes")) return { data: depthQuote() };
    return original(url, payload, ...rest);
  };
  await f.entry();
  const [lot] = f.lots.list(session.userid);
  assert.equal((await f.request("POST", `/lots/${lot.lotId}/exit`, { lots: 1 })).status, 202);
  assert.deepEqual([f.orders[1].qty, f.orders[1].prc], ["75", "99.95"]);
  Object.assign(f.orders[1], { status: "COMPLETE", fillshares: "75" });
  Object.assign(f.positions[0], { netqty: "75", daysellqty: "75" });
  f.trades.push({ ...bookPosition, norenordno: "2", flid: "F2", flqty: "75", flprc: "99.95",
    fltm: "01-12-2026 09:21:00", trantype: "S" });
  await f.cycle();
  await f.cycle();
  assert.equal(f.lots.list(session.userid).reduce((sum, item) => sum + item.remainingQuantity, 0), 75);
  const remaining = f.lots.list(session.userid).find(item => item.remainingQuantity > 0);
  assert.equal((await f.request("POST", `/lots/${remaining.lotId}/exit`, {})).status, 202);
  assert.equal(f.orders[2].qty, "75");
});

test("an unattributed broker exit fill blocks an emergency exit", async t => {
  const f = fixture(t);
  const original = axios.post;
  axios.post = async (url, payload, ...rest) => {
    const data = JSON.parse(new URLSearchParams(payload).get("jData"));
    if (url.endsWith("/PlaceOrder") && data.prctyp === "SL-LMT") {
      return { data: { stat: "Not_Ok", emsg: "Invalid input" } };
    }
    return original(url, payload, ...rest);
  };
  await f.entry();
  const [lot] = f.lots.list(session.userid);
  f.lots.updateExitFill(session.userid, lot.lotId, 75, 99, "OPEN", "External fill");
  Object.assign(f.positions[0], { netqty: "75", daysellqty: "75" });
  f.orders.push({ ...f.orders[0], norenordno: "external", status: "COMPLETE", trantype: "S", qty: "75", fillshares: "75" });
  f.trades.push({ ...bookPosition, norenordno: "external", flid: "F2", flqty: "75", flprc: "99",
    fltm: "01-12-2026 09:21:00", trantype: "S" });
  const result = await f.request("POST", "/lots/exit", { symbol, all: true });
  assert.equal(result.status, 409);
  assert.match(result.body.message, /cannot be attributed/);
  assert.equal(f.writes.length, 1);
});

test("after a confirmed partial cancellation, a new emergency exit covers only the remaining quantity", async t => {
  const f = fixture(t);
  const original = axios.post;
  axios.post = async (url, payload, ...rest) => {
    const data = JSON.parse(new URLSearchParams(payload).get("jData"));
    if (url.endsWith("/PlaceOrder") && data.prctyp === "SL-LMT") {
      return { data: { stat: "Not_Ok", emsg: "Invalid input" } };
    }
    if (url.endsWith("/GetQuotes")) return { data: depthQuote() };
    return original(url, payload, ...rest);
  };
  await f.entry();
  assert.equal((await f.request("POST", "/lots/exit", { symbol, all: true })).status, 202);
  await f.cycle();
  Object.assign(f.orders[1], { status: "CANCELED", fillshares: "75" });
  Object.assign(f.positions[0], { netqty: "75", daysellqty: "75" });
  f.trades.push({ ...bookPosition, norenordno: "2", flid: "F2", flqty: "75", flprc: "99.95",
    fltm: "01-12-2026 09:21:00", trantype: "S" });
  await f.cycle();
  assert.equal(f.protection.stops.list(symbol).length, 0);
  assert.equal((await f.request("POST", "/lots/exit", { symbol, all: true })).status, 202);
  assert.equal(f.orders[2].qty, "75");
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

test("logs the retained stop identity when a reopened position has a different lifecycle", async t => {
  const f = fixture(t);
  await f.entry();
  const old = f.protection.stops.list(symbol)[0];
  Object.assign(f.positions[0], { daybuyqty: "300", daysellqty: "150" });
  f.trades.push(
    { ...bookPosition, norenordno: "EXIT", flid: "F2", flqty: "150", flprc: "105",
      fltm: "01-12-2026 09:21:00", trantype: "S" },
    { ...bookPosition, norenordno: "NEW", flid: "F3", flqty: "150", flprc: "100",
      fltm: "01-12-2026 09:22:00", trantype: "B" },
  );
  const lines: string[] = [];
  const original = console.log;
  console.log = line => lines.push(String(line));
  t.after(() => { console.log = original; });
  await assert.rejects(f.protection.load(symbol), /different position lifecycle/);
  const event = lines.map(line => JSON.parse(line)).find(item => item.event === "broker_stop_lifecycle_mismatch");
  assert.equal(event.stopId, old.id);
  assert.equal(event.state, "armed");
  assert.equal(event.hasOrderId, true);
  assert.equal(event.priorIdentityValid, true);
  assert.equal(event.sameInstrument, true);
  assert.equal(event.sameOpeningOrder, false);
  assert.equal(event.sameOpeningFill, false);
  assert.doesNotMatch(lines.join(" "), /mock-session|usersession/);
});

test("broker stops and lot-wise protection cannot be disabled", async t => {
  const f = fixture(t);
  assert.throws(() => f.store.setBrokerStopsEnabled(session.userid, symbol, false), /cannot be disabled/);
  assert.throws(() => f.store.setLotWise(session.userid, symbol, false), /cannot be disabled/);
  f.positions.push({ ...bookPosition });
  f.trades.push({ ...bookPosition, norenordno: "ENTRY", flid: "F1", flqty: "150", flprc: "100",
    fltm: "01-12-2026 09:20:00", trantype: "B" });
  assert.equal((await f.request("POST", `/risk/rules/${symbol}/default`, settings)).status, 200);
  await f.cycle();
  assert.equal(f.writes.filter(w => w.action === "PlaceOrder" && w.prctyp === "SL-LMT").length, 1);
  assert.ok(f.protection.stops.list(symbol).every(row => row.groupId && row.state === "armed"));
});

test("server target trailing is mandatory but its trail distance remains editable", async t => {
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
  assert.equal(f.protection.stops.list(symbol).length, 1);
  assert.ok(f.protection.stops.list(symbol).every(row => row.groupId && row.state === "armed"));
  const before = f.writes.length;
  const disabled = await f.request("PATCH", `/risk/rules/${symbol}`, { mode: "static", trailPoints: null });
  assert.equal(disabled.status, 400);
  assert.equal(f.writes.length, before, "a rejected edit must not change the broker order");
  const enabled = await f.request("PATCH", `/risk/rules/${symbol}`, { trailPoints: 7 });
  assert.equal(enabled.status, 200);
  assert.equal(f.writes.length, before);
  assert.ok(f.protection.stops.list(symbol).every(row => row.step === 7 && row.state === "armed"));
});

test("manual virtual protection and browser lot triggers are rejected", async t => {
  const f = fixture(t);
  await f.entry();
  const manual = await f.request("POST", `/risk/rules/${symbol}/manual`, {
    kind: "target", targetPoints: 10, monitor: "server",
  });
  assert.equal(manual.status, 409);
  await assert.rejects(f.request("POST", `/lots/${f.lots.listBySymbol(session.userid, symbol)[0].lotId}/trigger`, {
    reason: "Target", ltp: 120,
  }), /Unhandled POST/);
  const watched = (await f.internal("GET", "lots")).body.lots;
  assert.equal(watched.length, 1, "only the group target is monitored while the broker stop is active");
  assert.ok(watched[0].tsym.startsWith("@target:"));
  assert.equal(f.writes.filter(w => w.action === "PlaceOrder").length, 2);
});

test("server-side lot-wise protection cannot be disabled or switched to stop-loss trailing", async t => {
  const f = fixture(t);
  await f.entry();
  const disabled = await f.request("PUT", `/risk/lot-wise/${symbol}`, { enabled: false });
  assert.equal(disabled.status, 409);
  const stopTrailing = await f.request("PATCH", `/risk/rules/${symbol}`, { mode: "trailing_sl" });
  assert.equal(stopTrailing.status, 400);
  const remove = await f.request("DELETE", `/risk/rules/${symbol}`);
  assert.equal(remove.status, 409);
  assert.equal(f.protection.stops.list(symbol).length, 1);
});

test("external cancellation is visible and a level edit explicitly re-arms the whole group", async t => {
  const f = fixture(t);
  await f.entry();
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  const [stop] = f.protection.stops.list(symbol);
  assert.equal(stop.quantity, 150);
  assert.equal(stop.groupId, lot.entryOrderId);
  f.orders.find(o => o.norenordno === stop.orderId).status = "CANCELLED";
  await f.cycle();
  assert.equal(f.protection.stops.list(symbol).length, 0);
  assert.equal(f.lots.get(session.userid, lot.lotId).stopLoss, 90);
  const edit = await f.request("PATCH", `/lots/${lot.lotId}/protection`, { stopLoss: 91 });
  assert.equal(edit.status, 200);
  assert.equal(f.protection.stops.list(symbol).length, 1);
  assert.equal(f.protection.stops.list(symbol)[0].state, "placing");
  await f.cycle();
  assert.deepEqual(
    [f.protection.stops.list(symbol)[0].state, f.protection.stops.list(symbol)[0].trigger,
      f.protection.stops.list(symbol)[0].quantity],
    ["armed", 91, 150]
  );
});

test("exiting a displayed group converts its single SL-LMT and closes every member lot", async t => {
  const f = fixture(t);
  await f.entry();
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  const [stop] = f.protection.stops.list(symbol);
  const order = f.orders.find(o => o.norenordno === stop.orderId);
  assert.equal((await f.request("POST", `/lots/${lot.lotId}/exit`)).status, 202);
  assert.deepEqual([order.prctyp, order.qty, order.trantype], ["LMT", "150", "S"]);
  assert.equal(f.orders.length, 2, "manual group exits modify the existing stop, without a second sell");
  Object.assign(order, { status: "COMPLETE", fillshares: "150" });
  Object.assign(f.positions[0], { netqty: "0", daysellqty: "150" });
  f.trades.push({ ...bookPosition, norenordno: order.norenordno, flid: "F2", flqty: "150", flprc: "105",
    fltm: "01-12-2026 09:25:00", trantype: "S" });
  await f.cycle();
  await f.cycle();
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(item => item.remainingQuantity), [0, 0]);
  assert.equal(f.orders.length, 2);
});

test("partial group exit confirms reduced broker protection before submitting and allocates fills to group lots", async t => {
  const f = fixture(t);
  await f.entry(375);
  const [lot] = f.lots.listBySymbol(session.userid, symbol);
  const [stop] = f.protection.stops.list(symbol);
  const order = f.orders.find(o => o.norenordno === stop.orderId);
  const before = f.writes.length;
  assert.equal((await f.request("POST", `/lots/${lot.lotId}/exit`, { lots: 6 })).status, 400);
  assert.equal(f.writes.length, before);
  assert.equal((await f.request("POST", `/lots/${lot.lotId}/exit`, { lots: 2 })).status, 202);
  assert.deepEqual([order.prctyp, order.qty], ["SL-LMT", "225"]);
  assert.equal(f.orders.length, 2, "a broker acknowledgement alone does not submit the exit");
  await f.cycle();
  await f.cycle();
  const child = f.orders.find(o => o.norenordno !== stop.orderId && o.prctyp === "LMT" && o.trantype === "S");
  assert.ok(child, "the exit is submitted after the reduced protection is observed");
  assert.equal(child.qty, "150");
  Object.assign(child, { status: "COMPLETE", fillshares: "150", avgprc: "105" });
  Object.assign(f.positions[0], { netqty: "225", daysellqty: "150" });
  f.trades.push({ ...bookPosition, norenordno: child.norenordno, flid: "F2", flqty: "150", flprc: "105",
    fltm: "01-12-2026 09:25:00", trantype: "S" });
  await f.cycle();
  await f.cycle();
  assert.equal(f.lots.listBySymbol(session.userid, symbol).reduce((sum, item) => sum + item.remainingQuantity, 0), 225);
  assert.equal(f.lots.listBySymbol(session.userid, symbol).filter(item => item.remainingQuantity === 0).length, 2);
});

test("Close All exits one grouped stop and never resubmits an in-progress exit", async t => {
  const f = fixture(t);
  await f.entry();
  const response = await f.request("POST", "/lots/exit", { symbol, all: true });
  assert.equal(response.status, 202);
  assert.equal(response.body.submitted, 1);
  assert.deepEqual(f.writes.filter(w => w.action === "ModifyOrder").map(w => w.norenordno), ["2"]);
  assert.equal((await f.request("POST", "/lots/exit", { symbol, all: true })).status, 409);
  assert.deepEqual(f.writes.filter(w => w.action === "ModifyOrder").map(w => w.norenordno), ["2"]);
  assert.equal(f.orders.length, 2);
});

test("SL-LMT protection cannot be disabled", async t => {
  const f = fixture(t);
  await f.entry();
  const res = await f.request("PUT", `/risk/broker-stop/${symbol}`, { enabled: false });
  assert.equal(res.status, 409);
  assert.equal(f.protection.stops.list(symbol).length, 1);
  assert.equal(f.store.get(symbol).mode, "target_trail");
  assert.equal(f.protection.stops.list(symbol)[0].state, "armed");
});

test("confirmed grouped-stop fills close every member lot; Close All cannot sell them again", async t => {
  const f = fixture(t);
  await f.entry();
  for (const order of f.orders.slice(1)) Object.assign(order, { status: "COMPLETE", fillshares: "150" });
  Object.assign(f.positions[0], { netqty: "0", daysellqty: "150" });
  for (const order of f.orders.slice(1)) f.trades.push({ ...bookPosition, norenordno: order.norenordno,
    flid: `F${order.norenordno}`, flqty: "150", flprc: "89.50", fltm: "01-12-2026 09:25:00", trantype: "S" });
  await f.cycle();
  assert.equal(f.protection.stops.get(symbol, null), null);
  assert.equal(f.store.get(symbol).status, "closed");
  assert.deepEqual(f.lots.listBySymbol(session.userid, symbol).map(l => [l.remainingQuantity, l.exitAveragePrice]),
    [[0, 89.5], [0, 89.5]]);
  assert.equal((await f.request("POST", "/lots/exit", { symbol, all: true })).status, 409);
  assert.equal(f.orders.length, 2);
});

test("an external full exit cancels the one grouped orphan stop instead of placing another sell", async t => {
  const f = fixture(t);
  await f.entry();
  Object.assign(f.positions[0], { netqty: "0", daysellqty: "150" });
  f.orders.push({ ...f.orders[0], trantype: "S", norenordno: "external", fillshares: "150" });
  f.trades.push({ ...bookPosition, norenordno: "external", flid: "F2", flqty: "150", flprc: "106",
    fltm: "01-12-2026 09:25:00", trantype: "S" });
  await f.cycle();
  assert.equal(f.writes.at(-1).action, "CancelOrder");
  assert.deepEqual(f.writes.filter(w => w.action === "CancelOrder").map(w => w.norenordno), ["2"]);
  await f.cycle();
  assert.equal(f.protection.stops.get(symbol, null), null);
});
