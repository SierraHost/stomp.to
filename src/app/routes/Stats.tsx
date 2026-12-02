import { useEffect, useState } from "react";
import { api, ApiError, type PageView, type Stats, type StatsRange, statsQuery, type WeeklySummary } from "../api";
import { Card, cx, Toggle, UiIcon, useToast } from "../components/ui";

const flag = (cc: string) =>
  /^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)) : "🌐";
const regionName = (cc: string) => {
  try {
    return /^[A-Z]{2}$/.test(cc) ? (new Intl.DisplayNames(undefined, { type: "region" }).of(cc) ?? cc) : "Unknown";
  } catch {
    return cc;
  }
};
const pct = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(1)}%` : "–");

function SummaryCard({ summary, digest, setDigest }: { summary: WeeklySummary | null; digest: boolean; setDigest: (on: boolean) => void }) {
  const toast = useToast();
  const toggle = async (on: boolean) => {
    setDigest(on);
    try {
      await api.setDigest(on);
      toast(on ? "Monday emails are on" : "Monday emails are off");
    } catch (err) {
      setDigest(!on);
      toast(err instanceof ApiError ? err.message : "Couldn't save that.", "error");
    }
  };
  return (
    <Card className="bg-[linear-gradient(135deg,#f1ffd4,#ffffff_60%)]">
      <div className="flex items-start gap-3">
        <UiIcon name="sparkles" className="mt-0.5 size-5 shrink-0" />
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-bold tracking-tight">
            Your week{summary ? `, from ${new Date(`${summary.weekStart}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" })}` : ""}
          </h2>
          <p className="mt-1 text-sm leading-relaxed text-neutral-700">
            {summary ? summary.text : "Every Monday, AI writes a short summary of how your page did and what to try next. Your first one arrives after a week of visits."}
          </p>
        </div>
      </div>
      <div className="mt-4 flex items-center justify-between gap-3 border-t border-black/5 pt-3 text-sm">
        <span className="font-semibold">Email me this every Monday</span>
        <Toggle checked={digest} onChange={(v) => void toggle(v)} label="Email me the weekly summary" />
      </div>
    </Card>
  );
}

type Preset = "7" | "30" | "90" | "365" | "all" | "custom";
const PRESETS: [Preset, string][] = [
  ["7", "7 days"],
  ["30", "30 days"],
  ["90", "90 days"],
  ["365", "12 months"],
  ["all", "All time"],
  ["custom", "Custom"],
];
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const shortDay = (day: string, withYear = false) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", ...(withYear && { year: "numeric" }), timeZone: "UTC" });

type Point = { label: string; a: number; b: number };
/** Days for short ranges, weeks for up to about a year, months beyond: readable on a 360px phone. */
function buckets<T extends { day: string }>(rows: T[], a: (r: T) => number, b: (r: T) => number): Point[] {
  const size = rows.length <= 62 ? "day" : rows.length <= 400 ? "week" : "month";
  if (size === "day") return rows.map((r) => ({ label: shortDay(r.day), a: a(r), b: b(r) }));
  const out = new Map<string, Point>();
  rows.forEach((r, i) => {
    const key = size === "week" ? String(Math.floor(i / 7)) : r.day.slice(0, 7);
    const label = size === "week" ? `Week of ${shortDay(r.day)}` : new Date(`${r.day.slice(0, 7)}-01T00:00:00Z`).toLocaleDateString(undefined, { month: "short", year: "numeric", timeZone: "UTC" });
    const p = out.get(key) ?? { label, a: 0, b: 0 };
    p.a += a(r);
    p.b += b(r);
    out.set(key, p);
  });
  return [...out.values()];
}

