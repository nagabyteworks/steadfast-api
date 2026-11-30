import * as assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Request, RequestHandler, Response } from "express";
import axios from "./helpers/axios.js";
import { createFlattradeRouter } from "../src/routes/flattrade.js";
import { createLotLedger } from "../src/stores/lotLedger.js";
import { planLotSync } from "../src/domain/lotSync.js";

const tsym = "NIFTY01DEC26C26150";
const position = { tsym, exch: "NFO", prd: "M", netqty: "150", netavgprc: "100", ls: "75", lp: "100" };
const trades = [{ tsym, exch: "NFO", prd: "M", trantype: "B", norenordno: "A1", flqty: "150", flprc: "100", fltm: "01-12-2026 09:15:00" }];

function dispatch(router: RequestHandler, method: string, url: string, body: Record<string, any> = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      set() { return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); },
    };
    router({ method, url, headers: {}, query: {}, body } as unknown as Request, res as unknown as Response,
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
    { stopLoss: 90 })).status, 200);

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
