/**
 * Server-only module. Handles auto-refreshing the Schwab trader token and
 * fetching all live market/portfolio data used by the homepage and admin panel.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { normalizeSchwabOrders } from "@/lib/schwab-orders";
import { closedTodayDayPnl, realizedByTicker, syncRealizedGains, type RealizedGainRow } from "@/lib/realized-gains";
import { isWeekendDate, nyHour, sessionDate } from "@/lib/trading-day";
import { cfg, getRiskConfig } from "@/lib/risk-config";
import { assetClassOf } from "@/lib/risk-engine";
import { checkDayPnl, correctBadMarks, filledToday } from "@/lib/mark-check";
import {
  refreshAccessToken,
  getAccountPositions,
  getFollowedAccountHash,
  pickAccount,
  getAccountOrders,
  getOrdersByStatus,
  RESTING_ORDER_STATUSES,
  SCHWAB_MAX_ORDER_WINDOW_DAYS,
  getQuotes,
  getPriceHistory,
  getMarketMovers,
  getMarketHours,
  type SchwabMover,
  type PriceCandle,
} from "@/lib/schwab";
import type {
  BenchmarkCandle,
  IndexQuote,
  LivePosition,
  MarketOverview,
  MarketSession,
  Mover,
  PortfolioSummary,
} from "@/lib/types";
import { unstable_cache } from "next/cache";
import { cache } from "react";

// ── Token management ─────────────────────────────────────────────────────────

// Single-flight guard: within one server instance only one refresh network call
// runs at a time. Schwab rotates the refresh token on use, so two concurrent
// refreshes with the same token invalidate each other — the classic "Schwab
// disconnects after a while" bug. Combined with the React cache() wrapper
// (per-request dedup) and unstable_cache on the data fetchers (which limits how
// often the token is checked at all), this keeps the connection stable under load.
let refreshInFlight: Promise<string | null> | null = null;

function refreshTraderTokenSingleFlight(
  refreshToken: string,
  currentAccessToken: string,
  expiresAtMs: number,
): Promise<string | null> {
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    const admin = createAdminClient();
    try {
      const refreshed = await refreshAccessToken(refreshToken, "trader");
      const newExpiresAt = new Date(
        Date.now() + Number(refreshed.expires_in ?? 1800) * 1000,
      ).toISOString();
      await admin
        .from("schwab_tokens")
        .update({
          access_token: refreshed.access_token,
          refresh_token: refreshed.refresh_token ?? refreshToken,
          expires_at: newExpiresAt,
          needs_reauth: false,
          // See the callback: this column has no trigger behind it, so a
          // refresh that did not stamp it left /admin showing a stale
          // "last refreshed" long after the connection had been renewed.
          updated_at: new Date().toISOString(),
        })
        .eq("id", "trader");
      return refreshed.access_token as string;
    } catch (e) {
      const msg = (e instanceof Error ? e.message : "").toLowerCase();
      const invalidGrant =
        msg.includes("invalid_grant") ||
        msg.includes("invalid grant") ||
        msg.includes("refresh token");

      if (invalidGrant) {
        // Another instance may have rotated the token microseconds earlier.
        // Re-read before giving up so we don't flag a healthy connection dead.
        const { data: fresh } = await admin
          .from("schwab_tokens")
          .select("access_token, expires_at")
          .eq("id", "trader")
          .single();
        const freshExp = fresh?.expires_at ? new Date(fresh.expires_at).getTime() : 0;
        if (fresh?.access_token && freshExp > Date.now() + 60_000) {
          return fresh.access_token as string;
        }
        await admin.from("schwab_tokens").update({ needs_reauth: true }).eq("id", "trader");
        return null;
      }

      // Transient failure — keep the existing access token if it's still valid.
      if (Date.now() < expiresAtMs) return currentAccessToken;
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

export async function loadValidTraderToken(): Promise<string | null> {
  try {
    const admin = createAdminClient();
    const { data: tokenRow } = await admin
      .from("schwab_tokens")
      .select("*")
      .eq("id", "trader")
      .single();

    if (!tokenRow?.access_token) return null;

    const expiresAtMs = new Date(tokenRow.expires_at).getTime();
    const fiveMin = 5 * 60 * 1000;

    // Proactively refresh if expiring within 5 minutes (single-flighted).
    if (Date.now() + fiveMin >= expiresAtMs) {
      if (!tokenRow.refresh_token) return null;
      return refreshTraderTokenSingleFlight(
        tokenRow.refresh_token as string,
        tokenRow.access_token as string,
        expiresAtMs,
      );
    }

    // Token valid. If a prior transient error set needs_reauth, clear it in the
    // background without blocking the request or risking the live access token.
    if (tokenRow.needs_reauth && tokenRow.refresh_token) {
      void refreshTraderTokenSingleFlight(
        tokenRow.refresh_token as string,
        tokenRow.access_token as string,
        expiresAtMs,
      );
    }

    return tokenRow.access_token as string;
  } catch {
    return null;
  }
}

/** Request-deduplicated valid Schwab trader access token (auto-refreshing). */
export const getValidTraderToken = cache(loadValidTraderToken);

