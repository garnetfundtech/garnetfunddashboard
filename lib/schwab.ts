const SCHWAB_AUTH_BASE = "https://api.schwabapi.com/v1/oauth/authorize";
const SCHWAB_TOKEN_BASE = "https://api.schwabapi.com/v1/oauth/token";
const SCHWAB_TRADER_BASE = "https://api.schwabapi.com/trader/v1";
const SCHWAB_MARKET_BASE = "https://api.schwabapi.com/marketdata/v1";

export type SchwabConnection = "trader" | "market";

function getSchwabEnv(connection: SchwabConnection) {
  if (connection === "market") {
    const clientId = process.env.SCHWAB_MARKET_CLIENT_ID ?? process.env.SCHWAB_CLIENT_ID ?? "";
    const clientSecret =
      process.env.SCHWAB_MARKET_CLIENT_SECRET ?? process.env.SCHWAB_CLIENT_SECRET ?? "";
    const redirectUri =
      process.env.SCHWAB_MARKET_REDIRECT_URI ??
      process.env.SCHWAB_MARKET_REDIRECT_URL ??
      process.env.SCHWAB_REDIRECT_URI ??
      process.env.SCHWAB_REDIRECT_URL ??
      "https://127.0.0.1";
    return { clientId, clientSecret, redirectUri };
  }

  const clientId = process.env.SCHWAB_CLIENT_ID ?? "";
  const clientSecret = process.env.SCHWAB_CLIENT_SECRET ?? "";
  const redirectUri =
    process.env.SCHWAB_TRADER_REDIRECT_URI ??
    process.env.SCHWAB_TRADER_REDIRECT_URL ??
    process.env.SCHWAB_REDIRECT_URI ??
    process.env.SCHWAB_REDIRECT_URL ??
    "https://127.0.0.1";
  return { clientId, clientSecret, redirectUri };
}

export function getSchwabAuthUrl(state: string, connection: SchwabConnection = "trader") {
  const { clientId, redirectUri } = getSchwabEnv(connection);
  if (!clientId) {
    throw new Error(connection === "market" ? "Missing SCHWAB_MARKET_CLIENT_ID" : "Missing SCHWAB_CLIENT_ID");
  }

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    state,
  });

  return `${SCHWAB_AUTH_BASE}?${params.toString()}`;
}

function getBasicAuthHeader(connection: SchwabConnection) {
  const { clientId, clientSecret } = getSchwabEnv(connection);
  const raw = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  return `Basic ${raw}`;
}

export async function exchangeCodeForTokens(code: string, connection: SchwabConnection = "trader") {
  const { redirectUri } = getSchwabEnv(connection);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
  });

  const response = await fetch(SCHWAB_TOKEN_BASE, {
    method: "POST",
    headers: {
      Authorization: getBasicAuthHeader(connection),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    cache: "no-store",
  });

  if (!response.ok) {
    throw new Error(`Token exchange failed: ${response.status}`);
  }

  return response.json();
}

