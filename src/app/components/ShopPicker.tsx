import { useEffect, useState } from "react";
import { api, ApiError, type ShopProducts } from "../api";

/** "…/products/Mug-2?variant=1" or "mug-2" → "mug-2" (the server reads links the same way). */
function handleOf(raw: string): string {
  const typed = raw.trim();
  const fromLink = /\/products\/([^/?#]+)/.exec(typed);
  const handle = fromLink ? fromLink[1]! : typed;
  try {
    return decodeURIComponent(handle).toLowerCase();
  } catch {
    return handle.toLowerCase();
  }
}
import { Button, cx, inputClass, UiIcon } from "./ui";

export const MAX_PICKS = 12;

/**
 * Paste a Shopify store's address, then tick up to 12 products in the order they should show, or show the
 * newest. Used to add a shop block and to change its products later.
 */
export function ShopPicker({ initialUrl = "", initialPicks = [], lockStore = false, submitLabel, onSubmit }: { initialUrl?: string; initialPicks?: string[]; lockStore?: boolean; submitLabel: string; onSubmit: (url: string, picks: string[]) => Promise<void> }) {
  const [url, setUrl] = useState(initialUrl);
  const [store, setStore] = useState<ShopProducts | null>(null);
  const [picks, setPicks] = useState<string[]>(initialPicks);
  const [newest, setNewest] = useState(initialUrl !== "" && initialPicks.length === 0);
  const [query, setQuery] = useState("");
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const load = async (address: string) => {
    if (!address.trim()) return;
    setBusy(true);
    setProblem(null);
    try {
      setStore(await api.shopProducts(address.trim()));
    } catch (e) {
      setStore(null);
      setProblem(e instanceof ApiError ? e.message : "We couldn't reach that store. Try again in a moment.");
    }
    setBusy(false);
  };
  useEffect(() => {
    if (initialUrl) void load(initialUrl);
    // Load the current store once, when editing an existing block.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = (handle: string) =>
    setPicks((p) => (p.includes(handle) ? p.filter((h) => h !== handle) : p.length >= MAX_PICKS ? p : [...p, handle]));
  const q = query.trim().toLowerCase();
  const shown = store ? store.products.filter((p) => !q || p.title.toLowerCase().includes(q)) : [];
  // Picks the store's list doesn't show (older products, or ones pasted as links) still get a row to untick.
  const unlisted = store ? picks.filter((h) => !store.products.some((p) => p.handle === h)) : [];
  const ready = !!store && (newest || picks.length > 0);

  return (
    <div className="grid gap-3">
      {!lockStore && (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void load(url);
          }}
        >
          <input className={cx(inputClass, "flex-1")} placeholder="yourstore.com" inputMode="url" autoCapitalize="none" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Your Shopify store's address" />
          <Button type="submit" variant="secondary" disabled={busy || !url.trim()}>
            {busy && !store ? "Looking…" : "Find"}
          </Button>
        </form>
      )}
      {lockStore && !store && !problem && <p className="text-sm text-neutral-500">Loading your store's products…</p>}
      {lockStore && problem && (
        <Button type="button" variant="secondary" className="justify-self-start" disabled={busy} onClick={() => void load(url)}>
          Try again
        </Button>
      )}
      {problem && (
        <p role="alert" className="text-sm font-semibold text-red-700">
          {problem}
        </p>
      )}
      {store && (
        <>
          <p className="text-sm text-neutral-600">
            <b>{store.name}</b>: tick up to {MAX_PICKS} products, in the order they should show.
          </p>
          <label className="flex min-h-11 items-center gap-3 rounded-xl bg-neutral-50 px-3 ring-1 ring-black/5">
            <input type="checkbox" className="size-5" checked={newest} onChange={(e) => setNewest(e.target.checked)} />
            <span className="text-[15px] font-semibold">Show my newest products instead</span>
          </label>
          {!newest && (
            <>
              {store.products.length > 8 && <input className={inputClass} placeholder="Search products" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search products" />}
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const h = handleOf(pasted);
                  if (h && !picks.includes(h) && picks.length < MAX_PICKS) setPicks([...picks, h]);
                  setPasted("");
                }}
              >
                <input className={cx(inputClass, "flex-1")} placeholder="Or paste a product link" inputMode="url" autoCapitalize="none" spellCheck={false} value={pasted} onChange={(e) => setPasted(e.target.value)} aria-label="Paste a product link" />
                <Button type="submit" variant="secondary" disabled={!pasted.trim() || picks.length >= MAX_PICKS}>
                  Add
                </Button>
              </form>
              {unlisted.length > 0 && (
                <ul className="grid gap-1.5">
                  {unlisted.map((h) => (
                    <li key={h}>
                      <button type="button" aria-pressed onClick={() => toggle(h)} className="flex min-h-12 w-full items-center gap-3 rounded-xl bg-neutral-900 px-3 text-left text-white ring-1 ring-neutral-900">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[15px] font-semibold">{h}</span>
                          <span className="block text-sm text-white/70">Not in your newest products. Tap to remove.</span>
                        </span>
                        <span className="grid size-7 shrink-0 place-items-center rounded-full bg-white text-sm font-bold text-neutral-900">{picks.indexOf(h) + 1}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <ul className="grid max-h-[50vh] gap-1.5 overflow-y-auto">
                {shown.map((p) => {
                  const at = picks.indexOf(p.handle);
                  return (
                    <li key={p.handle}>
                      <button
                        type="button"
                        aria-pressed={at >= 0}
                        onClick={() => toggle(p.handle)}
                        className={cx("flex min-h-14 w-full items-center gap-3 rounded-xl px-2 text-left ring-1", at >= 0 ? "bg-neutral-900 text-white ring-neutral-900" : "bg-white ring-black/10")}
                      >
                        <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-lg bg-neutral-100">
                          {p.image ? <img src={withWidth(p.image)} alt="" className="size-full object-cover" loading="lazy" /> : <UiIcon name="bag" className="size-5 text-neutral-400" />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[15px] font-semibold">{p.title}</span>
                          <span className={cx("block text-sm", at >= 0 ? "text-white/70" : "text-neutral-500")}>
                            {p.price}
                            {p.soldOut ? " · sold out" : ""}
                          </span>
                        </span>
                        {at >= 0 && <span className="grid size-7 shrink-0 place-items-center rounded-full bg-white text-sm font-bold text-neutral-900">{at + 1}</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
              {picks.length >= MAX_PICKS && <p className="text-sm text-neutral-500">That's {MAX_PICKS}, the most a block shows.</p>}
            </>
          )}
          <Button
            type="button"
            size="lg"
            disabled={busy || !ready}
            onClick={async () => {
              setBusy(true);
              await onSubmit(store.origin, newest ? [] : picks);
              setBusy(false);
            }}
          >
            {submitLabel}
          </Button>
        </>
      )}
    </div>
  );
}

/** A small thumbnail from Shopify's image CDN. */
function withWidth(src: string): string {
  try {
    const u = new URL(src);
    u.searchParams.set("width", "120");
    return u.toString();
  } catch {
    return src;
  }
}