// ── Types ────────────────────────────────────────────────────────────────────
// Canonical definitions live in lib/types.ts; re-exported here for callers that
// import them alongside the fetchers.

export type {
  LivePosition,
  PortfolioSummary,
  IndexQuote,
  MarketSession,
  MarketOverview,
  BenchmarkCandle,
} from "@/lib/types";

export type BenchmarkHistory = {
  symbol: string;
  label: string;
  candles: BenchmarkCandle[];
};

// ── Portfolio data ────────────────────────────────────────────────────────────

async function loadTraderAccountHash(): Promise<string> {
  const token = await getValidTraderToken();
  if (!token) throw new Error("No Schwab token");
  const hash = await getFollowedAccountHash(token);
  // Thrown rather than returned so a miss is not cached for a day.
  if (!hash) throw new Error("Followed account not found");
  return hash;
}

const cachedTraderAccountHash = unstable_cache(loadTraderAccountHash, ["trader-account-hash-v3"], {
  revalidate: 86_400,
  tags: ["schwab-account"],
});

/**
 * The account hash is a stable identifier — it does not change for the life of
 * the account — but resolving it costs a full round trip to Schwab, and it sat
 * on the critical path of every risk page load. Cached for a day; a failed
 * lookup is not cached.
 */
export async function getTraderAccountHash(): Promise<string | null> {
  return cachedTraderAccountHash().catch(() => null);
}

async function loadAccountOrders(days = 60) {
  const token = await loadValidTraderToken();
  if (!token) return null;
  try {
    const hash = await getFollowedAccountHash(token);
    if (!hash) return null;
    return await getAccountOrders(token, hash, days);
  } catch {
    return null;
  }
}

/** Recent account orders, shared across users for 60s (orders page + turnover). */
export const fetchAccountOrders = unstable_cache(loadAccountOrders, ["account-orders-v1"], {
  revalidate: 60,
  tags: ["schwab-orders"],
});

// Last successful portfolio fetch, kept in memory for this server instance.
// If Schwab drops mid-demo (or any time), the dashboard keeps showing the
// last good snapshot — stamped with its real verifiedAt — instead of going
// blank the instant one request fails. Resets on a cold start/deploy.
let lastGoodPortfolio: PortfolioSummary | null = null;

// How often a portfolio load also refreshes realized_gains, per server instance.
const REALIZED_SYNC_INTERVAL_MS = 5 * 60_000;
let lastRealizedSync = 0;

/**
 * NAV against the capital put into the fund, a single Risk Admin setting.
 *
 * Deliberately not combined with the external flows on the NAV series: those
 * can include the original funding itself, and adding them to a starting
 * figure counted that money twice. One number, kept current by hand, is the
 * only version that cannot double up.
 */
