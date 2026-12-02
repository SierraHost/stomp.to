import { useEffect, useState } from "react";
import { useHost } from "../config";
import { api, ApiError, type SaleView, type SalesPage } from "../api";
import { OrderSheet, orderDate, StatusChips } from "../components/OrderSheet";
import { AlmostReady, Callout, Skeleton } from "../components/SellingScreen";
import { useStore } from "../components/storeStatus";
import { Button, Card, CopyButton, cx, SectionHeader, UiIcon } from "../components/ui";
import { closeOverlay, navigate, openOverlay, useLocation } from "../router";
import { money, productPath } from "../../shared/selling";
import type { SectionProps } from "../Workspace";

/** The orders table's columns: the buyer folds under the product until the list is wide enough for its own column. */
const COLUMNS = "@xl:grid-cols-[minmax(0,1fr)_6rem_8.5rem_4.5rem] @3xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1.2fr)_6rem_8.5rem_4.5rem]";

/** The order whose sheet is open: kept in the history entry, so Back closes it. */
function useOpenOrder(): [string | null, (id: string | null) => void] {
  const { path, state } = useLocation();
  const drawer = typeof state === "object" && state !== null ? (state as { drawer?: unknown }).drawer : undefined;
  const open = typeof drawer === "string" && drawer.startsWith("order:") ? drawer.slice(6) : null;
  const set = (id: string | null) => {
    if (id && open) navigate(path, true, { ...(history.state as object), drawer: `order:${id}` });
    else if (id) openOverlay(undefined, { drawer: `order:${id}` });
    else if (open) closeOverlay(path);
  };
  return [open, set];
}

/**
 * Sales, for the owner and admins: the last 30 days' totals and every order, newest first. Tapping an order opens its
 * sheet (full screen on phones, beside the list on desktop) to resend the email, mark it shipped or get dispute evidence.
 */