export async function refreshAccessToken(
  refreshToken: string,
  connection: SchwabConnection = "trader",
) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });

  const response = await fetch(SCHWAB_TOKEN_BASE, {
    method: "POST",
    headers: {
      Authorization: getBasicAuthHeader(connection),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    cache: "no-store",
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    // Preserve status + payload so callers can distinguish transient vs invalid_grant.
    throw new Error(`Token refresh failed: ${response.status} ${text}`.trim());
  }

  return response.json();
}

export async function getAccountPositions(accessToken: string) {
  const response = await fetch(`${SCHWAB_TRADER_BASE}/accounts?fields=positions`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Accounts request failed: ${response.status}`);
  return response.json();
}

type RawAccount = {
  securitiesAccount?: {
    accountNumber?: string;
    currentBalances?: { liquidationValue?: number; cashAvailableForTrading?: number; longMarketValue?: number };
  };
  aggregatedBalance?: { currentLiquidationValue?: number };
};

/** SCHWAB_ACCOUNT_LAST4: the last four digits of the account to follow, if set. */
function followedLast4(): string | null {
  const digits = process.env.SCHWAB_ACCOUNT_LAST4?.replace(/\D/g, "") ?? "";
  return digits.length >= 4 ? digits.slice(-4) : null;
}

function accountValue(account: RawAccount) {
  const sec = account.securitiesAccount;
  const b = sec?.currentBalances ?? {};
  return Math.max(
    Number(account.aggregatedBalance?.currentLiquidationValue ?? b.liquidationValue ?? 0),
    Number(b.cashAvailableForTrading ?? 0) + Number(b.longMarketValue ?? 0),
  );
}

/**
 * The account the dashboard follows, out of an /accounts response.
 *
 * The Schwab login can see more than one account — the fund opened a second
 * one in October 2026 — and the first in Schwab's list is not necessarily
 * the fund's: an empty new account listed first put $0.00 AUM on Home. The
 * account ending in SCHWAB_ACCOUNT_LAST4 when that is set; otherwise the one
 * holding the most, which an empty or nearly empty account never is.
 */
export function pickAccount<T extends RawAccount>(raw: T | T[] | null | undefined): T | null {
  const list = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((a) => a?.securitiesAccount);
  const last4 = followedLast4();
  if (last4) {
    return list.find((a) => String(a.securitiesAccount?.accountNumber ?? "").endsWith(last4)) ?? null;
  }
  return list.reduce<T | null>((best, a) => (best && accountValue(best) >= accountValue(a) ? best : a), null);
}

/**
 * The hash of the account pickAccount chooses, for the per-account endpoints.
 *
 * The account list is cached for a day, but it changes when the login is given
 * access to another account. On Nov 19 2026 the fund's account was newly
 * shared with the login; the cached list did not have it, no hash was found,
 * the orders came back null, and with no orders the day P&L check was skipped,
 * letting Schwab's −$86.9K through. A cache miss now asks Schwab again, and the
 * single-account shortcut is gone, since a stale list of one can name the
 * wrong account.
 */
export async function getFollowedAccountHash(accessToken: string): Promise<string | null> {
  const picked = pickAccount((await getAccountPositions(accessToken)) as RawAccount | RawAccount[]);
  const number = picked?.securitiesAccount?.accountNumber;
  if (!number) return null;
  const cached = await getAccountNumbers(accessToken);
  const hit = cached.find((n) => n.accountNumber === number);
  if (hit) return hit.hashValue;
  const fresh = await getAccountNumbers(accessToken, { fresh: true });
  return fresh.find((n) => n.accountNumber === number)?.hashValue ?? null;
}

export async function getAccountNumbers(accessToken: string, opts: { fresh?: boolean } = {}) {
  // The hashes are stable, so the list is cached for a day; `fresh` skips the
  // cache for when the login's set of accounts has changed.
  const response = await fetch(`${SCHWAB_TRADER_BASE}/accounts/accountNumbers`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    ...(opts.fresh ? { cache: "no-store" as const } : { next: { revalidate: 86400 } }),
  });
  if (!response.ok) throw new Error(`Account numbers request failed: ${response.status}`);
  return response.json() as Promise<{ accountNumber: string; hashValue: string }[]>;
}

/**
 * Schwab silently returns an empty array (HTTP 200, no error) when the
 * requested window is longer than a year, so anything wider has to be walked
 * in sub-year chunks rather than asked for in one call.
 */
const SCHWAB_ORDER_WINDOW_DAYS = 350;

export async function getAccountOrders(accessToken: string, accountHash: string, days = 30) {
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const stamp = (ms: number) => new Date(ms).toISOString().split(".")[0] + "Z";

  const all: unknown[] = [];
  for (let offset = 0; offset < days; offset += SCHWAB_ORDER_WINDOW_DAYS) {
    const chunkDays = Math.min(SCHWAB_ORDER_WINDOW_DAYS, days - offset);
    const params = new URLSearchParams({
      fromEnteredTime: stamp(now - (offset + chunkDays) * dayMs),
      toEnteredTime: stamp(now - offset * dayMs),
    });
    const response = await fetch(
      `${SCHWAB_TRADER_BASE}/accounts/${accountHash}/orders?${params}`,
      { headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store" },
    );
    if (!response.ok) throw new Error(`Orders request failed: ${response.status}`);
    const page = await response.json();
    if (Array.isArray(page)) all.push(...page);
  }
  return all;
}

/**
 * Schwab rejects an order query whose date range exceeds this, which is why
 * getAccountOrders() chunks.
 */
export const SCHWAB_MAX_ORDER_WINDOW_DAYS = 350;

/**
 * The statuses a resting order can sit in. The risk dashboard has to treat all
 * of them as "a stop is present", because a GTC stop is WORKING during the
 * session, PENDING_ACTIVATION or QUEUED outside it, and
 * AWAITING_STOP_CONDITION while its trigger is unmet. Missing one would report
 * a live stop as absent and mail the President about it.
 */
export const RESTING_ORDER_STATUSES = [
  "WORKING",
  "QUEUED",
  "ACCEPTED",
  "PENDING_ACTIVATION",
  "AWAITING_CONDITION",
  "AWAITING_STOP_CONDITION",
  "AWAITING_PARENT_ORDER",
  "NEW",
] as const;

/**
 * Orders over a wide window, fetched one status at a time and in parallel.
 *
 * This exists because an *unfiltered* query over the same window is
 * pathologically slow at Schwab's end — measured at 16-34 seconds to return
 * four orders totalling 4KB, so it is latency rather than payload. The same
 * window filtered by status comes back in about half a second, and the nine
 * statuses the risk board needs run concurrently in under two.
 *
 * The wide window is not optional: a resting GTC stop placed at approval can
 * be months old, and a short window would report it missing — the one false
 * positive the stop check must never produce, because it notifies immediately.
 */
export async function getOrdersByStatus(
  accessToken: string,
  accountHash: string,
  days: number,
  statuses: readonly string[],
): Promise<unknown[]> {
  const capped = Math.min(days, SCHWAB_MAX_ORDER_WINDOW_DAYS);
  const stamp = (ms: number) => new Date(ms).toISOString().split(".")[0] + "Z";
  const from = stamp(Date.now() - capped * 24 * 60 * 60 * 1000);
  const to = stamp(Date.now());

  const pages = await Promise.all(
    statuses.map(async (status) => {
      const params = new URLSearchParams({ fromEnteredTime: from, toEnteredTime: to, status });
      const response = await fetch(`${SCHWAB_TRADER_BASE}/accounts/${accountHash}/orders?${params}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: "no-store",
      });
      // One status failing must not lose the other eight: a partial view is
      // still better than none, and the caller reports the feed as degraded.
      if (!response.ok) return [] as unknown[];
      const body = await response.json();
      return Array.isArray(body) ? (body as unknown[]) : [];
    }),
  );

  // An order can legitimately appear under two statuses across concurrent
  // requests if it transitions mid-fetch, so dedupe on the broker's own id.
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const page of pages) {
    for (const order of page) {
      const id = (order as Record<string, unknown>).orderId;
      const key = id == null ? JSON.stringify(order) : String(id);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(order);
    }
  }
  return out;
}

