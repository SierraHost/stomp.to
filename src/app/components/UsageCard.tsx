import { useEffect, useState } from "react";
import { api, ApiError, type PageUsage } from "../api";
import { Card } from "./ui";

/** Past this share of a limit, a row says what raises it (when something does). */
const NEAR = 0.8;
const n = (x: number) => x.toLocaleString("en-US");

/**
 * Settings → Usage: what the page uses of its plan's limits (people, connections, contacts, today's API and AI-app calls,
 * webhooks and today's webhook deliveries), each as "used of limit". Near a limit, the plan that raises it, when this site sells one.
 */
export function UsageCard({ pageId }: { pageId: string }) {
  const [usage, setUsage] = useState<PageUsage | Error | null>(null);
  useEffect(() => {
    setUsage(null);
    api.usage().then(setUsage, (e) => setUsage(e instanceof ApiError ? e : new Error("Couldn't load this page's usage.")));
  }, [pageId]);

  return (
    <Card title="Usage" description="What this page uses of its limits. API and AI-app calls and webhook deliveries start again at midnight UTC; the editor never counts.">
      {usage instanceof Error ? (
        <p className="text-sm text-red-700">{usage.message}</p>
      ) : !usage ? (
        <p className="text-sm text-neutral-500">Loading…</p>
      ) : (
        <ul className="grid grid-cols-1 gap-2">
          {usage.rows.map((r) => {
            const near = r.limit > 0 ? r.used / r.limit >= NEAR : r.used > 0;
            return (
              <li key={r.key} className="rounded-2xl bg-neutral-50 px-4 py-3 ring-1 ring-black/5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="text-sm font-semibold">{r.label}</span>
                  <span className="text-sm tabular-nums text-neutral-600">
                    {n(r.used)} of {n(r.limit)}
                  </span>
                </div>
                {near && r.raisedBy && <p className="mt-1 text-sm text-neutral-500">{r.raisedBy.trim()}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
