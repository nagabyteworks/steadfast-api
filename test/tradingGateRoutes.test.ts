import * as assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Request, RequestHandler, Response } from "express";
import axios from "./helpers/axios.js";
import { createFlattradeRouter } from "../src/routes/flattrade.js";
import { createShoonyaRouter } from "../src/routes/shoonya.js";
import { createSessionStore } from "../src/stores/sessionStore.js";
import { createRiskStore } from "../src/stores/riskStore.js";
import { createLotLedger } from "../src/stores/lotLedger.js";
import { createTrailingProtection } from "../src/services/trailingProtection.js";

type Router = RequestHandler;

type DispatchResult = {
  status: number;
  body: Record<string, any>;
  headers: Record<string, any>;
};

const internalToken = "a".repeat(32);
const credentials = {
  flattrade: { usersession: "fake-session", userid: "fake-user" },
  shoonya: { usersession: "fake-session", userid: "fake-user" },
};
const routers = {
  flattrade: createFlattradeRouter(credentials, internalToken),
  shoonya: createShoonyaRouter(credentials, internalToken),
};

function dispatch(
  router: Router,
  method: string,
  url: string,
  query: Record<string, string> = {},
  headers: Record<string, string> = {},
  body: Record<string, any> = { norenordno: "mock-order", uid: "mock-user" }
): Promise<DispatchResult> {
  return new Promise<DispatchResult>((resolve, reject) => {
    const req = {
      method,
      url,
      headers: { authorization: "Bearer mock-token", ...headers },
      query,
      body,
    };
    const res = {
      statusCode: 200,
      headers: {},
      status(code) {
        this.statusCode = code;
        return this;
      },
      set(name, value) {
        this.headers[name] = value;
        return this;
      },
      json(body) {
        resolve({ status: this.statusCode, body, headers: this.headers });
      },
    };
    router(req as Request, res as unknown as Response, (error) => {
      if (error) reject(error);
      else reject(new Error(`No route handled ${method} ${url}`));
    });
  });
}

test("lot routes register with the production stores and retain trading gates", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "steadfast-lot-routes-"));
  const originalFlag = process.env.TRADING_ENABLED;
  const riskStore = createRiskStore(directory);
  const lotLedger = createLotLedger(directory);
  t.after(() => {
    if (originalFlag === undefined) delete process.env.TRADING_ENABLED;
    else process.env.TRADING_ENABLED = originalFlag;
    riskStore.close();
    lotLedger.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  process.env.TRADING_ENABLED = "false";
  const managed = createFlattradeRouter(credentials, internalToken, async () => {}, undefined,
    null, "production", true, riskStore, null, lotLedger);
  assert.equal((await dispatch(managed, "POST", "/lots/test/exit")).status, 403);
  assert.equal((await dispatch(managed, "POST", "/exitOrder")).status, 403);
  assert.equal((await dispatch(managed, "POST", "/stopOrder")).status, 403);
  await assert.rejects(dispatch(managed, "POST", "/lots/test/trigger"), /No route handled/);
  process.env.TRADING_ENABLED = "true";
  const legacy = createFlattradeRouter(credentials, internalToken, async () => {}, undefined,
    null, "development", false, null, null, lotLedger);
  assert.equal((await dispatch(legacy, "POST", "/lots/test/exit")).status, 403);
  assert.equal((await dispatch(legacy, "POST", "/exitOrder")).status, 403);
  assert.equal((await dispatch(legacy, "POST", "/stopOrder")).status, 403);
  await assert.rejects(dispatch(legacy, "POST", "/lots/test/trigger"), /No route handled/);
});

test("position and trade-book refresh failures suspend active risk rules", async (t) => {
  const originalPost = axios.post;
  t.after(() => { axios.post = originalPost; });
  const reasons = [];
  const riskStore = { suspendAll: (_account, reason) => reasons.push(reason) };
  const router = createFlattradeRouter(credentials, internalToken, async () => {}, undefined,
    null, "production", true, riskStore);
  axios.post = async () => { throw Object.assign(new Error("timeout"), { code: "ECONNABORTED" }); };
  assert.equal((await dispatch(router, "GET", "/positions")).status, 502);
  assert.match(reasons[0], /timed out/);
  axios.post = async (url) => ({ data: url.endsWith("/TradeBook") ? [] : [{ tsym: "TEST" }] });
  assert.equal((await dispatch(router, "GET", "/getOrdersAndTrades")).status, 200);
  assert.match(reasons[1], /trade book.*empty/);
});

