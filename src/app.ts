import express from "express";
import cors from "cors";
import bodyParser from "body-parser";
import config from "./config.js";
import { createFlattradeRouter } from "./routes/flattrade.js";
import { createShoonyaRouter } from "./routes/shoonya.js";
import { createVirtualRouter } from "./routes/virtual.js";
import { createSystemRouter } from "./routes/system.js";
import { requireAllowedOrigin } from "./middleware/requireAllowedOrigin.js";
import { createSessionStore } from "./stores/sessionStore.js";
import { createRiskStore } from "./stores/riskStore.js";
import { createLotLedger } from "./stores/lotLedger.js";
import { createReconciliationService } from "./services/reconciliationService.js";
import { createRiskChangeNotifier } from "./services/riskChangeNotifier.js";
import type { StoredCredentials } from "./types/domain.js";
import type { TrailingProtection } from "./services/trailingProtection.js";
import { requestDiagnostics } from "./services/diagnostics.js";

interface AppOptions {
  storedCredentials: StoredCredentials;
  sessionStore: ReturnType<typeof createSessionStore> | null;
  riskStore: ReturnType<typeof createRiskStore> | null;
  lotLedger: ReturnType<typeof createLotLedger> | null;
  reconciliationService: ReturnType<typeof createReconciliationService> | null;
  protection?: TrailingProtection | null;
  sendToPythonServer: (message: Record<string, unknown>) => Promise<unknown>;
}

function createApp({
  storedCredentials,
  sessionStore,
  riskStore,
  lotLedger,
  reconciliationService,
  protection = null,
  sendToPythonServer,
}: AppOptions) {
  const app = express();
  const brokerSelection = { current: "" };
  const notifyRiskChanged = createRiskChangeNotifier(sendToPythonServer);

  app.use(requestDiagnostics);
  if (!config.internalToken) {
    console.warn("WebSocket credential access is unprotected in development; keep the API private.");
  }
  app.use(cors(config.corsHeaders));
  if (config.environment === "production") {
    app.use((req, res, next) => {
      res.set("Cache-Control", "no-store");
      next();
    });
    app.use(requireAllowedOrigin(config.corsHeaders.origin));
  }

  app.use(express.json());
  app.use(bodyParser.json());
  app.use(bodyParser.urlencoded({ extended: true }));

  app.set("case sensitive routing", false);
  app.use("/flattrade", createFlattradeRouter(storedCredentials, config.internalToken, async () => {
    if (config.serverManagedAccount || brokerSelection.current === "flattrade") {
      await sendToPythonServer({ action: "set_broker", broker: "flattrade", restart: true });
    }
  }, undefined, sessionStore, config.environment, config.serverManagedAccount, riskStore, reconciliationService, lotLedger, notifyRiskChanged, protection));
  if (config.serverManagedAccount) {
    app.use("/shoonya", (req, res) => {
      res.status(503).json({ message: "Shoonya is unavailable in server-managed mode" });
    });
  } else {
    app.use("/shoonya", createShoonyaRouter(storedCredentials, config.internalToken));
  }
  if (config.environment === "production") {
    app.use("/virtual", (req, res) => {
      res.status(403).json({ message: "Virtual trading is unavailable in production" });
    });
  } else {
    app.use("/virtual", createVirtualRouter());
  }

  app.use(createSystemRouter({
    sendToPythonServer,
    serverManagedAccount: config.serverManagedAccount,
    brokerPorts: config.brokerPorts,
    reconciliationService,
    brokerSelection,
  }));

  app.use((error, req, res, next) => {
    console.error("Unhandled request error", { name: error.name });
    res.status(500).json({ message: "An error occurred on the server" });
  });

  return app;
}

export { createApp };