/**
 * Every transaction type the Trader API defines. The endpoint requires
 * `types`, and asking for all of them is the point: deposits, transfers and
 * journals are what tell money arriving apart from a gain.
 */
const SCHWAB_TRANSACTION_TYPES = [
  "TRADE",
  "RECEIVE_AND_DELIVER",
  "DIVIDEND_OR_INTEREST",
  "ACH_RECEIPT",
  "ACH_DISBURSEMENT",
  "CASH_RECEIPT",
  "CASH_DISBURSEMENT",
  "ELECTRONIC_FUND",
  "WIRE_OUT",
  "WIRE_IN",
  "JOURNAL",
  "MEMORANDUM",
  "MARGIN_CALL",
  "MONEY_MARKET",
  "SMA_ADJUSTMENT",
].join(",");

export type SchwabTransferItem = {
  instrument?: { symbol?: string; assetType?: string; description?: string };
  amount?: number;
  cost?: number;
  price?: number;
  feeType?: string;
  positionEffect?: string;
};

export type SchwabTransaction = {
  activityId?: number;
  time?: string;
  tradeDate?: string;
  type?: string;
  status?: string;
  description?: string;
  netAmount?: number;
  transferItems?: SchwabTransferItem[];
};

/**
 * The account's transaction history: trades, transfers, deposits, dividends
 * and fees. Walked in sub-year chunks for the same reason as orders.
 */
