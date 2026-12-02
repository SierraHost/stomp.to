import { useEffect, useState } from "react";
import { type Kit, KIT_LIMITS, KIT_SECTION_NAMES, type KitSection } from "../../shared/kit";
import { api, type Mutate, type PageView } from "../api";
import { Sheet, useDrawerFlag } from "./overlay";
import { useFlushOnClose } from "./saveOnClose";
import { Button, Card, cx, inputClass, Toggle, UiIcon } from "./ui";

/**
 * The media kit for brands, in the Audience section: on or off, links to the page and PDF, and a sheet
 * to edit the pitch, numbers, partners, rates, contact and the order they show in.
 */
export function KitCard({ page, mutate }: { page: PageView; mutate: Mutate }) {
  const [open, setOpen] = useDrawerFlag("audience-kit");
  if (!page.settings.ready) return null;
  const kit = page.settings.kit;
  const url = `/${page.handle}/kit`;
  return (
    <Card title="Media kit" description="A page for brands with your numbers, past partners, rates and how to reach you, plus a PDF to attach to emails.">
      <div className="grid gap-3">
        <label className="flex min-h-11 items-center justify-between gap-3 text-sm font-semibold">
          Show my media kit, and a “Work with me” link on my page
          <Toggle checked={kit.on} label="Show my media kit" onChange={(on) => void mutate(() => api.updateKit({ on }), on ? "Media kit is live" : "Media kit hidden")} />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="secondary" onClick={() => setOpen(true)}>
            Edit media kit
          </Button>
          {kit.on && (
            <>
              <a className="inline-flex h-10 items-center gap-1.5 rounded-full px-4 text-sm font-semibold ring-1 ring-black/10 hover:bg-neutral-50" href={url} target="_blank" rel="noreferrer">
                Open <UiIcon name="external" className="size-4" />
              </a>
              <a className="inline-flex h-10 items-center gap-1.5 rounded-full px-4 text-sm font-semibold ring-1 ring-black/10 hover:bg-neutral-50" href={`${url}.pdf`} target="_blank" rel="noreferrer">
                PDF <UiIcon name="download" className="size-4" />
              </a>
            </>
          )}
        </div>
      </div>
      {open && (
        <Sheet title="Media kit" onDone={() => setOpen(false)}>
          <KitEditor page={page} mutate={mutate} />
        </Sheet>
      )}
    </Card>
  );
}

type Draft = Pick<Kit, "headline" | "about" | "stats" | "showPageStats" | "rates" | "contact" | "order"> & { partners: string };
const draftOf = (k: Kit): Draft => ({ headline: k.headline, about: k.about, stats: k.stats, showPageStats: k.showPageStats, rates: k.rates, contact: k.contact, order: k.order, partners: k.partners.join("\n") });
const clean = (d: Draft) => ({
  headline: d.headline.trim(),
  about: d.about.trim(),
  stats: d.stats.map((s) => ({ label: s.label.trim(), value: s.value.trim() })).filter((s) => s.label || s.value),
  showPageStats: d.showPageStats,
  partners: d.partners.split("\n").map((p) => p.trim()).filter(Boolean),
  rates: d.rates.map((r) => ({ item: r.item.trim(), price: r.price.trim() })).filter((r) => r.item || r.price),
  contact: d.contact.trim(),
  order: d.order,
});