/** Bars you can hover or tap; the picked bar's numbers show under the chart. */
function BarChart({ points, unitA, unitB, label }: { points: Point[]; unitA: string; unitB?: string; label: string }) {
  const [picked, setPicked] = useState<number | null>(null);
  const max = Math.max(1, ...points.map((p) => p.a));
  const p = picked !== null ? points[picked] : null;
  return (
    <div>
      <div className={cx("flex h-40 items-end justify-center", points.length > 31 ? "gap-px" : "gap-[3px]")} role="img" aria-label={label} onMouseLeave={() => setPicked(null)}>
        {points.map((pt, i) => (
          <button
            key={i}
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            className="flex h-full min-w-0 max-w-12 flex-1 items-end"
            onMouseEnter={() => setPicked(i)}
            onClick={() => setPicked(i)}
          >
            <span className={cx("w-full rounded-t-[3px] transition", picked === i ? "bg-lime" : "bg-neutral-950")} style={{ height: `${Math.max(2, (pt.a / max) * 100)}%`, opacity: pt.a ? 1 : 0.12 }} />
          </button>
        ))}
      </div>
      <p className="mt-2 min-h-5 text-sm text-neutral-600" aria-live="polite">
        {p ? (
          <>
            <b className="text-neutral-950">{p.label}</b>: {p.a} {unitA}
            {unitB !== undefined && `, ${p.b} ${unitB}`}
          </>
        ) : points.length ? (
          `${points[0]!.label} – ${points[points.length - 1]!.label}. Tap a bar for its numbers.`
        ) : null}
      </p>
    </div>
  );
}

