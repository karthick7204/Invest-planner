import { authRequest } from "../middleware/authentication.js";
import { Response } from "express";
import { stockCalculator } from "../service/stockCalculator.js";
import { totalIncomeAmount } from "../service/totalIncome.js";
import { totalExpenseAmount } from "../service/totalExpense.js";
import { surplus } from "../service/investSurplus.js";
import { nseStockCacheService } from "../service/nseStockCacheService.js";

export const displayStocks = async (req: authRequest, res: Response) => {
  const userId = req.userId;
  if (!userId) {
    return res.status(401).json({ message: "User not authenticated" });
  }

  try {
    const forceRefresh = req.query.refresh === "true";

    const [stockResult, Income_total, Expense_total] = await Promise.all([
      nseStockCacheService.getIndexStocks("NIFTY 100", { forceRefresh }),
      totalIncomeAmount(userId),
      totalExpenseAmount(userId),
    ]);

    const surplusamount = await surplus(Income_total, Expense_total);
    const stockList = stockCalculator(stockResult.stocks, surplusamount);

    const cacheHeader = stockResult.stale
      ? "STALE"
      : stockResult.cached
        ? "HIT"
        : "MISS";

    res.setHeader("X-Cache", cacheHeader);
    res.setHeader("X-Cache-Source", stockResult.source);

    return res.status(200).json({
      stockList,
      meta: {
        cached: stockResult.cached,
        stale: stockResult.stale,
        source: stockResult.source,
        fetchedAt: stockResult.fetchedAt,
        ttlSeconds: stockResult.ttlSeconds,
        marketOpen: stockResult.marketOpen,
      },
    });
  } catch (error: any) {
    console.error("displayStocks error details:", error);
    return res.status(500).json({
      message: "internal error-displayStocks",
      error: error.message || String(error),
    });
  }
};

export const getStocksCacheStatus = async (req: authRequest, res: Response) => {
  if (!req.userId) {
    return res.status(401).json({ message: "User not authenticated" });
  }

  try {
    const status = await nseStockCacheService.getCacheHealth("NIFTY 100");
    return res.status(200).json(status);
  } catch (error: any) {
    console.error("getStocksCacheStatus error:", error);
    return res.status(500).json({
      message: "Failed to check stocks cache status",
      error: error.message || String(error),
    });
  }
};