test("production uses a server-managed Flattrade session and blocks browser credentials and trading", async (t) => {
  const originalEnv = { ...process.env };
  const originalPost = axios.post;
  t.after(() => {
    axios.post = originalPost;
    for (const key of ["NODE_ENV", "TRADING_ENABLED", "FLATTRADE_API_KEY", "FLATTRADE_API_SECRET", "FLATTRADE_CLIENT_ID"]) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });
  Object.assign(process.env, {
    NODE_ENV: "production",
    TRADING_ENABLED: "false",
    FLATTRADE_API_KEY: "fake-key",
    FLATTRADE_API_SECRET: "fake-secret",
    FLATTRADE_CLIENT_ID: "server-user",
  });
  const sessions = { flattrade: { usersession: "", userid: "" } };
  let restarts = 0;
  const router = createFlattradeRouter(sessions, internalToken, async () => { restarts++; });
  const calls = [];
  axios.post = async (url, body) => {
    calls.push({ url, body });
    return url.includes("/apitoken")
      ? { data: { token: "server-session", status: "Ok", client: "server-user" } }
      : { data: { stat: "Ok" } };
  };

  const account = await dispatch(router, "GET", "/account");
  assert.deepEqual(account.body, { configured: true, clientId: "server-user", hasSession: false });
  await assert.rejects(dispatch(router, "GET", "/test"), /No route handled/);
  const invalid = await dispatch(router, "POST", "/generateToken", {}, {}, { request_code: "" });
  assert.equal(invalid.status, 400);
  const login = await dispatch(router, "POST", "/generateToken", {}, {}, { request_code: "fake-code" });
  assert.deepEqual(login.body, { connected: true });
  assert.deepEqual(sessions.flattrade, { usersession: "server-session", userid: "server-user" });
  assert.equal(restarts, 1);
  assert.equal(calls[0].body.api_key, "fake-key");
  assert.equal(calls[0].body.request_code, "fake-code");
  assert.equal(calls[0].body.api_secret, createHash("sha256").update("fake-keyfake-codefake-secret").digest("hex"));

  const denied = await dispatch(router, "POST", "/setCredentials");
  assert.equal(denied.status, 403);
  const positions = await dispatch(router, "GET", "/positions", {
    FLATTRADE_API_TOKEN: "injected-token",
    FLATTRADE_CLIENT_ID: "injected-user",
  });
  assert.equal(positions.status, 200);
  assert.equal(calls[1].url, "https://piconnect.flattrade.in/PiConnectAPI/PositionBook");
  assert.match(calls[1].body, /server-session/);
  assert.match(calls[1].body, /server-user/);
  assert.doesNotMatch(calls[1].body, /injected/);
  const order = await dispatch(router, "POST", "/placeOrder");
  assert.equal(order.status, 403);
  assert.equal(calls.length, 2);

  axios.post = async () => ({ data: { token: "other-session", stat: "Ok", client: "other-user" } });
  const wrongAccount = await dispatch(router, "POST", "/generateToken", {}, {}, { request_code: "fake-code" });
  assert.equal(wrongAccount.status, 502);
  assert.deepEqual(sessions.flattrade, { usersession: "", userid: "" });

  let finishExchange;
  axios.post = () => new Promise((resolve) => { finishExchange = resolve; });
  const firstLogin = dispatch(router, "POST", "/generateToken", {}, {}, { request_code: "first" });
  const duplicate = await dispatch(router, "POST", "/generateToken", {}, {}, { request_code: "second" });
  assert.equal(duplicate.status, 409);
  finishExchange({ data: { token: "new-session", stat: "Ok", client: "server-user" } });
  assert.equal((await firstLogin).status, 200);
});

