import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import axios, { AxiosError } from "axios";
import express from "express";
import { errorDetails, installOutboundDiagnostics, requestDiagnostics } from "../src/services/diagnostics.js";

test("broker details preserve allowlisted error text but exclude untrusted values", () => {
  const details = message => errorDetails({ response: { data: { stat: "Not_Ok", emsg: message } } });
  assert.equal(details("Invalid Input : Missing uid or actid or prd.").brokerMessage,
    "Invalid Input : Missing uid or actid or prd.");
  assert.equal(details("Invalid trigger price").brokerMessage, "Invalid trigger price");
  assert.equal(details("Invalid trigger price secret-token").brokerMessage, null);
  assert.equal(details("Invalid price 12345").brokerMessage, null);
  assert.equal(details("Invalid price\nsecret").brokerMessage, null);
  assert.equal(details("Invalid prctyp: secret-token; trgprc=12345").brokerMessageFields, "prctyp,trgprc");
  assert.equal(details("Invalid uidsecret").brokerMessageFields, null);
});

test("request diagnostics log safe failure messages and omit untrusted values", async t => {
  const lines: string[] = [];
  const original = console.log;
  console.log = line => lines.push(String(line));
  t.after(() => { console.log = original; });
  const client = axios.create();
  const uninstall = installOutboundDiagnostics(client);
  t.after(uninstall);
  client.defaults.adapter = async config => ({
    config, status: 200, statusText: "OK", headers: {}, data: { stat: "Ok" },
  });
  const app = express();
  app.use(requestDiagnostics, express.json());
  app.post("/flattrade/lots/:lotId/exit", async (_req, res) => {
    await client.post("https://piconnect.flattrade.in/PiConnectAPI/OrderBook");
    res.status(409).json({ message: "Broker protection belongs to a different position lifecycle" });
  });
  app.post("/unsafe", (_req, res) => {
    res.status(400).json({ message: "Invalid price secret-token", error: "secret-error" });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const response = await fetch(`http://127.0.0.1:${address.port}/flattrade/lots/private-lot/exit?token=secret-query`, {
    method: "POST", headers: { authorization: "secret-header", "content-type": "application/json" },
    body: JSON.stringify({ token: "secret-body" }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).message, "Broker protection belongs to a different position lifecycle");
  const entry = JSON.parse(lines.find(line => line.includes('"api_request"')));
  assert.equal(entry.route, "/flattrade/lots/:lotId/exit");
  assert.equal(entry.status, 409);
  assert.equal(entry.completed, true);
  assert.equal(entry.responseMessage, "Broker protection belongs to a different position lifecycle");
  assert.equal(entry.responseError, null);
  assert.ok(entry.requestId);
  const outbound = lines.map(line => JSON.parse(line)).find(item => item.event === "api_outbound");
  assert.equal(outbound.requestId, entry.requestId);
  assert.doesNotMatch(JSON.stringify(entry), /private-lot|secret-query|secret-header|secret-body/);
  const unsafe = await fetch(`http://127.0.0.1:${address.port}/unsafe`, { method: "POST" });
  assert.equal((await unsafe.json()).message, "Invalid price secret-token");
  const unsafeEntry = lines.map(line => JSON.parse(line)).find(item => item.route === "/unsafe");
  assert.equal(unsafeEntry.responseMessage, null);
  assert.equal(unsafeEntry.responseError, null);
  assert.doesNotMatch(lines.join(" "), /secret-/);
});

test("outbound diagnostics classify responses and errors without logging sensitive payloads", async t => {
  const lines: string[] = [];
  const original = console.log;
  console.log = line => lines.push(String(line));
  t.after(() => { console.log = original; });
  const client = axios.create();
  const uninstall = installOutboundDiagnostics(client);
  t.after(uninstall);
  client.defaults.adapter = async config => ({
    config, status: 200, statusText: "OK", headers: {},
    data: { stat: "Not_Ok", emsg: "Invalid trigger price secret-token" },
  });
  await client.post("https://piconnect.flattrade.in/PiConnectAPI/PlaceOrder?token=secret-query", "secret-body");
  client.defaults.adapter = async config => {
    throw new AxiosError("secret-message", "ETIMEDOUT", config);
  };
  await assert.rejects(client.post("https://piconnect.flattrade.in/PiConnectAPI/ModifyOrder", "secret-body"));
  const entries = lines.map(line => JSON.parse(line));
  assert.equal(entries[0].endpoint, "PlaceOrder");
  assert.equal(entries[0].destination, "flattrade_api");
  assert.equal(entries[0].method, "POST");
  assert.equal(entries[0].responseShape, "object");
  assert.equal(entries[0].brokerStatusShape, "recognized");
  assert.equal(entries[0].brokerStatus, "Not_Ok");
  assert.equal(entries[0].brokerMessageCategory, "invalid_request");
  assert.equal(entries[0].brokerMessageSubject, "trigger");
  assert.equal(entries[1].endpoint, "ModifyOrder");
  assert.equal(entries[1].errorCode, "ETIMEDOUT");
  assert.equal(entries[1].responseShape, "missing");
  assert.doesNotMatch(lines.join(" "), /secret-/);
});