async function capitalPnl(nav: number): Promise<{ totalPnl: number | null; capitalBase: number | null }> {
  try {
    const capital = cfg(await getRiskConfig(), "inception_capital");
    if (capital == null || !(capital > 0) || !(nav > 0)) return { totalPnl: null, capitalBase: null };
    return { totalPnl: nav - capital, capitalBase: capital };
  } catch {
    return { totalPnl: null, capitalBase: null };
  }
}

type DaySession = {
  /** The session today's P&L belongs to has opened. */
  started: boolean;
  /** It is in its overnight part: 8pm the evening before, up to pre-market. */
  overnight: boolean;
};

/**
 * Where today's session stands, with trading 23 hours a day.
 *
 * From 8pm the session is the next day's (see sessionDate), so a weekday
 * evening and the small hours both count as started, in its overnight part.
 * Not started: a weekend, a holiday (Schwab omits the equity block for a day
 * it is shut), and Friday 8pm to Sunday 8pm. Without Schwab's hours, only the
 * weekend is known to be closed and the clock decides the overnight part.
 */
async function daySession(token: string, at = new Date()): Promise<DaySession> {
  const day = sessionDate(at);
  if (isWeekendDate(day)) return { started: false, overnight: false };
  try {
    const hours = await getMarketHours(token, day);
    const eq = hours?.equity?.EQ ?? hours?.equity?.equity;
    if (!eq) return { started: false, overnight: false };
    const starts = [eq.sessionHours?.preMarket?.[0]?.start, eq.sessionHours?.regularMarket?.[0]?.start]
      .filter((s): s is string => !!s)
      .map((s) => new Date(s).getTime());
    if (!starts.length) return { started: false, overnight: false };
    return { started: true, overnight: at.getTime() < Math.min(...starts) };
  } catch {
    const h = nyHour(at);
    return { started: true, overnight: h >= 20 || h < 4 };
  }
}