test("development server-managed Flattrade uses .env credentials and live order limits", async (t) => {
  const originalEnv = { ...process.env };
  const originalPost = axios.post;
  t.after(() => {
    axios.post = originalPost;
    for (const key of ["TRADING_ENABLED", "FLATTRADE_API_KEY", "FLATTRADE_API_SECRET", "FLATTRADE_CLIENT_ID"]) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });
  Object.assign(process.env, {
    TRADING_ENABLED: "true",
    FLATTRADE_API_KEY: "local-key",
    FLATTRADE_API_SECRET: "local-secret",
    FLATTRADE_CLIENT_ID: "local-user",
  });
  const sessions = { flattrade: { usersession: "", userid: "" } };
  const calls = [];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "steadfast-dev-managed-entry-"));
  const riskStore = createRiskStore(directory);
  const lotLedger = createLotLedger(directory);
  t.after(() => {
    riskStore.close();
    lotLedger.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const protection = createTrailingProtection({
    store: riskStore, lots: lotLedger, account: "local-user", getSession: () => sessions.flattrade,
  });
  const router = createFlattradeRouter(
    sessions,
    internalToken,
    async () => {},
    async () => 50,
    null,
    "development",
    true,
    riskStore,
    null,
    lotLedger,
    undefined,
    protection
  );
  axios.post = async (url, body) => {
    calls.push({ url, body });
    return url.includes("/apitoken")
      ? { data: { token: "local-session", status: "Ok", client: "local-user" } }
      : { data: { stat: "Ok", norenordno: "mock-order" } };
  };

  const account = await dispatch(router, "GET", "/account");
  assert.deepEqual(account.body, { configured: true, clientId: "local-user", hasSession: false });
  const login = await dispatch(router, "POST", "/generateToken", {}, {}, { request_code: "local-code" });
  assert.equal(login.status, 200);
  assert.deepEqual(sessions.flattrade, { usersession: "local-session", userid: "local-user" });
  assert.equal(calls[0].body.api_key, "local-key");

  const deniedCredentials = await dispatch(router, "POST", "/setCredentials");
  assert.equal(deniedCredentials.status, 403);
  const orderData = {
    uid: "attacker-user",
    actid: "attacker-user",
    exch: "NFO",
    tsym: "TEST CE",
    qty: "50",
    prc: "0",
    prd: "M",
    trantype: "B",
    prctyp: "MKT",
    ret: "DAY",
    ordersource: "API",
  };
  const protectionHeader = { "x-steadfast-target-trail": JSON.stringify({
    stopPoints: 10, targetPoints: 20, targetTrailing: true, trailPoints: 10,
    trailingStop: false, monitor: "server",
  }) };
  const order = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, orderData);
  assert.equal(order.status, 200);
  assert.match(calls[1].body, /"uid":"local-user"/);
  assert.doesNotMatch(calls[1].body, /attacker-user/);

  const tooLarge = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, { ...orderData, qty: "51" });
  assert.equal(tooLarge.status, 400);
  assert.equal(calls.length, 2);
});

