import express from "express";

const createVirtualRouter = () => {
  const router = express.Router();
  router.use((req, res) => {
    res.status(403).json({ message: "Virtual trading is unavailable" });
  });
  return router;
};

export { createVirtualRouter };