async function loadPortfolioSummary(): Promise<PortfolioSummary | null> {
  const token = await loadValidTraderToken();
  if (!token) return lastGoodPortfolio;

  // Started alongside the positions call rather than after it; see dayPnl.
  const ordersPromise = fetchAccountOrders().catch(() => null);

  try {
    const accounts = await getAccountPositions(token);
    const first = pickAccount(accounts);
    if (!first?.securitiesAccount) return null;

    const sec = first.securitiesAccount;
    const balances = sec.currentBalances ?? sec.initialBalances ?? {};
    const aggBalance = first.aggregatedBalance ?? {};

    // A cash account reports cashAvailableForTrading; a margin account (the
    // fund's since the Nov 3 2026 switch) leaves it out and states cashBalance.
    const cashAvailable = Number(balances.cashAvailableForTrading ?? balances.cashBalance ?? 0);

    // Pulled as discrete fields per risk spec §3.2. Undefined stays null so a
    // broker that simply omits the field reads as "unknown" on the dashboard
    // rather than as a clean zero debit — with one exception: a CASH account
    // cannot carry a margin debit at all, so reporting zero there is a fact
    // about the account structure, not an assumption about a missing field.
    const accountType = String(sec.type ?? "").toUpperCase();
    const rawMargin = balances.marginBalance ?? aggBalance.marginBalance;
    const marginBalance =
      rawMargin != null && Number.isFinite(Number(rawMargin))
        ? Number(rawMargin)
        : accountType === "CASH"
          ? 0
          : null;
    // Schwab reports availableFunds/buyingPower only on margin accounts; a
    // cash account states the same thing as cashAvailableForTrading.
    const rawAvailable = balances.availableFunds ?? balances.buyingPower ?? balances.cashAvailableForTrading;
    const availableFunds =
      rawAvailable == null || !Number.isFinite(Number(rawAvailable)) ? null : Number(rawAvailable);
    const longMarketValue = Number(balances.longMarketValue ?? 0);
    // Schwab's liquidationValue from securitiesAccount.currentBalances sometimes
    // reflects only the long market value and omits uninvested cash. Use the
    // larger of the API value and (cash + securities) so weights and P&L % are
    // always relative to true AUM.
    const apiLiqValue = Number(aggBalance.currentLiquidationValue ?? balances.liquidationValue ?? 0);
    const brokerLiquidationValue = Math.max(apiLiqValue, cashAvailable + longMarketValue);

    const rawPositions: Record<string, unknown>[] = sec.positions ?? [];

    // Until today's session opens there is no day P&L to show, and Schwab's
    // per-position figure is not reliable then: on Sunday Oct 11 it added up
    // to +$3.6K while the NAV had not moved since Friday's close. Weekends and
    // holidays read zero. The overnight session does count now that trading
    // runs 23 hours, measured from the close just past; see daySession.
    const session = await daySession(token);
    const marketClosedToday = !session.started;

    const brokerPositions: LivePosition[] = rawPositions
      .filter((p) => {
        const inst = p.instrument as Record<string, unknown> | undefined;
        return inst?.symbol;
      })
      .map((p) => {
        const inst = p.instrument as Record<string, unknown>;
        // Schwab reports a leg as either longQuantity or shortQuantity. For a
        // short, marketValue and the open P&L come back negative and the side
        // is derived from shortQuantity so the whole book flows through.
        const shortQty = Number(p.shortQuantity ?? 0);
        const isShort = shortQty > 0;
        const side: "long" | "short" = isShort ? "short" : "long";
        const absQty = isShort ? shortQty : Number(p.longQuantity ?? 0);
        const quantity = isShort ? -absQty : absQty;
        const avgCost = Number(p.averagePrice ?? 0);
        const marketValue = Number(p.marketValue ?? 0);
        const currentPrice = absQty > 0 ? Math.abs(marketValue) / absQty : 0;
        const unrealizedPnl = Number(
          (isShort ? p.shortOpenProfitLoss : p.longOpenProfitLoss) ?? p.longOpenProfitLoss ?? 0,
        );
        // Cost basis from two dollar figures the broker reports directly,
        // rather than from averagePrice × quantity.
        //
        // averagePrice is quoted in each instrument's own convention: dollars
        // per share for an equity, but per 100 of par for a bond. Multiplying
        // a bond's 100.63 by 95 units gave $9,560 against a $95,026 market
        // value — a tenfold understatement that made a Treasury down 0.6%
        // read as down 6%, and would have fired the −30% stop alert on a bond
        // that had barely moved. marketValue − openProfitLoss is exact in
        // every convention because both sides are already dollars.
        //
        // The absolute value is what makes it work for a short: sold at 100
        // and now marked at 130 gives (−130) − (−30) = −100, whose magnitude
        // is the original short-sale value, so the ratio below is −30%.
        const costBasis = Math.abs(marketValue - unrealizedPnl);
        // Negative pct = losing: for a long that's a drop from cost, for a short
        // that's the name moving against us. Both feed the kill-trigger rows.
        const unrealizedPnlPct = costBasis > 0 ? (unrealizedPnl / costBasis) * 100 : 0;
        const dayPnl = marketClosedToday ? 0 : Number(p.currentDayProfitLoss ?? 0);
        const dayPnlPct = marketClosedToday ? 0 : Number(p.currentDayProfitLossPercentage ?? 0);
        // Option and bond specifics come straight off the instrument block.
        // Anything the broker does not report stays undefined rather than
        // being guessed — the risk spec forbids silent approximation, and a
        // contract multiplier we invented would misstate exposure.
        const rawMultiplier = Number(inst.optionMultiplier ?? NaN);
        const rawPutCall = inst.putCall != null ? String(inst.putCall).toUpperCase() : null;

        return {
          ticker: String(inst.symbol),
          name: String(inst.description ?? inst.symbol),
          // Schwab's field is `assetType`; `type` does not exist on the
          // instrument, so reading it silently classified every position —
          // bonds and options included — as EQUITY. The risk board tags teams
          // off this, so a Treasury was landing in the Equities book and its
          // sector cap.
          assetType: String(inst.assetType ?? inst.type ?? "EQUITY"),
          optionMultiplier: Number.isFinite(rawMultiplier) ? rawMultiplier : undefined,
          underlyingSymbol: inst.underlyingSymbol != null ? String(inst.underlyingSymbol) : undefined,
          putCall: rawPutCall === "PUT" || rawPutCall === "CALL" ? rawPutCall : undefined,
          maturityDate: inst.maturityDate != null ? String(inst.maturityDate) : undefined,
          futuresMultiplier: Number.isFinite(Number(inst.multiplier)) ? Number(inst.multiplier) : undefined,
          quantity,
          avgCost,
          currentPrice,
          marketValue,
          unrealizedPnl,
          unrealizedPnlPct,
          dayPnl,
          dayPnlPct,
          weight: 0, // set below, once NAV is corrected for any bad marks
          side,
        };
      });

    // Reprice any stock or fund whose broker value matches no live quote; see
    // mark-check.ts. A quote outage leaves the broker's figures as they are.
    // Options are quoted too, for the day P&L check below.
    const quoteSymbols = brokerPositions
      .filter((p) => ["Equity", "Option"].includes(assetClassOf(p.assetType)))
      .map((p) => p.ticker);
    const quotes = quoteSymbols.length ? await getQuotes(token, quoteSymbols).catch(() => null) : null;
    const marks = correctBadMarks(brokerPositions, quotes, !marketClosedToday, session.overnight);
    const liquidationValue = brokerLiquidationValue - marks.gap;

    // The orders are the same 60s cached fetch as the account orders view.
    const rawOrders = await ordersPromise;
    if (rawOrders == null) console.error("[portfolio] orders unavailable; day P&L check skipped");
    const orders = normalizeSchwabOrders(rawOrders);
    // What filled today, by name, partial fills included; see filledToday.
    const tradedToday = filledToday(orders, sessionDate());
    // Schwab's day P&L checked against the quotes; see checkDayPnl. Without
    // the orders there is no telling what was bought today, so it is skipped.
    // Overnight the unchecked figure can still be the day just ended, so
    // without the check it reads zero, as the overnight hours used to.
    const dayChecked =
      rawOrders == null
        ? session.overnight
          ? marks.positions.map((p) => ({ ...p, dayPnl: 0, dayPnlPct: 0 }))
          : marks.positions
        : checkDayPnl(marks.positions, quotes, !marketClosedToday, tradedToday, session.overnight);

    // Use liquidationValue (cash + securities) as denominator so weights
    // reflect true portfolio allocation including uninvested cash. Shorts
    // carry a negative marketValue and therefore a negative weight.
    const positions = dayChecked.map((p) => ({
      ...p,
      weight: liquidationValue > 0 ? (p.marketValue / liquidationValue) * 100 : 0,
    }));
    const longMarkGap = brokerPositions.reduce(
      (s, p, i) => (p.side === "short" ? s : s + p.marketValue - marks.positions[i].marketValue),
      0,
    );

    const unrealizedPnl = positions.reduce((s, p) => s + p.unrealizedPnl, 0);

    // Day P&L has to include what was sold today. Schwab's per-position day
    // P&L only covers what is still held, so a Treasury sold at a loss this
    // morning simply vanished from the total.
    const soldTodayPnl = await closedTodayDayPnl(orders).catch(() => 0);
    const dayPnl = positions.reduce((s, p) => s + p.dayPnl, 0) + soldTodayPnl;

    // Keep realized_gains current through the day rather than only at the
    // nightly sync, so Total P&L picks up a sale within minutes of it filling.
    if (orders.length && Date.now() - lastRealizedSync > REALIZED_SYNC_INTERVAL_MS) {
      lastRealizedSync = Date.now();
      await syncRealizedGains(orders).catch(() => undefined);
    }
    // Split the book by side so net / gross exposure is available downstream.
    const positionsLongMV = positions
      .filter((p) => p.side !== "short")
      .reduce((s, p) => s + Math.abs(p.marketValue), 0);
    const shortMarketValue = positions
      .filter((p) => p.side === "short")
      .reduce((s, p) => s + Math.abs(p.marketValue), 0);
    const grossMarketValue = positionsLongMV + shortMarketValue;
    const netMarketValue = positionsLongMV - shortMarketValue;

    // Every recorded sale (see lib/realized-gains.ts), summed and by name.
    // "*" rather than a column list, so a database without the multiplier
    // column still reads; realizedByTicker treats it as 1.
    let realizedPnl = 0;
    let realizedPositions: PortfolioSummary["realizedPositions"] = [];
    try {
      const admin = createAdminClient();
      const { data } = await admin.from("realized_gains").select("*");
      if (data) {
        realizedPnl = data.reduce((s, r) => s + Number(r.gain_loss ?? 0), 0);
        realizedPositions = realizedByTicker(data as RealizedGainRow[]);
      }
    } catch {
      /* non-fatal — realized gains table may not exist yet */
    }

    // Total P&L from the account's value, not from adding up trades. Summing
    // open and realized P&L only sees price moves: Treasury coupons, interest
    // on cash, dividends and fees land in cash without ever appearing in
    // either, so the trade-based figure drifted from "what we have less what
    // we started with".
    const { totalPnl, capitalBase } = await capitalPnl(liquidationValue);

    const result: PortfolioSummary = {
      liquidationValue,
      cashAvailable,
      longMarketValue: longMarketValue - longMarkGap,
      shortMarketValue,
      grossMarketValue,
      netMarketValue,
      unrealizedPnl,
      realizedPnl,
      realizedPositions,
      totalPnl,
      capitalBase,
      dayPnl,
      positionCount: positions.length,
      positions,
      accountNumber: String(sec.accountNumber ?? ""),
      verifiedAt: new Date().toISOString(),
      marginBalance,
      availableFunds,
    };
    lastGoodPortfolio = result;
    return result;
  } catch {
    return lastGoodPortfolio;
  }
}

