import fs from "node:fs";
import path from "node:path";
import config from "./config.js";
import { createApp } from "./app.js";
import { checkAndUpdateFiles } from "./services/symbolFileService.js";
import { createSessionStore } from "./stores/sessionStore.js";
import { createRiskStore } from "./stores/riskStore.js";
import { createLotLedger } from "./stores/lotLedger.js";
import { createReconciliationService } from "./services/reconciliationService.js";
import { createTrailingProtection } from "./services/trailingProtection.js";
import { createPythonBrokerClient } from "./services/pythonBrokerClient.js";
import { apiDirectory } from "./runtimePaths.js";
import type { StoredCredentials } from "./types/domain.js";
import { installOutboundDiagnostics } from "./services/diagnostics.js";

installOutboundDiagnostics();

const storedCredentials: StoredCredentials = {
  flattrade: { usersession: "", userid: "" },
  shoonya: { usersession: "", userid: "" },
};
const stateDirectory = process.env.STATE_DIRECTORY ||
  (config.environment === "production" ? "/var/lib/steadfast-api" : path.join(apiDirectory, "data"));
if (config.serverManagedAccount) fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });

const sendToPythonServer = createPythonBrokerClient(config.internalToken);
const sessionStore = config.serverManagedAccount
  ? createSessionStore(stateDirectory, process.env.FLATTRADE_CLIENT_ID, async () => {
      if (riskStore) riskStore.suspendAll(process.env.FLATTRADE_CLIENT_ID || "",
        "Position needs reconciliation: Flattrade session expired");
      await sendToPythonServer({ action: "set_broker", broker: "flattrade", restart: true });
    })
  : null;

const riskStore = config.serverManagedAccount ? createRiskStore(stateDirectory) : null;
const lotLedger = config.serverManagedAccount ? createLotLedger(stateDirectory) : null;
const protection = riskStore ? createTrailingProtection({ store: riskStore, lots: lotLedger,
  getSession: () => sessionStore.get(), account: process.env.FLATTRADE_CLIENT_ID }) : null;
if (riskStore) {
  riskStore.suspendOnStartup(process.env.FLATTRADE_CLIENT_ID || "");
  console.log("Server-side stop-loss/target: LIVE");
}
const reconciliationService = riskStore ? createReconciliationService({
  store: riskStore,
  getSession: () => sessionStore.get(),
  account: process.env.FLATTRADE_CLIENT_ID || "",
  lotLedger,
  protection,
}) : null;

function restoreStoredSession() {
  if (!sessionStore) return null;
  try {
    const session = sessionStore.get();
    if (session.usersession) {
      storedCredentials.flattrade = { usersession: session.usersession, userid: session.userid };
      console.log("Restored Flattrade session from the database");
      return session;
    }
    console.log("No valid Flattrade session found in the database; login required");
  } catch (error) {
    console.error("Unable to read the stored Flattrade session", { code: error.code });
  }
  return null;
}
const restoredSession = restoreStoredSession();

const app = createApp({
  storedCredentials,
  sessionStore,
  riskStore,
  lotLedger,
  reconciliationService,
  protection,
  sendToPythonServer,
});

const server = app.listen(config.port, config.host, () => {
  console.log(`Server is running on http://${config.host}:${config.port}`);
  if (reconciliationService) reconciliationService.start();
  if (restoredSession) {
    sendToPythonServer({ action: "set_broker", broker: "flattrade", restart: true }).catch((error) => {
      console.error("Unable to restart Flattrade streaming with the restored session:", error.message);
    });
  }
});

let shutdownPromise: Promise<void> | null = null;
const shutdown = (signal: string) => {
  if (shutdownPromise) return shutdownPromise;
  console.log(`Received ${signal}; stopping API services`);
  shutdownPromise = (async () => {
    const serverClosed = new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    if (reconciliationService) await reconciliationService.stop();
    await serverClosed;
    if (sessionStore) sessionStore.close();
    if (riskStore) riskStore.close();
    if (lotLedger) lotLedger.close();
    console.log("API shutdown completed");
  })().catch((error) => {
    console.error("API shutdown failed", { code: error.code, name: error.name });
    process.exitCode = 1;
  });
  return shutdownPromise;
};
process.once("SIGINT", () => { void shutdown("SIGINT"); });
process.once("SIGTERM", () => { void shutdown("SIGTERM"); });

(async () => {
  await checkAndUpdateFiles("flattrade");
  await checkAndUpdateFiles("shoonya");
})();

export { app };
