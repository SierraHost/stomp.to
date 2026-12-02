/** @jsxImportSource hono/jsx */
import { raw } from "hono/html";
import { ADMIN_RANGES, type Pair, type PlatformStats } from "../services/admin";
import type { EmailStats } from "../services/emailLog";

/**
 * The operator dashboard (/admin): stomp.to's growth and health on one server-rendered page. Charts are plain SVG
 * columns, each with a table view; a small script adds hover tooltips. Colors follow the dataviz reference palette
 * (one series hue, recessive chrome), with light and dark steps of their own.
 */

const CSS = `
:root{color-scheme:light;--plane:#f9f9f9;--surface:#fff;--ink:#191919;--ink2:#666;--grid:#e7e7e7;--axis:#c2c2c2;--ring:rgba(11,11,11,.10);
--series:#257de0;--up:#006c10;--down:#c42b2c;--warn:#8a5a00;--warnbg:#fff5dc}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--plane:#0b0b0b;--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;
--axis:#474747;--ring:rgba(255,255,255,.10);--series:#338ced;--up:#53c556;--down:#eb6263;--warn:#fbb315;--warnbg:#2b2310}}
*{box-sizing:border-box}
body{margin:0;background:var(--plane);color:var(--ink);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:inherit}
.wrap{max-width:1120px;margin:0 auto;padding:24px 20px 64px}
header{display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px;margin-bottom:20px}
header h1{font-size:20px;margin:0;letter-spacing:-.01em}
.muted{color:var(--ink2)}
.small{font-size:13px}
.ranges{display:flex;gap:4px;background:var(--surface);border:1px solid var(--ring);border-radius:999px;padding:3px}
.ranges a{text-decoration:none;padding:5px 12px;border-radius:999px;font-size:14px;color:var(--ink2)}
.ranges a[aria-current]{background:var(--ink);color:var(--surface);font-weight:600}
.ranges a:not([aria-current]):hover{background:var(--grid)}
.updated{margin-left:auto}
.card{background:var(--surface);border:1px solid var(--ring);border-radius:14px;padding:18px 20px}
.hero{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px 20px;margin-bottom:16px}
.hero>*{min-width:0}
.hero .big{font-size:56px;font-weight:650;letter-spacing:-.03em;line-height:1}
.tiles{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px;margin-bottom:16px}
.tile .label{font-size:13px;color:var(--ink2)}
.tile .value{font-size:26px;font-weight:600;letter-spacing:-.01em;margin:2px 0}
.delta{font-size:13px;color:var(--ink2)}
.delta.up{color:var(--up)}
.delta.down{color:var(--down)}
.charts{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;margin-bottom:16px}
.card{min-width:0}
.scroll{overflow-x:auto}
.card h2{font-size:15px;margin:0 0 2px}
.card h2+.muted{margin:0 0 10px}
svg.chart{display:block;width:100%;min-width:640px;height:auto;overflow:visible}
svg text{fill:var(--ink2);font-size:13px;font-variant-numeric:tabular-nums}
svg text.peak{fill:var(--ink);font-weight:600}
.grid-line{stroke:var(--grid);stroke-width:1}
.base-line{stroke:var(--axis);stroke-width:1}
.bar{fill:var(--series)}
.hit{fill:transparent}
.hit:hover+.bar,.col:hover .bar{opacity:.75}
details{margin-top:8px}
summary{cursor:pointer;font-size:13px;color:var(--ink2)}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--grid)}
th{font-weight:600;color:var(--ink2);font-size:12px;text-transform:uppercase;letter-spacing:.04em}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
tr:last-child td{border-bottom:0}
.two{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:12px;margin-bottom:16px}
.list{margin:0;padding:0;list-style:none}
.list li{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid var(--grid)}
.list li:last-child{border-bottom:0}
.flag{display:inline-block;font-size:12px;font-weight:600;color:var(--warn);background:var(--warnbg);border-radius:6px;padding:1px 7px}
.empty{color:var(--ink2);font-size:14px;margin:4px 0}
#tip{position:fixed;pointer-events:none;background:var(--surface);color:var(--ink);border:1px solid var(--ring);border-radius:8px;
padding:6px 10px;font-size:13px;box-shadow:0 4px 16px rgba(0,0,0,.12);display:none;z-index:9;white-space:nowrap}
#tip b{display:block;font-size:14px}
@media (max-width:900px){.tiles{grid-template-columns:repeat(2,minmax(0,1fr))}.two{grid-template-columns:minmax(0,1fr)}.updated{margin-left:0;width:100%}}
`;