/**
 * Portfolio summary, shared across all users via the Next data cache. One fund
 * account → one upstream Schwab fetch per revalidation window regardless of how
 * many people load the dashboard at once.
 */
export const fetchPortfolioSummary = unstable_cache(loadPortfolioSummary, ["portfolio-summary-v2"], {
  revalidate: 30,
  tags: ["schwab-portfolio"],
});

/**
 * Every order the risk board needs: resting ones for the stop-order check, and
 * filled ones for stop-execution detection and the trading-calendar breach.
 *
 * Status-filtered and parallel — see getOrdersByStatus for why an unfiltered
 * wide window is unusable here.
 */
async function loadRiskOrders(): Promise<unknown[] | null> {
  const token = await loadValidTraderToken();
  const accountHash = await getTraderAccountHash();
  if (!token || !accountHash) return null;
  try {
    return await getOrdersByStatus(token, accountHash, SCHWAB_MAX_ORDER_WINDOW_DAYS, [
      ...RESTING_ORDER_STATUSES,
      "FILLED",
    ]);
  } catch {
    // null, not [] — an empty array would read as "no stop exists anywhere"
    // and turn every position red.
    return null;
  }
}

export const fetchRiskOrders = unstable_cache(loadRiskOrders, ["risk-orders-v1"], {
  revalidate: 120,
  tags: ["schwab-orders"],
});