export async function getAccountTransactions(
  accessToken: string,
  accountHash: string,
  days = 365,
): Promise<SchwabTransaction[]> {
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const stamp = (ms: number) => new Date(ms).toISOString().split(".")[0] + ".000Z";

  const all: SchwabTransaction[] = [];
  for (let offset = 0; offset < days; offset += SCHWAB_ORDER_WINDOW_DAYS) {
    const chunkDays = Math.min(SCHWAB_ORDER_WINDOW_DAYS, days - offset);
    const params = new URLSearchParams({
      startDate: stamp(now - (offset + chunkDays) * dayMs),
      endDate: stamp(now - offset * dayMs),
      types: SCHWAB_TRANSACTION_TYPES,
    });
    const response = await fetch(`${SCHWAB_TRADER_BASE}/accounts/${accountHash}/transactions?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`Transactions request failed: ${response.status}`);
    const page = await response.json();
    if (Array.isArray(page)) all.push(...(page as SchwabTransaction[]));
  }
  return all;
}

// ── Market Data API ──────────────────────────────────────────────────────────

export async function getQuotes(accessToken: string, symbols: string[]) {
  // `regular` carries the last regular-session price, which is the close
  // the overnight session's move runs from; see referenceClose.
  const params = new URLSearchParams({ symbols: symbols.join(","), fields: "quote,fundamental,regular" });
  const response = await fetch(`${SCHWAB_MARKET_BASE}/quotes?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    next: { revalidate: 30 },
  });
  if (!response.ok) throw new Error(`Quotes request failed: ${response.status}`);
  return response.json() as Promise<Record<string, SchwabQuoteResponse>>;
}

export type SchwabQuoteResponse = {
  assetMainType?: string;
  symbol?: string;
  description?: string;
  quote?: {
    lastPrice?: number;
    openPrice?: number;
    highPrice?: number;
    lowPrice?: number;
    closePrice?: number;
    netChange?: number;
    netPercentChange?: number;
    totalVolume?: number;
    "52WeekHigh"?: number;
    "52WeekLow"?: number;
    bidPrice?: number;
    askPrice?: number;
    mark?: number;
  };
  /** The regular session alone, without pre-market, after-hours or overnight trades. */
  regular?: {
    regularMarketLastPrice?: number;
    regularMarketNetChange?: number;
    regularMarketPercentChange?: number;
    regularMarketTradeTime?: number;
  };
  fundamental?: {
    peRatio?: number;
    eps?: number;
    divYield?: number;
    marketCap?: number;
  };
  /** Option symbols only. Schwab returns per-contract greeks in the quote
   *  block and the contract terms in `reference`; both are absent for every
   *  other asset type. */
  reference?: {
    contractType?: "P" | "C";
    expirationDay?: number;
    expirationMonth?: number;
    expirationYear?: number;
    strikePrice?: number;
    underlying?: string;
    multiplier?: number;
  };
};

export type SchwabOptionGreeks = {
  delta: number | null;
  theta: number | null;
  vega: number | null;
  expiry: string | null;
  strike: number | null;
  putCall: "PUT" | "CALL" | null;
  multiplier: number | null;
};

const num = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Per-contract greeks for a set of option symbols, from the quotes endpoint.
 *
 * A symbol whose greeks the feed omits is returned with nulls rather than
 * dropped: the risk dashboard has to be able to say "this contract's theta is
 * unavailable" instead of quietly summing the ones it does have and calling
 * that the book's net theta.
 */
