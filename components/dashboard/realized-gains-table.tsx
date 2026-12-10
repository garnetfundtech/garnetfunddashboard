import type { RealizedPosition } from "@/lib/types";

function fmtUsd(n: number) {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
}
function fmtPct(n: number) {
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
}
function fmtDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "America/New_York",
  });
}
function colorClass(n: number) {
  return n > 0 ? "text-pos" : n < 0 ? "text-neg" : "text-ink-2";
}

/**
 * P&L locked in by selling: one row per name, every recorded sale summed.
 * A name sold outright leaves the positions table, and this is where what it
 * made stays visible. Cost is the average cost Schwab carried at the close
 * before each sale.
 */
export function RealizedGainsTable({
  realized,
  heldTickers,
}: {
  realized: RealizedPosition[];
  heldTickers: string[];
}) {
  const held = new Set(heldTickers.map((t) => t.toUpperCase()));
  const total = realized.reduce((s, r) => s + r.realizedPnl, 0);
  const totalCost = realized.reduce((s, r) => s + r.costBasis, 0);
  const totalProceeds = realized.reduce((s, r) => s + r.proceeds, 0);

  const th = "px-3 py-1.5 font-medium";
  const thR = `${th} text-right`;
  const td = "px-3 py-1 text-right tabular-nums";

  return (
    <section className="panel flex min-h-0 flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-line px-3 py-2">
        <div className="min-w-0">
          <p className="caps text-[11px] text-ink-3">Closed &amp; trimmed positions</p>
          <h2 className="whitespace-nowrap text-[15px] font-semibold text-ink">
            Realized P&amp;L{" "}
            <span className="ml-1 text-[13px] font-normal tabular-nums text-ink-3">({realized.length})</span>
          </h2>
        </div>
        <div className="text-right">
          <p className="caps text-[11px] text-ink-3">Total realized</p>
          <p className={`text-[15px] font-semibold tabular-nums ${colorClass(total)}`}>{fmtUsd(total)}</p>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full min-w-[980px] text-[12px]">
          <thead className="bg-paper-3 text-left text-ink-3">
            <tr>
              <th className={th}>Ticker</th>
              <th className={th}>Status</th>
              <th className={thR}>Qty Sold</th>
              <th className={thR}>Avg Cost</th>
              <th className={thR}>Avg Sale</th>
              <th className={thR}>Cost</th>
              <th className={thR}>Proceeds</th>
              <th className={thR}>Realized P&amp;L</th>
              <th className={thR}>Return</th>
              <th className={thR}>Last Sold</th>
            </tr>
          </thead>
          <tbody>
            {realized.length === 0 ? (
              <tr>
                <td colSpan={10} className="px-3 py-6 text-center text-ink-3">
                  No sales recorded yet. Gains and losses appear here once a position is sold or trimmed.
                </td>
              </tr>
            ) : (
              realized.map((r) => (
                <tr key={r.ticker} className="border-b border-line text-ink transition hover:bg-paper-3 last:border-b-0">
                  <td className="px-3 py-1 font-semibold text-ink">{r.ticker}</td>
                  <td className="px-3 py-1 text-ink-2">{held.has(r.ticker) ? "Trimmed, still held" : "Closed"}</td>
                  <td className={td} title={`${r.sales} sale${r.sales === 1 ? "" : "s"}`}>
                    {r.sharesSold.toLocaleString()}
                  </td>
                  <td className={td}>{fmtUsd(r.avgCost)}</td>
                  <td className={td}>{fmtUsd(r.avgSalePrice)}</td>
                  <td className={td}>{fmtUsd(r.costBasis)}</td>
                  <td className={td}>{fmtUsd(r.proceeds)}</td>
                  <td className={`${td} font-medium ${colorClass(r.realizedPnl)}`}>{fmtUsd(r.realizedPnl)}</td>
                  <td className={`${td} ${colorClass(r.realizedPnlPct)}`}>{fmtPct(r.realizedPnlPct)}</td>
                  <td className={`${td} text-ink-2`}>{fmtDate(r.lastSoldAt)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {realized.length > 0 && (
        <div className="flex items-center justify-between border-t border-line px-3 py-1.5 text-[12px] text-ink-3">
          <span className="tabular-nums">
            Cost {fmtUsd(totalCost)} · proceeds {fmtUsd(totalProceeds)}
          </span>
          <span className={`tabular-nums ${colorClass(total)}`}>
            {totalCost > 0 ? fmtPct((total / totalCost) * 100) : "—"} on cost sold
          </span>
        </div>
      )}
    </section>
  );
}