/** Shows one tooltip for whichever chart column is under the pointer; text only (textContent), value first. */
const TIP_SCRIPT = `
(() => {
  const tip = document.getElementById("tip");
  const show = (el, x, y) => {
    tip.replaceChildren();
    const v = document.createElement("b");
    v.textContent = el.dataset.v;
    tip.append(v, document.createTextNode(el.dataset.l));
    tip.style.display = "block";
    const w = tip.offsetWidth;
    tip.style.left = Math.min(Math.max(8, x - w / 2), innerWidth - w - 8) + "px";
    tip.style.top = (y - tip.offsetHeight - 12) + "px";
  };
  // On narrow screens a chart scrolls sideways; start it at the newest day.
  document.querySelectorAll(".scroll.end").forEach((el) => (el.scrollLeft = el.scrollWidth));
  document.querySelectorAll(".col").forEach((el) => {
    el.addEventListener("pointermove", (e) => show(el, e.clientX, e.clientY));
    el.addEventListener("pointerleave", () => (tip.style.display = "none"));
  });
})();
`;

const nf = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
/** In full under 10,000 (1,284), compact above (12.9K). */
export const fmt = (n: number) => (Math.abs(n) < 10_000 ? nf.format(n) : compact.format(n));
const shortDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const dateOf = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