// ── Market overview ───────────────────────────────────────────────────────────

const INDEX_SYMBOLS = [
  { symbol: "SPY", label: "S&P 500" },
  { symbol: "QQQ", label: "Nasdaq 100" },
  { symbol: "IWM", label: "Russell 2000" },
];

function detectSession(marketData: Record<string, Record<string, {
  isOpen: boolean;
  sessionHours?: {
    regularMarket?: { start: string; end: string }[];
    preMarket?: { start: string; end: string }[];
    postMarket?: { start: string; end: string }[];
  };
}>>): { isOpen: boolean; session: MarketSession; start: string | null; end: string | null; sessionStart: string | null; sessionEnd: string | null } {
  const eq = marketData?.equity?.EQ ?? marketData?.equity?.equity;
  if (!eq) return { isOpen: false, session: "closed", start: null, end: null, sessionStart: null, sessionEnd: null };

  const now = new Date();
  const hours = eq.sessionHours;

  const inWindow = (windows?: { start: string; end: string }[]) => {
    if (!windows?.length) return false;
    const { start, end } = windows[0];
    return now >= new Date(start) && now < new Date(end);
  };

  if (inWindow(hours?.regularMarket)) {
    const start = hours?.regularMarket?.[0]?.start ?? null;
    const end = hours?.regularMarket?.[0]?.end ?? null;
    return { isOpen: true, session: "regular", start, end, sessionStart: start, sessionEnd: end };
  }
  if (inWindow(hours?.preMarket)) {
    const start = hours?.preMarket?.[0]?.start ?? null;
    const end = hours?.preMarket?.[0]?.end ?? null;
    return { isOpen: true, session: "pre", start, end, sessionStart: start, sessionEnd: end };
  }
  if (inWindow(hours?.postMarket)) {
    const start = hours?.postMarket?.[0]?.start ?? null;
    const end = hours?.postMarket?.[0]?.end ?? null;
    return { isOpen: true, session: "post", start, end, sessionStart: start, sessionEnd: end };
  }
  return { isOpen: false, session: "closed", start: null, end: null, sessionStart: null, sessionEnd: null };
}

