'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { apiCall } from '../lib/api';
import { StockFilter } from '../components/StockFilter';
import { TrendingUp, RefreshCw } from 'lucide-react';

interface Stock {
  symbol: string;
  lastprice: number;
}

interface StockCacheMeta {
  cached: boolean;
  stale: boolean;
  source: string;
  fetchedAt: string;
  ttlSeconds: number;
  marketOpen: boolean;
}

export default function SuggestedStocks() {
  const [stocks, setStocks] = useState<Stock[]>([]);
  const [filteredStocks, setFilteredStocks] = useState<Stock[]>([]);
  const [meta, setMeta] = useState<StockCacheMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const fetchStocks = useCallback(async (forceRefresh = false) => {
    if (forceRefresh) {
      setRefreshing(true);
    }
    try {
      const endpoint = forceRefresh
        ? '/stocks/displaystocks?refresh=true'
        : '/stocks/displaystocks';
      const data = await apiCall(endpoint);
      if (data && data.stockList) {
        const processedStocks = data.stockList.map((s: { lastprice?: number | string; lastPrice?: number | string; symbol: string }) => {
          const rawPrice = s.lastprice ?? s.lastPrice;
          const priceVal =
            typeof rawPrice === 'string'
              ? Number(rawPrice.replace(/,/g, ''))
              : Number(rawPrice);

          return {
            symbol: s.symbol,
            lastprice: isNaN(priceVal) ? 0 : priceVal,
          };
        });
        setStocks(processedStocks);
        setFilteredStocks(processedStocks);
        setMeta(data.meta ?? null);
      } else {
        setStocks([]);
        setFilteredStocks([]);
      }
    } catch (error) {
      console.error('Failed to fetch stocks:', error);
      if (!forceRefresh) {
        setStocks([]);
        setFilteredStocks([]);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchStocks(false);
  }, [fetchStocks]);

  const handleFilterChange = React.useCallback(
    (min: number, max: number) => {
      const minVal = isNaN(min) ? 0 : min;
      const maxVal = isNaN(max) ? Infinity : max;

      const filtered = stocks.filter(
        (stock) => stock.lastprice >= minVal && stock.lastprice <= maxVal
      );
      setFilteredStocks(filtered);
    },
    [stocks]
  );

  if (loading) {
    return (
      <div className="w-full bg-white rounded-2xl p-12 border border-neutral-200/90 shadow-sm flex flex-col items-center justify-center text-center space-y-3">
        <div className="w-7 h-7 border-2 border-neutral-200 border-t-black rounded-full animate-spin" />
        <p className="font-mono text-xs text-neutral-400">Loading quantitative signals...</p>
      </div>
    );
  }

  return (
    <div className="bg-white rounded-2xl p-6 border border-neutral-200/90 shadow-sm w-full">
      {/* Header */}
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-neutral-950 tracking-tight">
              Recommended Equities
            </h2>
            {meta && (
              <span
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full font-mono text-[10px] uppercase tracking-wider border ${
                  meta.stale
                    ? 'bg-amber-50 text-amber-700 border-amber-200'
                    : meta.marketOpen
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      : 'bg-neutral-100 text-neutral-600 border-neutral-200'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    meta.stale
                      ? 'bg-amber-500'
                      : meta.marketOpen
                        ? 'bg-emerald-500'
                        : 'bg-neutral-400'
                  }`}
                />
                {meta.stale
                  ? 'Cached Snapshot'
                  : meta.marketOpen
                    ? 'Market Open'
                    : 'Market Closed'}
              </span>
            )}
          </div>
          <p className="font-mono text-xs text-neutral-400 mt-0.5">
            Autonomous capital allocation candidates based on current liquidity
            {meta?.fetchedAt
              ? ` · Updated ${new Date(meta.fetchedAt).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}`
              : ''}
          </p>
        </div>

        <button
          type="button"
          onClick={() => fetchStocks(true)}
          disabled={refreshing}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-neutral-200 bg-neutral-50 hover:bg-neutral-100 text-xs font-medium text-neutral-700 transition cursor-pointer disabled:opacity-50"
          title="Refresh NSE prices"
        >
          <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} />
          <span>{refreshing ? 'Refreshing...' : 'Refresh'}</span>
        </button>
      </div>

      <StockFilter onFilterChange={handleFilterChange} />

      {/* Stock Grid / List */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {filteredStocks.length === 0 ? (
          <div className="col-span-full py-12 text-center text-neutral-400 font-mono text-xs border border-dashed border-neutral-200 rounded-xl">
            No stock candidates available for this price filter
          </div>
        ) : (
          filteredStocks.map((stock) => (
            <div
              key={stock.symbol}
              className="flex justify-between items-center p-4 bg-neutral-50/60 border border-neutral-200/80 rounded-xl hover:border-neutral-900 hover:bg-white transition cursor-pointer group"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-7 h-7 rounded-lg bg-neutral-100 flex items-center justify-center text-neutral-700 group-hover:bg-black group-hover:text-white transition-colors">
                  <TrendingUp size={13} />
                </div>
                <div>
                  <h3 className="font-semibold text-xs text-neutral-950 font-sans tracking-tight">
                    {stock.symbol}
                  </h3>
                  <span className="font-mono text-[9px] uppercase tracking-wider text-neutral-400">
                    NSE Live
                  </span>
                </div>
              </div>

              <div className="text-right">
                <p className="font-mono text-xs font-semibold text-neutral-950">
                  ₹{stock.lastprice.toFixed(2)}
                </p>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}