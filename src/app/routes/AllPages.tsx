import { useEffect, useMemo, useState } from "react";
import { api, ApiError, type PageRow } from "../api";
import { Button, cx, inputClass, UiIcon } from "../components/ui";
import { navigate } from "../router";

type Sort = "name" | "views7" | "views30" | "lastChange";
const SORTS: { value: Sort; label: string }[] = [
  { value: "name", label: "Name" },
  { value: "views7", label: "Views, 7 days" },
  { value: "views30", label: "Views, 30 days" },
  { value: "lastChange", label: "Last change" },
];
const ROLE = { owner: "Owner", admin: "Admin", editor: "Editor" } as const;
const PLAN = { free: "Free", pro: "Pro", agency: "Agency" } as const;
const n = (x: number | null) => (x === null ? "–" : x.toLocaleString("en-US"));
const shortDate = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/**
 * All my pages (/edit/pages): every page this person owns or helps run, with its views and clicks over 7 and 30 days,
 * sign-ups and the last change. Search and sort; Open makes a page the one the editor works on.
 */
export function AllPages() {
  const [rows, setRows] = useState<PageRow[] | Error | null>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("name");
  const [opening, setOpening] = useState<string | null>(null);
  useEffect(() => {
    api.allPages().then(
      (r) => setRows(r.pages),
      (e) => setRows(e instanceof ApiError ? e : new Error("Couldn't load your pages.")),
    );
  }, []);

  const shown = useMemo(() => {
    if (!Array.isArray(rows)) return [];
    const q = query.trim().toLowerCase().replace(/^@/, "");
    const found = q ? rows.filter((r) => [r.handle, r.name, r.owner].some((t) => t.toLowerCase().includes(q))) : rows;
    const by: Record<Sort, (a: PageRow, b: PageRow) => number> = {
      name: (a, b) => a.name.localeCompare(b.name),
      views7: (a, b) => (b.views7 ?? -1) - (a.views7 ?? -1),
      views30: (a, b) => (b.views30 ?? -1) - (a.views30 ?? -1),
      lastChange: (a, b) => (b.lastChange?.at ?? 0) - (a.lastChange?.at ?? 0),
    };
    return [...found].sort(by[sort]);
  }, [rows, query, sort]);

  const open = async (pageId: string) => {
    setOpening(pageId);
    await api.switchPage(pageId).then(
      () => location.assign("/edit"),
      () => setOpening(null),
    );
  };

  return (
    <div className="mx-auto flex min-h-svh max-w-4xl flex-col gap-5 px-4 py-8">
      <a
        href="/edit"
        onClick={(e) => {
          e.preventDefault();
          navigate("/edit", true);
        }}
        className="-ml-2 inline-flex h-11 w-fit items-center gap-1 rounded-full px-2 text-sm font-semibold text-neutral-600 hover:bg-white"
      >
        <UiIcon name="chevronLeft" className="size-4" /> Back to the editor
      </a>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="text-3xl font-extrabold tracking-tight">All my pages</h1>
        <Button variant="secondary" className="bg-white shadow-sm ring-1 ring-black/5" onClick={() => navigate("/edit/new")}>
          + New page
        </Button>
      </div>
      <div className="flex flex-wrap gap-2">
        <input aria-label="Search pages" placeholder="Search by handle, name or owner" className={cx(inputClass, "min-w-0 flex-1 bg-white")} value={query} onChange={(e) => setQuery(e.target.value)} />
        <select aria-label="Sort by" className={cx(inputClass, "w-auto bg-white")} value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
          {SORTS.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
      </div>
      {rows instanceof Error ? (
        <p className="text-sm text-red-700">{rows.message}</p>
      ) : !rows ? (
        <p className="text-sm text-neutral-500">Loading…</p>
      ) : !shown.length ? (
        <p className="text-sm text-neutral-500">No pages match.</p>
      ) : (
        <ul className="grid grid-cols-1 gap-2">
          {shown.map((r) => (
            <li key={r.pageId} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl bg-white px-4 py-3 shadow-sm ring-1 ring-black/5">
              <div className="min-w-0 flex-1 basis-56">
                <div className="truncate font-semibold">
                  {r.name} <span className="font-normal text-neutral-500">@{r.handle}</span>
                </div>
                <div className="truncate text-sm text-neutral-500">
                  {ROLE[r.role]}
                  {r.staffFor ? ` (staff of ${r.staffFor})` : ""} · {PLAN[r.plan]} · owner {r.owner}
                </div>
                {r.locked ? (
                  <div className="text-sm text-neutral-500">Requires a passkey</div>
                ) : (
                  r.lastChange && (
                    <div className="truncate text-sm text-neutral-500">
                      Last change {shortDate(r.lastChange.at)} by {r.lastChange.email}: {r.lastChange.action}
                    </div>
                  )
                )}
              </div>
              {!r.locked && (
                // Views and clicks each on a line of their own, never split inside a number; on phones Subscribers takes
                // a second row, so a page with millions of views still fits 320px.
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm tabular-nums max-sm:w-full sm:grid-cols-3">
                  <div>
                    <dt className="text-xs text-neutral-500">7 days</dt>
                    <dd>
                      <span className="block whitespace-nowrap">{n(r.views7)} views</span>
                      <span className="block whitespace-nowrap">{n(r.clicks7)} clicks</span>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-neutral-500">30 days</dt>
                    <dd>
                      <span className="block whitespace-nowrap">{n(r.views30)} views</span>
                      <span className="block whitespace-nowrap">{n(r.clicks30)} clicks</span>
                    </dd>
                  </div>
                  {r.subscribers !== null && (
                    <div>
                      <dt className="text-xs text-neutral-500">Subscribers</dt>
                      <dd>{n(r.subscribers)}</dd>
                    </div>
                  )}
                </dl>
              )}
              <Button size="sm" variant="secondary" disabled={opening === r.pageId} onClick={() => void open(r.pageId)}>
                {opening === r.pageId ? "Opening…" : "Open"}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