/** Normalize a raw SchwabMover → Mover with correct field names and percentage scaling */
function normalizeMover(raw: SchwabMover): Mover {
  return {
    symbol: raw.symbol,
    description: raw.description,
    lastPrice: raw.lastPrice,
    change: raw.netChange,
    // netPercentChange is a decimal ratio (0.1682 = 16.82%) — multiply × 100
    percentChange: (raw.netPercentChange ?? 0) * 100,
    totalVolume: raw.totalVolume,
  };
}

// Same stale-fallback pattern as portfolio: keep the last good snapshot in
// memory so a Schwab hiccup shows slightly-old indices/movers instead of a
// blank panel.
let lastGoodMarket: MarketOverview | null = null;

async function loadMarketOverview(): Promise<MarketOverview | null> {
  const token = await loadValidTraderToken();
  if (!token) return lastGoodMarket;

  try {
    const [quotesRaw, hoursRaw, nyseUpRaw, nasdaqUpRaw, nyseDownRaw, nasdaqDownRaw] =
      await Promise.allSettled([
        getQuotes(token, INDEX_SYMBOLS.map((i) => i.symbol)),
        getMarketHours(token),
        getMarketMovers(token, "NYSE",   "PERCENT_CHANGE_UP"),
        getMarketMovers(token, "NASDAQ", "PERCENT_CHANGE_UP"),
        getMarketMovers(token, "NYSE",   "PERCENT_CHANGE_DOWN"),
        getMarketMovers(token, "NASDAQ", "PERCENT_CHANGE_DOWN"),
      ]);

    const quotes = quotesRaw.status === "fulfilled" ? quotesRaw.value : {};
    const hours = hoursRaw.status === "fulfilled" ? hoursRaw.value : {};

    // Combine NYSE + NASDAQ mover lists, normalize, deduplicate by symbol
    const rawUp = [
      ...(nyseUpRaw.status === "fulfilled"    ? nyseUpRaw.value    : []),
      ...(nasdaqUpRaw.status === "fulfilled"  ? nasdaqUpRaw.value  : []),
    ];
    const rawDown = [
      ...(nyseDownRaw.status === "fulfilled"  ? nyseDownRaw.value  : []),
      ...(nasdaqDownRaw.status === "fulfilled" ? nasdaqDownRaw.value : []),
    ];
    const seen = new Set<string>();
    const allMovers: Mover[] = [];
    for (const raw of [...rawUp, ...rawDown]) {
      if (!raw.symbol || seen.has(raw.symbol)) continue;
      seen.add(raw.symbol);
      allMovers.push(normalizeMover(raw));
    }

    // Split by actual direction of price movement
    const gainers = allMovers
      .filter((m) => (m.change ?? 0) > 0)
      .sort((a, b) => (b.percentChange ?? 0) - (a.percentChange ?? 0))
      .slice(0, 5);

    const losers = allMovers
      .filter((m) => (m.change ?? 0) < 0)
      .sort((a, b) => (a.percentChange ?? 0) - (b.percentChange ?? 0))
      .slice(0, 5);

    const indices: IndexQuote[] = INDEX_SYMBOLS.map(({ symbol, label }) => {
      const q = quotes[symbol]?.quote ?? {};
      return {
        symbol,
        label,
        lastPrice: q.lastPrice ?? q.mark ?? 0,
        change: q.netChange ?? 0,
        pctChange: q.netPercentChange ?? 0,
        high: q.highPrice ?? 0,
        low: q.lowPrice ?? 0,
      };
    });

    const sessionInfo = detectSession(hours);

    const result: MarketOverview = {
      ...sessionInfo,
      indices,
      gainers,
      losers,
      fetchedAt: new Date().toISOString(),
    };
    lastGoodMarket = result;
    return result;
  } catch {
    return lastGoodMarket;
  }
}