test("broker credential endpoints require the internal token", async () => {
  for (const router of Object.values(routers)) {
    const denied = await dispatch(router, "GET", "/websocketData");
    assert.equal(denied.status, 403);
    assert.equal(denied.body.usersession, undefined);
    const allowed = await dispatch(router, "GET", "/websocketData", {}, {
      "x-steadfast-internal-token": internalToken,
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.usersession, "fake-session");
    assert.equal(allowed.headers["Cache-Control"], "no-store");
  }
});

test("disabled trading blocks order routes and arbitrary broker proxies without outbound requests", async (t) => {
  const originalFlag = process.env.TRADING_ENABLED;
  const originalPost = axios.post;
  t.after(() => {
    axios.post = originalPost;
    if (originalFlag === undefined) delete process.env.TRADING_ENABLED;
    else process.env.TRADING_ENABLED = originalFlag;
  });
  delete process.env.TRADING_ENABLED;
  axios.post = () => {
    throw new Error("Unexpected broker request");
  };

  for (const [broker, router] of Object.entries(routers)) {
    for (const url of ["/placeOrder", "/cancelOrder", `/${broker}Api/any/path`]) {
      const response = await dispatch(router, "POST", url);
      assert.equal(response.status, 403, `${broker} ${url}`);
      assert.match(response.body.message, /Trading is disabled/);
    }
  }
  const readOnly = await dispatch(routers.flattrade, "GET", "/test");
  assert.equal(readOnly.status, 200);
});

test("enabled legacy order routes remain available only for Shoonya", async (t) => {
  const originalFlag = process.env.TRADING_ENABLED;
  const originalPost = axios.post;
  const calls = [];
  t.after(() => {
    axios.post = originalPost;
    if (originalFlag === undefined) delete process.env.TRADING_ENABLED;
    else process.env.TRADING_ENABLED = originalFlag;
  });
  process.env.TRADING_ENABLED = "true";
  axios.post = async (url) => {
    calls.push(url);
    return { data: { stat: "Ok" } };
  };

  for (const url of ["/placeOrder", "/cancelOrder"]) {
    const response = await dispatch(routers.shoonya, "POST", url, {
      SHOONYA_API_TOKEN: "mock-token",
    });
    assert.equal(response.status, 200, `Shoonya ${url}`);
    assert.deepEqual(response.body, { stat: "Ok" });
  }
  for (const url of ["/placeOrder", "/cancelOrder"]) {
    const response = await dispatch(routers.flattrade, "POST", url, {
      FLATTRADE_API_TOKEN: "mock-token",
    });
    assert.equal(response.status, 403, `Flattrade ${url}`);
    assert.match(response.body.message, /requires credentials configured/);
  }
  assert.equal(calls.length, 2);
});

test("production Flattrade accepts only NFO and BFO orders of 1 to 10 whole lots", async (t) => {
  const originalEnv = { ...process.env };
  const originalPost = axios.post;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "steadfast-production-managed-entry-"));
  const riskStore = createRiskStore(directory);
  const lotLedger = createLotLedger(directory);
  t.after(() => {
    axios.post = originalPost;
    riskStore.close();
    lotLedger.close();
    fs.rmSync(directory, { recursive: true, force: true });
    for (const key of ["NODE_ENV", "TRADING_ENABLED"]) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });
  process.env.NODE_ENV = "production";
  process.env.TRADING_ENABLED = "true";

  const sessions = { flattrade: { usersession: "server-session", userid: "server-user" } };
  const protection = createTrailingProtection({
    store: riskStore, lots: lotLedger, account: "server-user", getSession: () => sessions.flattrade,
  });
  const router = createFlattradeRouter(
    sessions,
    internalToken,
    undefined,
    async (tradingSymbol) => ["NIFTY-TEST-CE", "TEST&+ CE"].includes(tradingSymbol) ? 50 : null,
    null,
    "production",
    true,
    riskStore,
    null,
    lotLedger,
    undefined,
    protection
  );
  const calls = [];
  let orderSequence = 0;
  axios.post = async (url, body) => {
    calls.push({ url, body });
    return { data: { stat: "Ok", norenordno: `mock-order-${++orderSequence}` } };
  };

  const baseOrder = {
    exch: "NFO", tsym: "NIFTY-TEST-CE", qty: "50", uid: "injected-user",
    prctyp: "MKT", prc: "0", trantype: "B", prd: "M", ret: "DAY",
  };
  const protectionHeader = { "x-steadfast-target-trail": JSON.stringify({
    stopPoints: 10, targetPoints: 20, targetTrailing: true, trailPoints: 10,
    trailingStop: false, monitor: "server",
  }) };
  const tooLarge = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, { ...baseOrder, qty: "550" });
  assert.equal(tooLarge.status, 400);
  assert.equal(calls.length, 0);

  const partialLot = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, { ...baseOrder, qty: "75" });
  assert.equal(partialLot.status, 400);
  assert.equal(calls.length, 0);

  const multiLot = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, { ...baseOrder, qty: "500" });
  assert.equal(multiLot.status, 200);
  calls.length = 0;

  const wrongExchange = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, { ...baseOrder, exch: "MCX" });
  assert.equal(wrongExchange.status, 403);
  assert.equal(calls.length, 0);

  const unknownContract = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, { ...baseOrder, tsym: "UNKNOWN" });
  assert.equal(unknownContract.status, 400);
  assert.equal(calls.length, 0);

  for (const extraFields of [
    { tsym2: "OTHER", qty2: "100" },
    { tsym3: "OTHER", qty3: "100" },
    { prctyp: "2L" },
    { ordersource: "API&jData=other" },
  ]) {
    const rejected = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, { ...baseOrder, ...extraFields });
    assert.equal(rejected.status, 400);
    assert.equal(calls.length, 0);
  }

  const accepted = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, baseOrder);
  assert.equal(accepted.status, 200);
  assert.equal(calls.length, 1);
  assert.match(calls[0].body, /server-session/);
  assert.match(calls[0].body, /server-user/);
  assert.doesNotMatch(calls[0].body, /injected-user/);
  const [data, key] = calls[0].body.split("&jKey=");
  assert.equal(key, "server-session");
  const { remarks, ...sentOrder } = JSON.parse(data.slice("jData=".length));
  assert.match(remarks, /^ste/);
  assert.deepEqual(sentOrder, { ...baseOrder, uid: "server-user", actid: "server-user" });

  const specialSymbol = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, { ...baseOrder, tsym: "TEST&+ CE" });
  assert.equal(specialSymbol.status, 200);
  const [specialData, specialKey] = calls[1].body.split("&jKey=");
  assert.equal(specialKey, "server-session");
  assert.equal(JSON.parse(specialData.slice("jData=".length)).tsym, "TEST%26%2B+CE");

  axios.post = async () => {
    throw {
      response: { status: 400, data: { stat: "Not_Ok", emsg: "Rejected: insufficient funds" } },
    };
  };
  const rejected = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, baseOrder);
  assert.equal(rejected.status, 502);
  assert.equal(rejected.body.message, "Flattrade rejected the order: Rejected: insufficient funds");

  axios.post = async () => {
    throw { response: { status: 400, data: { stat: "Not_Ok", emsg: "Invalid server-session" } } };
  };
  const redacted = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, baseOrder);
  assert.doesNotMatch(redacted.body.message, /server-session/);

  axios.post = async () => { throw new Error("network failure"); };
  const uncertain = await dispatch(router, "POST", "/placeOrder", {}, protectionHeader, baseOrder);
  assert.match(uncertain.body.message, /uncertain.*automatic reconciliation/i);
});

