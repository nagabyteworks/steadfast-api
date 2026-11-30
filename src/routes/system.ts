import express from "express";

interface BrokerSelection {
  current: string;
}

interface SystemRouterOptions {
  sendToPythonServer: (message: Record<string, unknown>) => Promise<unknown>;
  serverManagedAccount: boolean;
  brokerPorts: {
    flattrade: number;
    shoonya: number;
  };
  reconciliationService: {
    getStatus: () => unknown;
  } | null;
  brokerSelection: BrokerSelection;
}

function createSystemRouter({
  sendToPythonServer,
  serverManagedAccount,
  brokerPorts,
  reconciliationService,
  brokerSelection,
}: SystemRouterOptions) {
  const router = express.Router();

  router.get("/", (req, res) => res.send("Welcome to the Steadfast API"));
  router.get("/health", (req, res) => res.status(200).json({ status: "ok" }));
  router.get("/health/reconciliation", (req, res) => res
    .set("Cache-Control", "no-store")
    .json(reconciliationService?.getStatus() ?? {
      enabled: false, running: false, currentStatus: "disabled", unresolvedCount: 0,
    }));

  router.post("/set-broker", async (req, res) => {
    const { broker } = req.body;
    if (broker === "flattrade" || (!serverManagedAccount && broker === "shoonya")) {
      try {
        await sendToPythonServer({
          action: "set_broker",
          broker,
        });

        brokerSelection.current = broker;
        const port = brokerPorts[broker];
        res.json({
          message: `Selected broker set to ${brokerSelection.current}, WebSocket running on port ${port}`,
        });
      } catch (error) {
        console.error("Error sending broker selection:", error);
        res.status(500).json({ message: "Error setting broker" });
      }
    } else {
      res.status(400).json({ message: "Invalid broker selection" });
    }
  });

  return router;
}

export { createSystemRouter };
