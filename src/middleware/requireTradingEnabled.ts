import type { RequestHandler } from "express";

const requireTradingEnabled: RequestHandler = (req, res, next) => {
  if (process.env.TRADING_ENABLED !== "true") {
    return res.status(403).json({
      message: "Trading is disabled. Manage existing orders and positions directly with your broker.",
    });
  }

  next();
};

export { requireTradingEnabled };
