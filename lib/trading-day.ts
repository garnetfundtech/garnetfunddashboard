/**
 * Which trading day an instant belongs to, now that US equities trade
 * 23 hours a day.
 *
 * The overnight session opens at 8pm New York time and its trades count
 * toward the next day's session. So a fill at 10pm on Tuesday is a
 * Wednesday trade, and Wednesday's day P&L runs from Tuesday's 4pm close
 * from 8pm Tuesday onward. Reading the calendar date instead showed Tuesday's
 * whole move all evening, then zero from midnight until pre-market, while
 * Schwab already showed Wednesday's.
 *
 * Pure date math, no I/O, so the day P&L check and its tests can share it.
 */

/** New York hour (0–23) at which the next day's overnight session opens. */
export const OVERNIGHT_START_HOUR_NY = 20;

/** The New York calendar date of an instant, as YYYY-MM-DD. */
export function nyDate(at: Date | string = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(typeof at === "string" ? new Date(at) : at);
}

/** The New York wall-clock hour (0–23) of an instant. */
export function nyHour(at: Date | string = new Date()): number {
  const h = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    hourCycle: "h23",
  }).format(typeof at === "string" ? new Date(at) : at);
  return Number(h) % 24;
}

/** A YYYY-MM-DD date moved by `days` calendar days. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Whether a YYYY-MM-DD date is a Saturday or Sunday. */
export function isWeekendDate(date: string): boolean {
  const day = new Date(`${date}T12:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

/**
 * The session an instant belongs to, as a New York date: the calendar date
 * until 8pm, the next calendar date from 8pm on. Weekends and holidays are
 * not skipped; the caller checks whether the date has a session at all.
 */
export function sessionDate(at: Date | string = new Date()): string {
  const day = nyDate(at);
  return nyHour(at) >= OVERNIGHT_START_HOUR_NY ? addDays(day, 1) : day;
}
