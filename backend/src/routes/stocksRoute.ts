import {
  displayStocks,
  getStocksCacheStatus,
} from "../controllers/displayStocksController.js";
import { Router } from "express";
import { verifyToken } from "../middleware/authentication.js";

export const stocksRouter = Router();

stocksRouter.get("/displaystocks", verifyToken, displayStocks);
stocksRouter.get("/cache-status", verifyToken, getStocksCacheStatus);