let regions: Intl.DisplayNames | null = null;
function countryName(code: string): string {
  if (!code) return "Unknown";
  try {
    regions ??= new Intl.DisplayNames(["en"], { type: "region" });
    return regions.of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

const AI_LABELS: Record<string, string> = {
  "ai:build": "AI page drafts",
  "ai:photo": "AI profile photos",
  "ai:guard:text": "Text safety checks",
  "ai:guard:image": "Photo safety checks",
  "ai:guard:listing": "Listing safety checks",
};

/** "▲ 12% vs previous 30 days": the arrow and the words carry the direction, the color only repeats it (green when the change is good: fewer abuse reports, more of everything else). */
function Delta({ pair, days, upIsGood = true }: { pair: Pair; days: number; upIsGood?: boolean }) {
  const against = `vs previous ${days} days`;
  if (pair.now === pair.before) return <div class="delta">No change {against}</div>;
  const up = pair.now > pair.before;
  const tone = up === upIsGood ? "up" : "down";
  if (pair.before === 0) return <div class={`delta ${tone}`}>▲ Up from 0 {against}</div>;
  const pct = Math.round(((pair.now - pair.before) / pair.before) * 100);
  return (
    <div class={`delta ${tone}`}>
      {up ? "▲" : "▼"} {Math.abs(pct)}% {against}
    </div>
  );
}

function Tile({ label, pair, days, upIsGood, note }: { label: string; pair: Pair; days: number; upIsGood?: boolean; note?: string }) {
  return (
    <div class="card tile">
      <div class="label">{label}</div>
      <div class="value">{fmt(pair.now)}</div>
      {note ? <div class="delta">{note}</div> : <Delta pair={pair} days={days} upIsGood={upIsGood} />}
    </div>
  );
}

/** A clean axis top and step (1, 2 or 5 times a power of ten) for four or so gridlines. */
export function niceScale(max: number): { top: number; step: number } {
  if (max <= 0) return { top: 4, step: 1 };
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = Math.max(1, (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag);
  return { top: Math.ceil(max / step) * step, step };
}

/** A column with a 4px rounded top and a square foot on the baseline. */
function columnPath(x: number, w: number, top: number, base: number): string {
  const h = base - top;
  const r = Math.min(4, w / 2, h);
  return `M${x},${base}V${top + r}Q${x},${top} ${x + r},${top}H${x + w - r}Q${x + w},${top} ${x + w},${top + r}V${base}Z`;
}

/** One series of daily counts as columns, with a table view below it. */
function ColumnChart({ title, note, unit, points }: { title: string; note: string; unit: string; points: { day: string; value: number }[] }) {
  const W = 960;
  const H = 220;
  const left = 44;
  const right = 6;
  const top = 20;
  const bottom = 26;
  const plotW = W - left - right;
  const plotH = H - top - bottom;
  const base = top + plotH;
  const max = Math.max(0, ...points.map((p) => p.value));
  const scale = niceScale(max);
  const slot = plotW / Math.max(1, points.length);
  const bw = Math.min(24, Math.max(1, slot - 2));
  const ticks = Array.from({ length: scale.top / scale.step + 1 }, (_, i) => i * scale.step);
  const peak = max > 0 ? points.findIndex((p) => p.value === max) : -1;
  const y = (v: number) => base - (v / scale.top) * plotH;
  const labelAt = [0, Math.floor((points.length - 1) / 2), points.length - 1];
  const total = points.reduce((s, p) => s + p.value, 0);
  return (
    <div class="card">
      <h2>{title}</h2>
      <p class="muted small">{note}</p>
      <div class="scroll end">
      <svg class="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${title}: ${fmt(total)} in ${points.length} days, peak ${fmt(max)}`}>
        {ticks.map((t) => (
          <g>
            <line class={t === 0 ? "base-line" : "grid-line"} x1={left} x2={W - right} y1={y(t)} y2={y(t)} />
            <text x={left - 8} y={y(t) + 4} text-anchor="end">
              {fmt(t)}
            </text>
          </g>
        ))}
        {points.map((p, i) => {
          const x = left + i * slot + (slot - bw) / 2;
          return (
            <g class="col" data-v={`${fmt(p.value)} ${unit}`} data-l={shortDay(p.day)}>
              <rect class="hit" x={left + i * slot} y={top} width={slot} height={plotH} />
              {p.value > 0 && <path class="bar" d={columnPath(x, bw, y(p.value), base)} />}
              {i === peak && (
                <text class="peak" x={x + bw / 2} y={y(p.value) - 6} text-anchor="middle">
                  {fmt(p.value)}
                </text>
              )}
            </g>
          );
        })}
        {[...new Set(labelAt)].map((i) => (
          <text x={left + i * slot + slot / 2} y={H - 4} text-anchor={i === 0 ? "start" : i === points.length - 1 ? "end" : "middle"}>
            {shortDay(points[i]!.day)}
          </text>
        ))}
      </svg>
      </div>
      <details>
        <summary>Table</summary>
        <table>
          <thead>
            <tr>
              <th>Day</th>
              <th class="n">{unit}</th>
            </tr>
          </thead>
          <tbody>
            {[...points].reverse().map((p) => (
              <tr>
                <td>{shortDay(p.day)}</td>
                <td class="n">{nf.format(p.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

const PageLink = ({ handle, name }: { handle: string; name: string }) => (
  <>
    <a href={`/${handle}`} target="_blank" rel="noopener">
      {handle}
    </a>
    {name && name !== handle && <span class="muted small"> {name}</span>}
  </>
);

const pct = (n: number, of: number) => (of ? `${Math.round((n / of) * 100)}%` : "–");
const sentAt = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

/** Every email stomp.to sent in the range, by kind, with opens and clicks for the tracked ones, and the latest 50. */
function EmailsCard({ emails, days }: { emails: EmailStats; days: number }) {
  return (
    <section class="card emails">
      <h2>Emails</h2>
      <p class="muted small">
        Every email stomp.to sent in the last {days} days. Getting-started and Monday emails count opens and clicks. Opens are rough: Apple Mail and
        some other apps load the image by themselves, so they count as opened. Clicks are the number to trust. "Started page" credits the last
        getting-started email someone got before adding their first block. Delivery and bounces are in Cloudflare: Compute, Email Service, Email
        Sending, Analytics. The log keeps 90 days.
      </p>
      {emails.kinds.length ? (
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th>Email</th>
                <th class="n">Sent</th>
                <th class="n">Opened</th>
                <th class="n">Clicked</th>
                <th class="n">Started page</th>
              </tr>
            </thead>
            <tbody>
              {emails.kinds.map((k) => (
                <tr>
                  <td>{k.label}</td>
                  <td class="n">{fmt(k.sent)}</td>
                  <td class="n">{k.tracked ? `${fmt(k.opened)} · ${pct(k.opened, k.sent)}` : "–"}</td>
                  <td class="n">{k.tracked ? `${fmt(k.clicked)} · ${pct(k.clicked, k.sent)}` : "–"}</td>
                  <td class="n">{k.kind.startsWith("start-") ? `${fmt(k.started)} · ${pct(k.started, k.sent)}` : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p class="empty">No emails in this range.</p>
      )}
      <h2 style="margin-top:16px">Latest emails</h2>
      {emails.recent.length ? (
        <div class="scroll">
          <table>
            <thead>
              <tr>
                <th>Sent (UTC)</th>
                <th>Email</th>
                <th>To</th>
                <th>Subject</th>
                <th>Opened</th>
                <th>Clicked</th>
              </tr>
            </thead>
            <tbody>
              {emails.recent.map((r) => (
                <tr>
                  <td class="muted small">{sentAt(r.sentAt)}</td>
                  <td>{r.label}</td>
                  <td>{r.to}</td>
                  <td class="muted small">{r.subject}</td>
                  <td>{r.tracked ? (r.opened ? "Yes" : "No") : "–"}</td>
                  <td>{r.tracked ? (r.clicked ? "Yes" : "No") : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p class="empty">No emails yet.</p>
      )}
    </section>
  );
}

export function AdminPage({ stats, emails }: { stats: PlatformStats; emails: EmailStats }) {
  const { days, totals, range, health } = stats;
  const updated = new Date(stats.generatedAt).toISOString().slice(11, 16);
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex, nofollow" />
        <title>Dashboard | stomp.to</title>
        <link rel="icon" href="/favicon.svg" />
        <style>{raw(CSS)}</style>
      </head>
      <body>
        <div class="wrap">
          <header>
            <h1>stomp.to dashboard</h1>
            <nav class="ranges" aria-label="Date range">
              {ADMIN_RANGES.map((d) => (
                <a href={`/admin?days=${d}`} aria-current={d === days ? "page" : undefined}>
                  Last {d} days
                </a>
              ))}
            </nav>
            <span class="updated muted small">
              Live from the database, {updated} UTC · <a href={`/admin?days=${days}`}>Refresh</a>
            </span>
          </header>

          <section class="card hero">
            <div>
              <div class="muted small">Pages on stomp.to</div>
              <div class="big">{fmt(totals.pages)}</div>
            </div>
            <div class="muted">
              {fmt(totals.accounts)} accounts · {fmt(totals.pagesWithBlocks)} pages have at least one block · {fmt(totals.blocks)} blocks ·{" "}
              {fmt(totals.subscribers)} confirmed subscribers
            </div>
          </section>

          <section class="tiles" aria-label={`Last ${days} days`}>
            <Tile label="New accounts" pair={range.accounts} days={days} />
            <Tile label="New pages" pair={range.pages} days={days} />
            <Tile label="Owners who signed in" pair={{ now: totals.signedIn30, before: totals.signedIn30 }} days={days} note="In the last 30 days, whatever the range" />
            <Tile label="Pages edited" pair={range.edited} days={days} />
            <Tile label="Pages with views" pair={range.viewedPages} days={days} />
            <Tile label="Page views" pair={range.views} days={days} />
            <Tile label="Link clicks" pair={range.clicks} days={days} />
            <Tile label="New subscribers" pair={range.subscribers} days={days} />
            <Tile label="Messages to owners" pair={range.messages} days={days} />
            <Tile label="Abuse reports" pair={range.reports} days={days} upIsGood={false} />
          </section>

          <section class="charts">
            <ColumnChart
              title="New pages per day"
              note="Handles claimed each day (UTC)."
              unit="new pages"
              points={stats.daily.map((d) => ({ day: d.day, value: d.pages }))}
            />
            <ColumnChart
              title="Page views per day"
              note="Visits to every page on stomp.to, bots left out."
              unit="views"
              points={stats.daily.map((d) => ({ day: d.day, value: d.views }))}
            />
            <ColumnChart
              title="Link clicks per day"
              note="Taps on links, buttons and social icons across every page."
              unit="clicks"
              points={stats.daily.map((d) => ({ day: d.day, value: d.clicks }))}
            />
          </section>

          <section class="two">
            <div class="card">
              <h2>Top pages</h2>
              <p class="muted small">Most viewed in the last {days} days.</p>
              {stats.topPages.length ? (
                <div class="scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Page</th>
                      <th class="n">Views</th>
                      <th class="n">Clicks</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.topPages.map((p) => (
                      <tr>
                        <td>
                          <PageLink handle={p.handle} name={p.name} />
                        </td>
                        <td class="n">{fmt(p.views)}</td>
                        <td class="n">{fmt(p.clicks)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              ) : (
                <p class="empty">No views yet in this range.</p>
              )}
            </div>
            <div class="card">
              <h2>Newest pages</h2>
              <p class="muted small">The last 12 handles claimed, with their all-time views.</p>
              {stats.newestPages.length ? (
                <div class="scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Page</th>
                      <th>Created</th>
                      <th class="n">Blocks</th>
                      <th class="n">Views</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.newestPages.map((p) => (
                      <tr>
                        <td>
                          <PageLink handle={p.handle} name={p.name} />
                        </td>
                        <td class="muted small">{dateOf(p.createdAt)}</td>
                        <td class="n">{fmt(p.blocks)}</td>
                        <td class="n">{fmt(p.views)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              ) : (
                <p class="empty">No pages yet.</p>
              )}
            </div>
          </section>

          <section class="two">
            <div class="card">
              <h2>Where visitors are</h2>
              <p class="muted small">Page views by country, last {days} days.</p>
              {stats.countries.length ? (
                <table>
                  <thead>
                    <tr>
                      <th>Country</th>
                      <th class="n">Views</th>
                      <th class="n">Share</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.countries.map((c) => (
                      <tr>
                        <td>{countryName(c.country)}</td>
                        <td class="n">{fmt(c.views)}</td>
                        <td class="n">{range.views.now ? `${Math.round((c.views / range.views.now) * 100)}%` : ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p class="empty">No views yet in this range.</p>
              )}
            </div>
            <div class="card">
              <h2>Health</h2>
              <p class="muted small">Things that may need a look.</p>
              <ul class="list">
                <li>
                  <span>Newsletter deliveries waiting</span>
                  <span>
                    {fmt(health.deliveries.waiting)}
                    {health.deliveries.retrying > 0 && <span class="flag"> {fmt(health.deliveries.retrying)} retrying</span>}
                  </span>
                </li>
                <li>
                  <span>Sign-in emails today</span>
                  <span>{fmt(health.signInRequestsToday)}</span>
                </li>
                {health.aiToday.map((a) => (
                  <li>
                    <span>{AI_LABELS[a.key] ?? a.key} today</span>
                    <span>{fmt(a.count)}</span>
                  </li>
                ))}
              </ul>
              <h2 style="margin-top:16px">Latest abuse reports</h2>
              {health.reports.length ? (
                <ul class="list">
                  {health.reports.map((r) => (
                    <li>
                      <span>
                        <a href={`/${r.handle}`} target="_blank" rel="noopener">
                          {r.handle}
                        </a>{" "}
                        <span class="muted small">{r.reason}</span>
                      </span>
                      <span class="muted small">{dateOf(r.createdAt)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p class="empty">No reports.</p>
              )}
            </div>
          </section>

          <EmailsCard emails={emails} days={days} />
        </div>
        <div id="tip" role="presentation" />
        <script>{raw(TIP_SCRIPT)}</script>
      </body>
    </html>
  );
}