export function Sales({ page }: SectionProps) {
  const host = useHost();
  const store = useStore();
  const s = store.state;
  const [data, setData] = useState<SalesPage | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [openId, setOpenId] = useOpenOrder();

  const ready = s?.ready === true;
  useEffect(() => {
    if (!ready) return;
    let current = true;
    setFailed(null);
    api.sales().then(
      (r) => current && setData(r),
      (e) => current && setFailed(e instanceof ApiError ? e.message : "Couldn't load your sales. Check your connection."),
    );
    return () => {
      current = false;
    };
  }, [ready, page.id]);

  const more = async () => {
    if (!data?.next) return;
    setLoadingMore(true);
    try {
      const r = await api.sales(data.next);
      setData({ ...r, orders: [...data.orders, ...r.orders.filter((o) => !data.orders.some((x) => x.id === o.id))] });
    } catch (e) {
      setFailed(e instanceof ApiError ? e.message : "Couldn't load more sales.");
    }
    setLoadingMore(false);
  };
  const replace = (o: SaleView) => setData((d) => (d ? { ...d, orders: d.orders.map((x) => (x.id === o.id ? o : x)) } : d));
  const order = openId ? data?.orders.find((o) => o.id === openId) : undefined;

  const header = <SectionHeader title="Sales" description="Orders from your page, newest first." />;
  if (store.error && !s)
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-5">
        {header}
        <Callout tone="red">{store.error}</Callout>
        <Button variant="secondary" className="self-start" onClick={() => void store.load()}>
          Try again
        </Button>
      </div>
    );
  // Until the store's state is known, only the header: what comes next (the Stripe banner, or Almost ready) must not
  // appear above content that's already showing and push it down.
  if (!s)
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-5">
        {header}
        <div className="grid gap-2" aria-busy="true" aria-label="Loading your sales">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-16" />
          ))}
        </div>
      </div>
    );
  if (!s.ready)
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-5">
        {header}
        <AlmostReady />
      </div>
    );

  const firstReady = page.blocks.find((b) => b.type === "product" && b.ready);
  const firstProduct = page.blocks.find((b) => b.type === "product");
  const t = data?.totals;

  return (
    <div className={cx("mx-auto grid gap-6", order ? "max-w-[1200px] lg:grid-cols-[minmax(0,1fr)_380px]" : "max-w-5xl")}>
      <div className="flex min-w-0 flex-col gap-5">
        {header}
        {s && !s.canSell && (
          <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-amber-100 px-4 py-3 text-sm font-semibold text-amber-900">
            <span className="min-w-0 flex-1">{s.connected ? "Finish setting up Stripe to take payments." : "Connect Stripe to sell paid products."}</span>
            <a
              href="/edit/settings/selling"
              onClick={(e) => {
                e.preventDefault();
                openOverlay("/edit/settings/selling");
              }}
              className="shrink-0 rounded-full bg-white/70 px-3 py-1.5 hover:bg-white"
            >
              Settings → Selling
            </a>
          </div>
        )}

        <section aria-label="Last 30 days" className="@container">
          <div className="grid grid-cols-2 gap-3 @2xl:grid-cols-4">
            {(
              [
                ["Sales", t ? String(t.count) : null],
                ["Gross", t ? money(t.grossCents) : null],
                ["stomp.to fee", t ? money(t.feeCents) : null],
                ["You keep", t ? money(t.netCents) : null],
              ] as const
            ).map(([label, value], i) => (
              <div key={label} className={cx("rounded-3xl p-4 ring-1 sm:p-5", i === 3 ? "bg-neutral-950 text-white ring-neutral-950" : "bg-white ring-black/5")}>
                <div className={cx("text-sm font-semibold", i === 3 ? "text-neutral-300" : "text-neutral-500")}>{label}</div>
                {value === null ? <Skeleton className={cx("mt-2 h-8 w-24", i === 3 && "bg-white/15")} /> : <div className="mt-1 truncate text-2xl font-extrabold tabular-nums tracking-tight @lg:text-3xl">{value}</div>}
                {i === 3 && <div className="mt-1 text-xs leading-snug text-neutral-400">Before Stripe's fees and any sales tax you owe.</div>}
              </div>
            ))}
          </div>
          <p className="mt-2 px-1 text-xs text-neutral-500">Paid sales in the last 30 days. Gross includes shipping and any sales tax. Stripe's processing fees come out in Stripe.</p>
        </section>

        {failed && <Callout tone="red">{failed}</Callout>}

        {!data && !failed && (
          <div className="grid gap-2" aria-busy="true" aria-label="Loading your orders">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-16" />
            ))}
          </div>
        )}

        {data && data.orders.length === 0 && (
          <Card>
            <div className="grid justify-items-start gap-3">
              <span className="grid size-11 place-items-center rounded-2xl bg-neutral-100 text-neutral-600">
                <UiIcon name="receipt" className="size-5" />
              </span>
              <div>
                <h2 className="text-base font-bold tracking-tight">No sales yet.</h2>
                <p className="mt-0.5 text-sm text-neutral-500">
                  {firstReady ? "Share your product's link where your followers are." : firstProduct ? "Finish your product so it can sell, then share its link." : "Add something to sell: a download, a call, something you ship, or a tip jar."}
                </p>
              </div>
              {firstReady?.type === "product" ? (
                <div className="flex w-full max-w-md items-center gap-2 rounded-xl bg-neutral-100 py-1.5 pl-3.5 pr-1.5">
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                    {host}
                    {productPath(page.handle, firstReady.slug)}
                  </span>
                  <CopyButton text={`${location.origin}${productPath(page.handle, firstReady.slug)}`} />
                </div>
              ) : firstProduct ? (
                <Button onClick={() => openOverlay(`/edit/block/${encodeURIComponent(firstProduct.id)}`)}>Open {firstProduct.type === "product" ? firstProduct.title : "it"}</Button>
              ) : (
                <Button onClick={() => openOverlay("/edit/add", { addGroup: "sell" })}>
                  <UiIcon name="plus" className="size-4" /> Add something to sell
                </Button>
              )}
            </div>
          </Card>
        )}

        {data && data.orders.length > 0 && (
          <div className="@container">
            <div className="overflow-hidden rounded-3xl bg-white ring-1 ring-black/5">
              <div className={cx(COLUMNS, "hidden gap-3 border-b border-black/5 px-5 py-2.5 text-xs font-semibold text-neutral-500 @xl:grid")}>
                <span>
                  Product<span className="@3xl:hidden"> and buyer</span>
                </span>
                <span className="hidden @3xl:block">Buyer</span>
                <span className="text-right">Amount</span>
                <span>Status</span>
                <span className="text-right">Date</span>
              </div>
              <ul className="divide-y divide-black/5">
                {data.orders.map((o) => (
                  <li key={o.id}>
                    <button
                      type="button"
                      onClick={() => setOpenId(o.id)}
                      aria-current={o.id === openId ? "true" : undefined}
                      className={cx("w-full px-4 py-3 text-left transition hover:bg-neutral-50 @xl:px-5", o.id === openId && "bg-neutral-100 hover:bg-neutral-100")}
                    >
                      {/* Phones: two lines and the chips. Wider: one row per order, in columns. */}
                      <div className="grid grid-cols-1 gap-1 @xl:hidden">
                        <div className="flex items-baseline justify-between gap-3">
                          <span className="min-w-0 truncate text-[15px] font-semibold">
                            {o.productTitle}
                            {o.bumpTitle && <span className="font-normal text-neutral-500"> with {o.bumpTitle}</span>}
                          </span>
                          <span className="shrink-0 text-[15px] font-bold tabular-nums">{money(o.amountCents)}</span>
                        </div>
                        <div className="flex items-center justify-between gap-3 text-sm text-neutral-500">
                          <span className="min-w-0 truncate">{o.buyerEmail}</span>
                          <span className="shrink-0">{orderDate(o.createdAt)}</span>
                        </div>
                        <StatusChips order={o} />
                      </div>
                      <div className={cx(COLUMNS, "hidden items-center gap-3 @xl:grid")}>
                        <span className="min-w-0">
                          <span className="block truncate text-[15px] font-semibold">
                            {o.productTitle}
                            {o.bumpTitle && <span className="font-normal text-neutral-500"> with {o.bumpTitle}</span>}
                          </span>
                          <span className="block truncate text-sm text-neutral-500 @3xl:hidden">{o.buyerEmail}</span>
                        </span>
                        <span className="hidden truncate text-sm text-neutral-600 @3xl:block">{o.buyerEmail}</span>
                        <span className="text-right text-[15px] font-bold tabular-nums">{money(o.amountCents)}</span>
                        <StatusChips order={o} />
                        <span className="text-right text-sm tabular-nums text-neutral-500">{orderDate(o.createdAt)}</span>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
            {data.next && (
              <Button variant="secondary" className="mt-3 bg-white ring-1 ring-black/10" disabled={loadingMore} onClick={() => void more()}>
                {loadingMore ? "Loading…" : "Load more"}
              </Button>
            )}
          </div>
        )}
      </div>
      {order && (
        <aside className="lg:sticky lg:top-[5.5rem] lg:self-start">
          <OrderSheet key={order.id} order={order} onDone={() => setOpenId(null)} onChange={replace} />
        </aside>
      )}
    </div>
  );
}