/** Market overview (indices, movers, session), shared across users for 30s. */
export const fetchMarketOverview = unstable_cache(loadMarketOverview, ["market-overview-v1"], {
  revalidate: 30,
  tags: ["schwab-market"],
});

// ── Price history for benchmark chart ────────────────────────────────────────

type PeriodKey = "1D" | "1W" | "2W" | "1M" | "3M" | "6M" | "1Y" | "YTD";

const PERIOD_PARAMS: Record<PeriodKey, {
  periodType: "day" | "month" | "year" | "ytd";
  period: number;
  frequencyType: "minute" | "daily" | "weekly" | "monthly";
  frequency: number;
}> = {
  "1D":  { periodType: "day",   period: 1,  frequencyType: "minute", frequency: 15 },
  "1W":  { periodType: "day",   period: 5,  frequencyType: "minute", frequency: 30 },
  "2W":  { periodType: "day",   period: 10, frequencyType: "minute", frequency: 30 },
  "1M":  { periodType: "month", period: 1,  frequencyType: "daily",  frequency: 1 },
  "3M":  { periodType: "month", period: 3,  frequencyType: "daily",  frequency: 1 },
  "6M":  { periodType: "month", period: 6,  frequencyType: "daily",  frequency: 1 },
  "1Y":  { periodType: "year",  period: 1,  frequencyType: "daily",  frequency: 1 },
  "YTD": { periodType: "ytd",   period: 1,  frequencyType: "daily",  frequency: 1 },
};

function formatCandleDate(datetime: number, period: PeriodKey): string {
  const d = new Date(datetime);
  if (period === "1D") {
    return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
  }
  if (period === "1W" || period === "2W") {
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function normalizeToPctReturn(candles: PriceCandle[], period: PeriodKey): BenchmarkCandle[] {
  if (!candles.length) return [];
  const base = candles[0].close;
  return candles.map((c) => ({
    date: formatCandleDate(c.datetime, period),
    value: base > 0 ? parseFloat((((c.close - base) / base) * 100).toFixed(2)) : 0,
  }));
}

async function loadBenchmarkHistory(period: PeriodKey = "YTD"): Promise<BenchmarkHistory | null> {
  const token = await loadValidTraderToken();
  if (!token) return null;

  try {
    const { periodType, period: p, frequencyType, frequency } = PERIOD_PARAMS[period];
    const history = await getPriceHistory(token, "SPY", periodType, p, frequencyType, frequency);
    if (history.empty || !history.candles?.length) return null;

    return {
      symbol: "SPY",
      label: "S&P 500 (SPY)",
      candles: normalizeToPctReturn(history.candles, period),
    };
  } catch {
    return null;
  }
}

/** Benchmark (SPY) history per period, shared across users for 3 min. */
export const fetchBenchmarkHistory = unstable_cache(loadBenchmarkHistory, ["benchmark-history-v2"], {
  revalidate: 180,
  tags: ["schwab-benchmark"],
});

export { PERIOD_PARAMS };
export type { PeriodKey };