test("production login persists the session for a recreated router", async (t) => {
  const originalEnv = { ...process.env };
  const originalPost = axios.post;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "steadfast-route-session-"));
  let store;
  t.after(() => {
    if (store) store.close();
    fs.rmSync(directory, { recursive: true, force: true });
    axios.post = originalPost;
    for (const key of ["NODE_ENV", "FLATTRADE_API_KEY", "FLATTRADE_API_SECRET", "FLATTRADE_CLIENT_ID"]) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });
  Object.assign(process.env, {
    NODE_ENV: "production",
    FLATTRADE_API_KEY: "fake-key",
    FLATTRADE_API_SECRET: "fake-secret",
    FLATTRADE_CLIENT_ID: "server-user",
  });
  axios.post = async () => ({ data: { status: "Ok", client: "server-user", token: "server-session" } });
  store = createSessionStore(directory, "server-user");
  let router = createFlattradeRouter({ flattrade: { usersession: "", userid: "" }, shoonya: { usersession: "", userid: "" } }, internalToken, async () => {}, undefined, store);
  assert.equal((await dispatch(router, "POST", "/generateToken", {}, {}, { request_code: "fake-code" })).status, 200);
  store.close();
  store = createSessionStore(directory, "server-user");
  router = createFlattradeRouter({ flattrade: { usersession: "", userid: "" }, shoonya: { usersession: "", userid: "" } }, internalToken, async () => {}, undefined, store);
  assert.equal((await dispatch(router, "GET", "/account")).body.hasSession, true);
  const credentials = await dispatch(router, "GET", "/websocketData", {}, { "x-steadfast-internal-token": internalToken });
  assert.deepEqual(credentials.body, { usersession: "server-session", userid: "server-user" });
});