export async function getOptionGreeks(
  accessToken: string,
  optionSymbols: string[],
): Promise<Record<string, SchwabOptionGreeks>> {
  if (!optionSymbols.length) return {};
  const params = new URLSearchParams({ symbols: optionSymbols.join(","), fields: "quote,reference" });
  const response = await fetch(`${SCHWAB_MARKET_BASE}/quotes?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    next: { revalidate: 300 },
  });
  if (!response.ok) throw new Error(`Option quotes request failed: ${response.status}`);
  const body = (await response.json()) as Record<string, Record<string, unknown>>;

  const out: Record<string, SchwabOptionGreeks> = {};
  for (const [symbol, row] of Object.entries(body)) {
    const quote = (row.quote ?? {}) as Record<string, unknown>;
    const ref = (row.reference ?? {}) as Record<string, unknown>;
    const y = num(ref.expirationYear);
    const m = num(ref.expirationMonth);
    const d = num(ref.expirationDay);
    const pad = (n: number) => String(n).padStart(2, "0");
    out[symbol] = {
      delta: num(quote.delta),
      theta: num(quote.theta),
      vega: num(quote.vega),
      expiry: y != null && m != null && d != null ? `${y}-${pad(m)}-${pad(d)}` : null,
      strike: num(ref.strikePrice),
      putCall: ref.contractType === "P" ? "PUT" : ref.contractType === "C" ? "CALL" : null,
      multiplier: num(ref.multiplier),
    };
  }
  return out;
}

export type PriceCandle = {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  datetime: number;
};

export async function getPriceHistory(
  accessToken: string,
  symbol: string,
  periodType: "day" | "month" | "year" | "ytd" = "year",
  period = 1,
  frequencyType: "minute" | "daily" | "weekly" | "monthly" = "daily",
  frequency = 1,
) {
  const params = new URLSearchParams({
    symbol,
    periodType,
    period: String(period),
    frequencyType,
    frequency: String(frequency),
    needPreviousClose: "true",
    // Regular session only. Left unset, Schwab includes pre-market and
    // after-hours prints, so every chart kept moving until ~8pm ET and no
    // longer agreed with the 4pm close the fund is valued at.
    needExtendedHoursData: "false",
  });
  const response = await fetch(`${SCHWAB_MARKET_BASE}/pricehistory?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    next: { revalidate: 180 },
  });
  if (!response.ok) throw new Error(`Price history request failed: ${response.status}`);
  return response.json() as Promise<{ symbol: string; empty: boolean; candles: PriceCandle[] }>;
}

export type SchwabMover = {
  symbol?: string;
  description?: string;
  lastPrice?: number;
  /** Raw Schwab field — dollar change */
  netChange?: number;
  /** Raw Schwab field — decimal ratio (0.1682 = 16.82%), multiply × 100 for display */
  netPercentChange?: number;
  totalVolume?: number;
  volume?: number;
  trades?: number;
  marketShare?: number;
};

export async function getMarketMovers(
  accessToken: string,
  index: "$SPX" | "$DJI" | "$COMPX" | "NASDAQ" | "NYSE" = "$SPX",
  sort: "PERCENT_CHANGE_UP" | "PERCENT_CHANGE_DOWN" | "VOLUME" = "PERCENT_CHANGE_UP",
) {
  const params = new URLSearchParams({ sort, frequency: "0" });
  const encodedIndex = encodeURIComponent(index);
  const response = await fetch(`${SCHWAB_MARKET_BASE}/movers/${encodedIndex}?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    next: { revalidate: 120 },
  });
  if (!response.ok) throw new Error(`Movers request failed: ${response.status}`);
  const data = await response.json();
  return (Array.isArray(data) ? data : data?.screeners ?? []) as SchwabMover[];
}

/** Session hours for a New York date (YYYY-MM-DD); today's by default. */
export async function getMarketHours(accessToken: string, date?: string) {
  // New York's date, not UTC's: after 8pm Eastern the UTC date is already
  // tomorrow, which asked for the next session's hours.
  const today =
    date ??
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  const params = new URLSearchParams({ markets: "equity,option", date: today });
  const response = await fetch(`${SCHWAB_MARKET_BASE}/markets?${params}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    next: { revalidate: 600 },
  });
  if (!response.ok) throw new Error(`Market hours request failed: ${response.status}`);
  return response.json() as Promise<Record<string, Record<string, {
    isOpen: boolean;
    sessionHours?: {
      regularMarket?: { start: string; end: string }[];
      preMarket?: { start: string; end: string }[];
      postMarket?: { start: string; end: string }[];
    };
  }>>>;
}
