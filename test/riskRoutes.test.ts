import * as assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Request, RequestHandler, Response } from "express";
import axios from "./helpers/axios.js";
import { createRiskStore } from "../src/stores/riskStore.js";
import { createRiskRouter } from "../src/routes/risk.js";

const rule = {
  tsym: "NIFTYCE", instrument: "NFO|123", side: "long", entry: 150,
  mode: "target_trail", slPrice: 140, slPoints: 10, targetPrice: 170,
  trailPoints: 10, monitor: "server",
};
const mandatoryDefaults = {
  stopPoints: 10, targetPoints: 20, targetTrailing: true,
  trailingStop: false, trailPoints: 10, monitor: "server",
};

function dispatch(router: RequestHandler, method, url, body = {}, headers = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = { method, url, body, headers };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      set() { return this; },
      json(value) { resolve({ status: this.statusCode, body: value }); },
    };
    router(req as Request, res as unknown as Response,
      error => reject(error || new Error(`Unhandled ${method} ${url}`)));
  });
}

function setup(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "steadfast-risk-routes-"));
  const store = createRiskStore(directory);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const router = createRiskRouter({
    store, internalToken: "test-token", getSession: () => ({ usersession: "test", userid: "test" }),
    tradingEnabled: () => true, ...options,
  });
  return { router, store };
}
const internal = { "x-steadfast-internal-token": "test-token" };

test("default rules require server target trailing with both SL and virtual target", async t => {
  const { router, store } = setup(t, { tradingDay: () => "2026-11-26" });
  const originalPost = axios.post;
  t.after(() => { axios.post = originalPost; });
  axios.post = async url => {
    if (url.endsWith("/PositionBook")) return { data: [{
      tsym: "NIFTYCE", exch: "NFO", prd: "M", token: "123", netqty: "75",
      daybuyqty: "75", daysellqty: "0", cfbuyqty: "0", cfsellqty: "0",
    }] };
    if (url.endsWith("/TradeBook")) return { data: [{
      tsym: "NIFTYCE", exch: "NFO", prd: "M", norenordno: "1", flid: "1",
      trantype: "B", flqty: "75", flprc: "150", fltm: "26-11-2026 09:25:00",
    }] };
    throw new Error(`Unexpected broker request: ${url}`);
  };

  const saved = await dispatch(router, "POST", "/rules/NIFTYCE/default", mandatoryDefaults);
  assert.equal(saved.status, 200);
  assert.deepEqual(
    [saved.body.mode, saved.body.monitor, saved.body.slPrice, saved.body.targetPrice, saved.body.trailPoints],
    ["target_trail", "server", 140, 170, 10]
  );
  assert.equal(store.get("NIFTYCE").status, "armed");
});

test("defaults reject missing targets, client monitoring, and stop-loss trailing", async t => {
  const { router, store } = setup(t);
  const invalid = [
    { ...mandatoryDefaults, targetTrailing: false },
    { ...mandatoryDefaults, trailingStop: true },
    { ...mandatoryDefaults, monitor: "ui" },
    { ...mandatoryDefaults, targetPoints: null },
    { ...mandatoryDefaults, trailPoints: null },
  ];
  for (const settings of invalid) {
    const result = await dispatch(router, "POST", "/rules/NIFTYCE/default", settings);
    assert.equal(result.status, 400);
  }
  assert.equal(store.get("NIFTYCE"), null);
});

test("mandatory server protection cannot be removed or changed to a legacy mode", async t => {
  const { router, store } = setup(t);
  store.save(rule);

  assert.equal((await dispatch(router, "PUT", "/rules/NIFTYCE", rule)).status, 409);
  assert.equal((await dispatch(router, "PATCH", "/rules/NIFTYCE", { mode: "static" })).status, 400);
  assert.equal((await dispatch(router, "PATCH", "/rules/NIFTYCE", { monitor: "ui" })).status, 400);
  assert.equal((await dispatch(router, "PATCH", "/rules/NIFTYCE", { slPrice: null })).status, 400);
  assert.equal((await dispatch(router, "PATCH", "/rules/NIFTYCE", { targetPrice: null })).status, 400);
  assert.equal((await dispatch(router, "PATCH", "/rules/NIFTYCE", { trailPoints: null })).status, 400);
  assert.equal((await dispatch(router, "DELETE", "/rules/NIFTYCE")).status, 409);
  assert.equal(store.get("NIFTYCE").status, "armed");
});

test("browser virtual exits are disabled and only authenticated server progress can update a rule", async t => {
  const { router, store } = setup(t);
  store.save(rule);

  const browser = await dispatch(router, "POST", "/trigger", {
    tsym: "NIFTYCE", rev: 1, reason: "Stop-loss", ltp: 140,
  });
  assert.equal(browser.status, 409);
  const legacyServer = await dispatch(router, "POST", "/internal/trigger", {
    tsym: "NIFTYCE", rev: 1, reason: "Stop-loss", ltp: 140,
  }, internal);
  assert.equal(legacyServer.status, 409);

  const unauthorized = await dispatch(router, "POST", "/internal/progress", {
    tsym: "NIFTYCE", rev: 1, slPrice: 150, targetPrice: 180,
  });
  assert.equal(unauthorized.status, 403);
  const progress = await dispatch(router, "POST", "/internal/progress", {
    tsym: "NIFTYCE", rev: 1, slPrice: 150, targetPrice: 180,
  }, internal);
  assert.deepEqual(progress.body, { applied: true });
  assert.deepEqual([store.get("NIFTYCE").slPrice, store.get("NIFTYCE").targetPrice], [150, 180]);
});
