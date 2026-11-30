import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { createSystemRouter } from "../src/routes/system.js";

test("system routes expose health and manage broker selection", async (t) => {
  const brokerSelection = { current: "" };
  const messages: Array<Record<string, unknown>> = [];
  const app = express();
  app.use(express.json());
  app.use(createSystemRouter({
    sendToPythonServer: async (message) => {
      messages.push(message);
      return { status: "success" };
    },
    serverManagedAccount: true,
    brokerPorts: { flattrade: 8765, shoonya: 8766 },
    reconciliationService: { getStatus: () => ({ enabled: true, running: false }) },
    brokerSelection,
  }));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const healthResponse = await fetch(`${baseUrl}/health/reconciliation`);
  assert.equal(healthResponse.headers.get("cache-control"), "no-store");
  assert.deepEqual(await healthResponse.json(), { enabled: true, running: false });

  const selectFlattrade = await fetch(`${baseUrl}/set-broker`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ broker: "flattrade" }),
  });
  assert.equal(selectFlattrade.status, 200);
  assert.deepEqual(await selectFlattrade.json(), {
    message: "Selected broker set to flattrade, WebSocket running on port 8765",
  });
  assert.equal(brokerSelection.current, "flattrade");
  assert.deepEqual(messages, [{ action: "set_broker", broker: "flattrade" }]);

  const selectShoonya = await fetch(`${baseUrl}/set-broker`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ broker: "shoonya" }),
  });
  assert.equal(selectShoonya.status, 400);
});