export function StatsPage({ page, digest, setDigest }: { page: PageView; digest: boolean; setDigest: (on: boolean) => void }) {
  const [preset, setPreset] = useState<Preset>("7");
  const [from, setFrom] = useState(isoDay(Date.now() - 29 * 86_400_000));
  const [to, setTo] = useState(isoDay(Date.now()));
  const [block, setBlock] = useState<string | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<WeeklySummary | null | undefined>(undefined);
  useEffect(() => {
    api.summary().then(
      (r) => setSummary(r.summary),
      () => setSummary(null),
    );
  }, []);
  // The first time, nothing shows under the date range until the summary and the numbers are both in, so cards of
  // different heights don't arrive one by one and push each other down. Later range changes keep the layout.
  const [shown, setShown] = useState(false);
  if (!shown && summary !== undefined && (stats || error)) setShown(true);
  const customOk = from <= to;
  const range: StatsRange = preset === "all" ? { all: true } : preset === "custom" ? { from, to } : { days: Number(preset) };
  const key = `${statsQuery(range)}|${block ?? ""}`;

  useEffect(() => {
    if (preset === "custom" && !customOk) return;
    let current = true;
    setStats(null);
    setError(null);
    api.stats(range, block ?? undefined).then(
      (s) => current && setStats(s),
      (e) => current && setError(e instanceof ApiError ? e.message : "Couldn't load your stats. Refresh to try again."),
    );
    return () => {
      current = false;
    };
  }, [key, page.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const detail = block && stats?.block;
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5">
      <div className="flex flex-col gap-3">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight">Stats</h1>
          <p className="text-sm text-neutral-500">Cookieless and private: we count visits, we never track visitors. Kept for as long as your page exists.</p>
        </div>
        <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1" role="radiogroup" aria-label="Date range">
          {PRESETS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={preset === id}
              onClick={() => setPreset(id)}
              className={cx("h-10 shrink-0 rounded-full px-4 text-sm font-semibold ring-1 transition", preset === id ? "bg-neutral-950 text-white ring-neutral-950" : "bg-white text-neutral-700 ring-black/10 hover:ring-black/25")}
            >
              {label}
            </button>
          ))}
        </div>
        {preset === "custom" && (
          <div className="flex flex-wrap items-end gap-2">
            <label className="grid gap-1 text-xs font-semibold text-neutral-600">
              From
              <input type="date" className="h-11 rounded-xl bg-white px-3 text-base ring-1 ring-black/10 sm:text-sm" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
            </label>
            <label className="grid gap-1 text-xs font-semibold text-neutral-600">
              To
              <input type="date" className="h-11 rounded-xl bg-white px-3 text-base ring-1 ring-black/10 sm:text-sm" value={to} min={from} max={isoDay(Date.now())} onChange={(e) => setTo(e.target.value)} />
            </label>
            {!customOk && <p className="pb-3 text-sm font-semibold text-red-600">Pick a start date before the end date.</p>}
          </div>
        )}
      </div>

      {!shown ? (
        <p className="text-sm text-neutral-500" aria-busy="true">
          Loading…
        </p>
      ) : (
        <>
          <SummaryCard summary={summary ?? null} digest={digest} setDigest={setDigest} />

          {error && <p className="rounded-2xl bg-red-50 px-4 py-3 text-sm font-medium text-red-700">{error}</p>}

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              ["Views", stats?.totals.views],
              ["Clicks", stats?.totals.clicks],
              ["Click rate", stats ? pct(stats.totals.clicks, stats.totals.views) : undefined],
              ["QR scans", stats?.totals.qrScans],
            ].map(([label, value]) => (
              <div key={label} className="rounded-3xl bg-white p-5 ring-1 ring-black/5">
                <div className="text-sm font-semibold text-neutral-500">{label}</div>
                <div className="mt-1 text-3xl font-extrabold tabular-nums tracking-tight">{value ?? "…"}</div>
              </div>
            ))}
          </div>

          {detail ? (
            <Card>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-semibold uppercase tracking-wider text-neutral-500">Link</div>
                  <h2 className="truncate text-lg font-bold">{detail.label}</h2>
                  <p className="text-sm text-neutral-500">
                    <b className="text-neutral-950">{detail.clicks}</b> clicks · {pct(detail.clicks, stats!.totals.views)} of views
                  </p>
                </div>
                <button type="button" onClick={() => setBlock(null)} className="h-9 shrink-0 rounded-full bg-neutral-100 px-3.5 text-sm font-semibold hover:bg-neutral-200">
                  All links
                </button>
              </div>
              <div className="mt-4">
                <BarChart points={buckets(detail.daily, (d) => d.clicks, () => 0)} unitA="clicks" label={`Bar chart of clicks on ${detail.label}`} />
              </div>
              {detail.countries.length > 0 && (
                <ul className="mt-4 flex flex-col gap-2 border-t border-black/5 pt-4">
                  {detail.countries.map((c) => (
                    <li key={c.country} className="flex items-center justify-between gap-3 text-sm">
                      <span className="truncate font-medium">
                        {flag(c.country)} {regionName(c.country)}
                      </span>
                      <b className="tabular-nums">{c.clicks}</b>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          ) : (
            <Card title="Views">
              {stats && <BarChart points={buckets(stats.daily, (d) => d.views, (d) => d.clicks)} unitA="views" unitB="clicks" label="Bar chart of views" />}
              {!stats && <div className="h-40" />}
            </Card>
          )}

          <div className="grid gap-5 md:grid-cols-2">
            <Card title="Top links">
              {stats && stats.blocks.length === 0 && <p className="text-sm text-neutral-500">No clicks yet. Share your link!</p>}
              <ul className="-mx-2 flex flex-col">
                {stats?.blocks.map((b) => (
                  <li key={b.id}>
                    <button
                      type="button"
                      onClick={() => setBlock(b.id)}
                      aria-label={`See clicks on ${b.label}`}
                      className={cx("flex min-h-11 w-full items-center justify-between gap-3 rounded-xl px-2 text-left text-sm hover:bg-neutral-50", block === b.id && "bg-neutral-100")}
                    >
                      <span className="truncate font-medium">{b.label}</span>
                      <span className="shrink-0 tabular-nums text-neutral-500">
                        <b className="text-neutral-950">{b.clicks}</b> · {pct(b.clicks, stats.totals.views)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </Card>
            <Card title="Top countries">
              {stats && stats.countries.length === 0 && <p className="text-sm text-neutral-500">No visits yet.</p>}
              <ul className="flex flex-col gap-2">
                {stats?.countries.map((c) => (
                  <li key={c.country} className="flex items-center justify-between gap-3 text-sm">
                    <span className="truncate font-medium">
                      {flag(c.country)} {regionName(c.country)}
                    </span>
                    <b className="tabular-nums">{c.views}</b>
                  </li>
                ))}
              </ul>
            </Card>
          </div>

          <a
            href={`/api/page/stats.csv?${statsQuery(range)}`}
            download
            className={cx("inline-flex h-11 items-center gap-2 self-start rounded-full bg-white px-5 text-sm font-semibold ring-1 ring-black/10 hover:bg-neutral-50", preset === "custom" && !customOk && "pointer-events-none opacity-40")}
          >
            <UiIcon name="download" className="size-4" /> Download CSV
            {stats && <span className="font-normal text-neutral-500">({shortDay(stats.from, true)} – {shortDay(stats.to, true)})</span>}
          </a>
        </>
      )}
    </div>
  );
}
