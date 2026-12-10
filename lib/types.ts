import type { ClassYear } from "@/lib/class-years";

export type UserRole = "developer" | "admin" | "pm" | "risk_manager" | "senior_analyst" | "analyst" | "faculty";

/** Whether a self-signed-up account has been let in by an admin yet. */
export type ApprovalStatus = "pending" | "approved" | "rejected";

export type PitchStage =
  | "idea"
  | "in_research"
  | "pitched"
  | "voted"
  | "position"
  | "rejected";

export type ThesisStatus = "active" | "under_review" | "became_position" | "rejected";

export type PitchRow = {
  id: string;
  ticker: string;
  analystId: string;
  analystName: string;
  thesis: string;
  stage: PitchStage;
  researchId: string | null;
  positionSymbol: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
};

export type WatchlistRow = {
  id: string;
  ticker: string;
  addedBy: string;
  adderName: string;
  pitchId: string | null;
  analystTarget: string | null;
  notes: string | null;
  createdAt: string;
};

// ── Market / Portfolio types ──────────────────────────────────────────────────

export type IndexQuote = {
  symbol: string;
  label: string;
  lastPrice: number;
  change: number;
  pctChange: number;
  high: number;
  low: number;
};

export type MarketSession = "pre" | "regular" | "post" | "closed";

export type MarketOverview = {
  isOpen: boolean;
  session: MarketSession;
  sessionStart: string | null;
  sessionEnd: string | null;
  indices: IndexQuote[];
  gainers: Mover[];
  losers: Mover[];
  fetchedAt: string;
};

export type Mover = {
  symbol?: string;
  description?: string;
  lastPrice?: number;
  change?: number;
  percentChange?: number;
  totalVolume?: number;
  direction?: string;
};

export type LivePosition = {
  ticker: string;
  name: string;
  assetType: string;
  quantity: number;
  avgCost: number;
  currentPrice: number;
  marketValue: number;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
  dayPnl: number;
  dayPnlPct: number;
  weight: number;
  /** Populated when sector data is available (e.g. from FMP) */
  sector?: string;
  /** "long" or "short" — derived from Schwab long/short quantity. Defaults to long. */
  side?: "long" | "short";
  /** Options only, straight from the broker's instrument block. Absent for
   *  every other asset class; never inferred. [Risk spec §3.1] */
  optionMultiplier?: number;
  underlyingSymbol?: string;
  putCall?: "PUT" | "CALL";
  /** Fixed income only: individual debt securities are held to maturity. */
  maturityDate?: string;
  /** Futures only: contract multiplier, straight from the broker. Never
   *  inferred — without it the notional cannot be computed [Risk spec §6]. */
  futuresMultiplier?: number;
  /** Set when the broker's implied price matched no quote and the position
   *  was repriced from the quote: the price the broker had. */
  brokerPrice?: number;
  /** Set when the broker's day P&L disagreed with the quote's move and was
   *  replaced by it: the day P&L the broker had. */
  brokerDayPnl?: number;
};

/** What the fund made or lost selling one name, every recorded sale summed. */
export type RealizedPosition = {
  ticker: string;
  sharesSold: number;
  /** Dollars received for the units sold. */
  proceeds: number;
  /** Dollars those units cost. */
  costBasis: number;
  realizedPnl: number;
  realizedPnlPct: number;
  /** Average sale price and cost per unit, in the instrument's quoted price. */
  avgSalePrice: number;
  avgCost: number;
  /** Number of filled sell orders behind the row. */
  sales: number;
  lastSoldAt: string;
};

export type PortfolioSummary = {
  liquidationValue: number;
  cashAvailable: number;
  longMarketValue: number;
  /** Absolute dollar value of the short book (positive). 0 when long-only. */
  shortMarketValue: number;
  /** Longs plus shorts, in dollars — the gross book. */
  grossMarketValue: number;
  /** Longs minus shorts, in dollars — the net book. */
  netMarketValue: number;
  unrealizedPnl: number;
  realizedPnl: number;
  /** Realized P&L by name, from every recorded sale; biggest gain first. */
  realizedPositions: RealizedPosition[];
  /** NAV less the capital contributed (Risk Admin setting): the fund's actual
   *  gain or loss, income and fees included. null when it is not configured. */
  totalPnl: number | null;
  /** The capital contributed — what Total P&L is measured against. */
  capitalBase: number | null;
  dayPnl: number;
  positionCount: number;
  positions: LivePosition[];
  accountNumber: string | null;
  verifiedAt: string;
  /** Pulled explicitly as a discrete broker field rather than derived from the
   *  cash balance, because any debit is a red alert [Risk spec §3.2, §4.1].
   *  null means the broker did not report it — which must read as "unknown",
   *  never as zero. */
  marginBalance: number | null;
  /** Excess liquidity, the leading indicator for a debit balance. */
  availableFunds: number | null;
};

export type BenchmarkCandle = { date: string; value: number };

export type StoredAnalysis = {
  bull: string;
  bear: string;
  comps: string[];
  sizeRange: string;
};

export type ResearchItem = {
  id: string;
  title: string;
  author: string;
  ticker: string;
  updatedAt: string;
  createdBy: string | null;
  uploaderRole: UserRole;
  filePath?: string;
  viewUrl?: string;
  downloadUrl?: string;
  sector: string | null;
  thesisStatus: ThesisStatus;
  analystName: string | null;
  aiAnalysis: StoredAnalysis | null;
};

/**
 * The categories a resource can be filed under — the file_category enum in
 * 0001_initial.sql, in the order the pickers list it.
 *
 * One list, so the upload form, the edit form and the server can't drift
 * apart. They had: the upload form offered a fourth category this type didn't
 * admit, and the edit form offered none at all, which is how editing a
 * resource's title quietly refiled it as training.
 */
export const RESOURCE_CATEGORIES = [
  "training",
  "pitch",
  "playbook",
  "research",
  "recruiting", // needs migration 0038
] as const;

export type ResourceCategory = (typeof RESOURCE_CATEGORIES)[number];

/** Whether a submitted value is one the database will actually accept. */
export function isResourceCategory(value: unknown): value is ResourceCategory {
  return (
    typeof value === "string" &&
    (RESOURCE_CATEGORIES as readonly string[]).includes(value)
  );
}

export type ResourceItem = {
  id: string;
  title: string;
  category: ResourceCategory;
  updatedAt: string;
};

export type FundUser = {
  id: string;
  fullName: string;
  role: UserRole;
  classYear: ClassYear | null;
  isOnline: boolean;
  lastSeenAt: string | null;
};
