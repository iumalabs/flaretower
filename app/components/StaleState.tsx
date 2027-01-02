import type { JSX } from "react";
import { formatRelativeTime } from "../lib/format-relative-time.ts";

// specs/029-findings-state-model US2 (FR-009): a row the shown run could not evaluate keeps its
// last known status; this marks it, with the time since when no run could confirm it.
export function StaleMarker({ since }: { since: string | null | undefined }): JSX.Element | null {
  if (!since) return null;
  return (
    <span
      data-testid="stale-marker"
      title={`Not evaluated since ${since}; showing the last known status`}
      style={{
        display: "block",
        marginTop: 4,
        fontFamily: "var(--font-mono)",
        fontSize: "var(--text-meta-size)",
        color: "var(--fg-faint)",
      }}
    >
      stale since {formatRelativeTime(since)}
    </span>
  );
}

export interface LastRun {
  run_id: string;
  evaluated_at: string;
  outcome: "complete" | "partial" | "failed";
}

// FR-002: a failed run does not replace the data shown. Says so, with the time of the data shown.
export function LastRunNotice(
  { lastRun, evaluatedAt }: { lastRun: LastRun | null | undefined; evaluatedAt: string | null },
): JSX.Element | null {
  if (lastRun?.outcome !== "failed") return null;
  return (
    <div
      role="status"
      data-testid="last-run-failed-notice"
      style={{
        margin: "12px 0",
        padding: "10px 14px",
        background: "var(--status-warning-bg)",
        border: "1px solid var(--status-warning-border)",
        color: "var(--fg-secondary)",
        fontSize: "var(--text-body-size)",
      }}
    >
      The latest run ({formatRelativeTime(lastRun.evaluated_at)}) failed. {evaluatedAt
        ? `Showing data from the last successful run, ${formatRelativeTime(evaluatedAt)}.`
        : "No successful run yet."}
    </div>
  );
}