function KitEditor({ page, mutate }: { page: PageView; mutate: Mutate }) {
  const saved = page.settings.kit;
  const [d, setD] = useState<Draft>(() => draftOf(saved));
  const savedJson = JSON.stringify(clean(draftOf(saved)));
  useEffect(() => setD(draftOf(saved)), [savedJson]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = JSON.stringify(clean(d)) !== savedJson;
  const save = () => mutate(() => api.updateKit(clean(d)), "Media kit saved");
  useFlushOnClose(dirty, save);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }));
  const move = (i: number, by: -1 | 1) => {
    const order = [...d.order];
    const j = i + by;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j]!, order[i]!];
    set("order", order);
  };

  return (
    <form
      className="grid gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label className="grid gap-1 text-sm font-semibold">
        Headline
        <input className={inputClass} value={d.headline} maxLength={KIT_LIMITS.headline} placeholder="e.g. Pottery creator and teacher in Portland" onChange={(e) => set("headline", e.target.value)} />
      </label>
      <label className="grid gap-1 text-sm font-semibold">
        Your pitch
        <textarea className={cx(inputClass, "min-h-24 resize-none")} value={d.about} maxLength={KIT_LIMITS.about} placeholder={page.bio || "Who you are, who follows you, and what you make with brands."} onChange={(e) => set("about", e.target.value)} />
        <span className="text-xs font-normal text-neutral-500">Leave it empty to use your bio.</span>
      </label>

      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-semibold">Audience numbers</legend>
        {d.stats.map((s, i) => (
          <div key={i} className="flex gap-2">
            <input className={cx(inputClass, "w-28 shrink-0")} value={s.value} maxLength={KIT_LIMITS.statValue} placeholder="48K" aria-label={`Number ${i + 1}`} onChange={(e) => set("stats", d.stats.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
            <input className={inputClass} value={s.label} maxLength={KIT_LIMITS.statLabel} placeholder="Instagram followers" aria-label={`What number ${i + 1} counts`} onChange={(e) => set("stats", d.stats.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
            <button type="button" aria-label={`Remove number ${i + 1}`} className="grid size-11 shrink-0 place-items-center rounded-full text-neutral-400 hover:bg-red-50 hover:text-red-600" onClick={() => set("stats", d.stats.filter((_, j) => j !== i))}>
              <UiIcon name="trash" className="size-4" />
            </button>
          </div>
        ))}
        {d.stats.length < KIT_LIMITS.stats && (
          <button type="button" className="justify-self-start text-sm font-semibold text-neutral-600 hover:text-neutral-950" onClick={() => set("stats", [...d.stats, { value: "", label: "" }])}>
            + Add a number
          </button>
        )}
        <label className="flex min-h-11 items-center justify-between gap-3 text-sm">
          Also show visits and link taps on stomp.to (last 30 days)
          <Toggle checked={d.showPageStats} label="Show stomp.to numbers" onChange={(v) => set("showPageStats", v)} />
        </label>
      </fieldset>

      <label className="grid gap-1 text-sm font-semibold">
        Past partners
        <textarea className={cx(inputClass, "min-h-20 resize-none")} value={d.partners} placeholder={"One per line, e.g.\nEtsy\nMudd Clay Co."} onChange={(e) => set("partners", e.target.value)} />
      </label>

      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-semibold">Rates</legend>
        {d.rates.map((r, i) => (
          <div key={i} className="flex gap-2">
            <input className={inputClass} value={r.item} maxLength={KIT_LIMITS.rateItem} placeholder="Instagram reel" aria-label={`Rate ${i + 1}`} onChange={(e) => set("rates", d.rates.map((x, j) => (j === i ? { ...x, item: e.target.value } : x)))} />
            <input className={cx(inputClass, "w-28 shrink-0")} value={r.price} maxLength={KIT_LIMITS.ratePrice} placeholder="$800" aria-label={`Price ${i + 1}`} onChange={(e) => set("rates", d.rates.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)))} />
            <button type="button" aria-label={`Remove rate ${i + 1}`} className="grid size-11 shrink-0 place-items-center rounded-full text-neutral-400 hover:bg-red-50 hover:text-red-600" onClick={() => set("rates", d.rates.filter((_, j) => j !== i))}>
              <UiIcon name="trash" className="size-4" />
            </button>
          </div>
        ))}
        {d.rates.length < KIT_LIMITS.rates && (
          <button type="button" className="justify-self-start text-sm font-semibold text-neutral-600 hover:text-neutral-950" onClick={() => set("rates", [...d.rates, { item: "", price: "" }])}>
            + Add a rate
          </button>
        )}
      </fieldset>

      <label className="grid gap-1 text-sm font-semibold">
        How brands reach you
        <input className={inputClass} value={d.contact} maxLength={KIT_LIMITS.contact} inputMode="email" autoCapitalize="none" spellCheck={false} placeholder="partnerships@you.com, or a link" onChange={(e) => set("contact", e.target.value)} />
        <span className="text-xs font-normal text-neutral-500">{page.allowMessages ? "Leave it empty to use your page's message form." : "An email address or an https:// link."}</span>
      </label>

      <fieldset>
        <legend className="mb-2 text-sm font-semibold">Order</legend>
        <ol className="grid gap-1.5">
          {d.order.map((s: KitSection, i) => (
            <li key={s} className="flex items-center gap-2 rounded-xl bg-neutral-50 px-3 py-1.5 ring-1 ring-black/5">
              <span className="flex-1 text-sm font-semibold">{KIT_SECTION_NAMES[s]}</span>
              <button type="button" aria-label={`Move ${KIT_SECTION_NAMES[s]} up`} disabled={i === 0} className="grid size-9 place-items-center rounded-full hover:bg-white disabled:opacity-30" onClick={() => move(i, -1)}>
                ↑
              </button>
              <button type="button" aria-label={`Move ${KIT_SECTION_NAMES[s]} down`} disabled={i === d.order.length - 1} className="grid size-9 place-items-center rounded-full hover:bg-white disabled:opacity-30" onClick={() => move(i, 1)}>
                ↓
              </button>
            </li>
          ))}
        </ol>
      </fieldset>

      {dirty && (
        <div className="sticky bottom-0 flex gap-2 bg-white py-2">
          <Button type="submit">Save</Button>
          <Button type="button" variant="ghost" onClick={() => setD(draftOf(saved))}>
            Cancel
          </Button>
        </div>
      )}
    </form>
  );
}
