import { useEffect, useState } from "react";
import { useHost } from "../config";
import { LIMITS, type ProductKind } from "../../shared/schema";
import { api, ApiError, type Mutate, type PageView } from "../api";
import { type Access } from "../nav";
import { openOverlay } from "../router";
import { centsInput, fileAccept, fileProblem, fileSize, priceInput, removeConfirm, uploadType } from "../selling";
import { parseDollars, productChecklist, productPath } from "../../shared/selling";
import { dismissUpload, retryUpload, startUpload, useUploads } from "../uploads";
import { type Block, GalleryPanel, SchedulePanel, SpotlightRow } from "./blockPanels";
import { Confirm, Sheet, useDrawerFlag } from "./overlay";
import { BlurField, Choice, MoneyInput, SectionActions, uploadHooks, useProductMutate } from "./productParts";
import { useFlushOnClose } from "./saveOnClose";
import { useStore } from "./storeStatus";
import { Button, CopyButton, cx, inputClass, Toggle, UiIcon, useToast } from "./ui";

export type ProductBlock = Extract<Block, { type: "product" }>;
type Update = (patch: Parameters<typeof api.updateBlock>[1], success?: string) => Promise<boolean>;

const SHEET_TITLE: Record<ProductKind, string> = { download: "Edit download", service: "Edit call or service", physical: "Edit physical product", tip: "Edit tip jar" };
const NOT_YOURS = "Only the page's owner or an admin can change this.";
const SLUG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

function Group({ title, children, id }: { title: string; children: React.ReactNode; id?: string }) {
  return (
    <section id={id} className="scroll-mt-4 border-t border-black/5 py-5 first:border-t-0 first:pt-0">
      <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-neutral-500">{title}</h3>
      {children}
    </section>
  );
}

/**
 * A product's sheet: whether it can sell yet (and what to fix), its images and words, price, files or details, how many
 * can sell, the order bump, the checkout question, its link, and where it sits on the page. Editors change only the
 * title, description, images, question and placement; the rest shows read-only. Fields save like every block's: on
 * blur, or with their section's Save, and whatever is left saves when the sheet closes.
 */
export function ProductSheet({ block, page, access, mutate, onDone, onDeleted }: { block: ProductBlock; page: PageView; access: Access; mutate: Mutate; onDone: () => void; onDeleted: () => void }) {
  const host = useHost();
  const pm = useProductMutate(mutate);
  const update: Update = (patch, success) => pm(() => api.updateBlock(block.id, patch), success);
  const admin = access.role !== "editor";
  const store = useStore();
  const canSell = admin && store.state ? store.state.canSell : null;
  const [removeOpen, setRemoveOpen] = useDrawerFlag("remove-product");
  const hasBuyers = (block.sold ?? 0) > 0;
  const toast = useToast();
  // The confirm's words come from what removing it would do right now (asked when Remove is tapped).
  const [remove, setRemove] = useState<Awaited<ReturnType<typeof removeConfirm>> | null>(null);
  const [asking, setAsking] = useState(false);
  const askRemove = async () => {
    setAsking(true);
    try {
      setRemove(await removeConfirm(block.kind, () => api.productRemoval(block.id)));
      setRemoveOpen(true);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "That didn't work. Check your connection and try again.", "error");
    }
    setAsking(false);
  };

  return (
    <Sheet title={SHEET_TITLE[block.kind]} onDone={onDone}>
      <StatusPanel block={block} page={page} admin={admin} canSell={canSell} />

      <Group title="Images">
        <GalleryPanel block={block} mutate={pm} />
        <p className="mt-2 text-sm text-neutral-500">Up to {LIMITS.productImages}. The first one shows on your page.</p>
      </Group>

      <Group title="About it">
        <div className="grid gap-3">
          <BlurField label="Title" value={block.title} required max={LIMITS.title} onSave={(title) => update({ title })} />
          <BlurField label="Description" value={block.description} multiline max={LIMITS.productDescription} placeholder="What it is, what's inside, who it's for" onSave={(description) => update({ description })} />
        </div>
      </Group>

      {admin ? (
        <>
          <Group title="Price">
            <PricePanel block={block} update={update} />
          </Group>
          {block.kind === "download" && (
            <Group title="Files" id={`files-${block.id}`}>
              <FilesPanel block={block} mutate={mutate} pm={pm} canSell={canSell} hasBuyers={hasBuyers} />
            </Group>
          )}
          {(block.kind === "service" || block.kind === "tip") && (
            <Group title="After paying">
              <BlurField
                id={`note-${block.id}`}
                label="What buyers see after paying"
                value={block.serviceNote ?? ""}
                multiline
                max={LIMITS.serviceNote}
                placeholder={block.kind === "service" ? "Your booking link, like calendly.com/you, and what happens next" : "A thank-you, or what their tip goes toward"}
                hint="On the thank-you page and in their email."
                onSave={(v) => update({ serviceNote: v || null })}
              />
            </Group>
          )}
          {block.kind === "physical" && (
            <Group title="Shipping">
              <BlurField
                money
                label="Shipping price"
                value={block.shippingCents !== null ? centsInput(block.shippingCents) : ""}
                required
                hint="0 for free shipping. US addresses only."
                check={(v) => parseDollars(v, { min: 0, maxError: "Shipping goes up to $9,999.99." }).error ?? null}
                onSave={(v) => update({ shippingCents: parseDollars(v, { min: 0 }).cents! }, "Shipping saved")}
              />
            </Group>
          )}
          {block.kind !== "tip" && (
            <Group title="How many can sell">
              <LimitPanel block={block} update={update} />
            </Group>
          )}
          <Group title="Order bump">
            <BumpPanel block={block} page={page} update={update} />
          </Group>
        </>
      ) : (
        <Group title="Selling details">
          <ReadOnly block={block} page={page} />
        </Group>
      )}

      <Group title="Question at checkout">
        <BlurField
          label="Ask buyers something (optional)"
          value={block.question ?? ""}
          max={LIMITS.productQuestion}
          placeholder={block.kind === "physical" ? "e.g. What size?" : block.kind === "service" ? "e.g. What would you like to talk about?" : "e.g. What should I call you?"}
          hint="Their answer shows on the order in Sales."
          onSave={(v) => update({ question: v || null })}
        />
      </Group>

      {admin && (
        <Group title="Link">
          <div className="grid gap-2">
            <BlurField
              label="Product link"
              value={block.slug}
              required
              mono
              max={LIMITS.productSlug}
              transform={(v) => v.toLowerCase().replace(/\s+/g, "-")}
              check={(v) => (SLUG.test(v) ? null : "Use letters, numbers and dashes for the link.")}
              hint={
                <span className="break-all">
                  {host}
                  {productPath(page.handle, block.slug)}
                </span>
              }
              onSave={(slug) => update({ slug }, "Link saved")}
            />
            <p className="flex flex-wrap items-center gap-x-1 text-sm text-neutral-500">
              Discount codes work on every product.
              <a
                href="/edit/settings/selling"
                onClick={(e) => {
                  e.preventDefault();
                  openOverlay("/edit/settings/selling");
                }}
                className="inline-flex min-h-11 items-center font-semibold text-neutral-950 underline decoration-neutral-300 underline-offset-2"
              >
                Add a code
              </a>
            </p>
          </div>
        </Group>
      )}

      <Group title="Placement">
        <div className="grid gap-4">
          <SchedulePanel block={block} mutate={pm} />
          <SpotlightRow block={block} mutate={pm} />
          <div className="flex min-h-12 items-center justify-between gap-3">
            <div>
              <div className="text-[15px] font-semibold">{block.visible ? "Showing" : "Hidden"}</div>
              <div className="text-sm text-neutral-500">{block.visible ? "Visitors see it once it's ready to sell." : "Only you see it here."}</div>
            </div>
            <Toggle checked={block.visible} label={block.visible ? "Hide from page" : "Show on page"} onChange={(visible) => void update({ visible })} />
          </div>
        </div>
      </Group>

      {admin && (
        <Group title="Remove">
          <Button variant="danger" className="justify-self-start" disabled={asking} onClick={() => void askRemove()}>
            <UiIcon name="trash" className="size-4" /> Remove product
          </Button>
          <Confirm
            name="remove-product"
            open={removeOpen && !!remove}
            setOpen={setRemoveOpen}
            title={`Remove ${block.title}?`}
            action={remove?.action ?? "Remove"}
            danger
            onConfirm={() => {
              onDeleted();
              void pm(() => api.removeBlock(block.id), remove?.done);
            }}
          >
            {remove?.body}
          </Confirm>
        </Group>
      )}
    </Sheet>
  );
}

/** Live (with its link), or what it still needs, each with its fix. */
function StatusPanel({ block, page, admin, canSell }: { block: ProductBlock; page: PageView; admin: boolean; canSell: boolean | null }) {
  const host = useHost();
  const url = `${location.origin}${productPath(page.handle, block.slug)}`;
  const items = productChecklist(block, canSell);
  if (block.takenDown)
    return (
      <div className="mb-5 rounded-2xl bg-red-50 p-4 ring-1 ring-red-200">
        <div className="flex items-center gap-2">
          <span className="rounded-full bg-red-600 px-2.5 py-0.5 text-xs font-bold text-white">Taken down</span>
          <span className="text-sm font-semibold text-red-950">It broke stomp.to's rules</span>
        </div>
        <p className="mt-2 text-sm text-red-900">
          It's off your page and can't be bought or changed, and its buyers' downloads have stopped. {admin ? "We emailed you why. To appeal, reply to that email." : "We emailed the page's owner why, and how to appeal."}
        </p>
      </div>
    );
  // "Add" opens the file picker (the tap allows it), or puts the cursor in the note for buyers.
  const fix = (id: "file" | "note") => {
    const el = document.getElementById(id === "file" ? `files-${block.id}` : `note-${block.id}`);
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
    if (id === "file") el?.querySelector<HTMLInputElement>("input[type=file][multiple]")?.click();
    else el?.focus({ preventScroll: true });
  };
  if (block.ready)
    return (
      <div className="mb-5 grid grid-cols-1 gap-2 rounded-2xl bg-emerald-50 p-4 ring-1 ring-emerald-200">
        <div className="flex flex-wrap items-center gap-2">
          {block.visible ? <span className="rounded-full bg-emerald-600 px-2.5 py-0.5 text-xs font-bold text-white">Live</span> : <span className="rounded-full bg-neutral-200 px-2.5 py-0.5 text-xs font-bold text-neutral-700">Hidden</span>}
          {block.soldOut && <span className="rounded-full bg-red-100 px-2.5 py-0.5 text-xs font-bold text-red-800">Sold out</span>}
          <span className="text-sm font-semibold text-emerald-950">{block.visible ? "On sale" : "Ready to sell, hidden from your page"}</span>
        </div>
        <div className="flex items-center gap-1.5 rounded-xl bg-white py-1.5 pl-3 pr-1.5 ring-1 ring-black/5">
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">
            {host}
            {productPath(page.handle, block.slug)}
          </span>
          <CopyButton text={url} />
          <a href={url} target="_blank" rel="noreferrer" aria-label="Open the product's page" className="grid size-8 shrink-0 place-items-center rounded-full text-neutral-600 hover:bg-neutral-100">
            <UiIcon name="external" className="size-4" />
          </a>
        </div>
      </div>
    );
  return (
    <div className="mb-5 rounded-2xl bg-amber-50 p-4 ring-1 ring-amber-200">
      <div className="flex items-center gap-2">
        <span className="rounded-full bg-amber-200 px-2.5 py-0.5 text-xs font-bold text-amber-950">Draft</span>
        <span className="text-sm font-semibold text-amber-950">Not on sale yet</span>
      </div>
      {items.length > 0 && (
        <ul className="mt-3 grid gap-2">
          {items.map((i) => (
            <li key={i.id} className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl bg-white px-3 py-2 ring-1 ring-amber-200/70">
              <span className="flex min-w-0 items-center gap-2 text-sm font-semibold text-neutral-900">
                <UiIcon name={i.id === "stripe" ? "plug" : i.id === "file" ? "file" : "receipt"} className="size-4 shrink-0 text-amber-700" />
                {i.label}
              </span>
              {!admin ? (
                <span className="text-xs text-neutral-500">{i.id === "stripe" ? "The page's owner does this." : "An owner or admin adds it."}</span>
              ) : i.id === "stripe" ? (
                <a
                  href="/edit/settings/selling"
                  onClick={(e) => {
                    e.preventDefault();
                    openOverlay("/edit/settings/selling");
                  }}
                  className="inline-flex h-10 items-center gap-1 rounded-full bg-neutral-950 px-4 text-sm font-semibold text-white hover:bg-neutral-800"
                >
                  Selling <UiIcon name="chevronRight" className="size-3.5" />
                </a>
              ) : (
                <Button size="sm" className="h-10 px-4" onClick={() => fix(i.id === "file" ? "file" : "note")}>
                  Add
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

type Mode = "free" | "price" | "pwyw";
const savedPrice = (b: ProductBlock) => ({
  mode: (b.pwyw ? "pwyw" : b.priceCents !== null ? "price" : "free") as Mode,
  amount: b.priceCents !== null ? centsInput(b.priceCents) : "",
  was: b.compareAtCents !== null ? centsInput(b.compareAtCents) : "",
  min: b.pwyw ? centsInput(b.pwyw.minCents) : "",
  suggested: [0, 1, 2].map((i) => (b.pwyw?.suggestedCents[i] !== undefined ? centsInput(b.pwyw.suggestedCents[i]!) : "")),
});
type PriceDraft = ReturnType<typeof savedPrice>;
const priceKey = (d: PriceDraft) => (d.mode === "free" ? "free" : d.mode === "price" ? `price|${d.amount.trim()}|${d.was.trim()}` : `pwyw|${d.min.trim()}|${d.suggested.map((s) => s.trim()).join(",")}`);

function PricePanel({ block, update }: { block: ProductBlock; update: Update }) {
  const saved = savedPrice(block);
  const savedKey = priceKey(saved);
  const [d, setD] = useState(saved);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setD(savedPrice(block));
    setErrors({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey]);
  const tip = block.kind === "tip";
  const dirty = priceKey(d) !== savedKey;
  const edit = (change: Partial<PriceDraft>) => {
    setD({ ...d, ...change });
    setErrors({});
  };
  const save = async () => {
    const r = priceInput(d.mode, d);
    if ("errors" in r) {
      setErrors(r.errors);
      return false;
    }
    setBusy(true);
    const ok = await update(r.patch, "Price saved");
    setBusy(false);
    return ok;
  };
  useFlushOnClose(dirty, save);
  return (
    <div className="grid gap-3">
      {!tip && (
        <Choice
          label="Price"
          value={d.mode}
          onChange={(mode) => edit({ mode })}
          options={[
            // Something that ships always costs something: only Stripe's page collects the address.
            ...(block.kind === "physical" ? [] : [{ value: "free" as const, label: "Free" }]),
            { value: "price", label: "Price" },
            { value: "pwyw", label: "Pay what you want" },
          ]}
        />
      )}
      {d.mode === "price" && (
        <div className="grid grid-cols-2 gap-2">
          <MoneyInput label="Amount" value={d.amount} placeholder="12" error={errors.amount} onChange={(amount) => edit({ amount })} />
          <MoneyInput label="Sale: was (optional)" value={d.was} placeholder="20" error={errors.was} hint="Shown struck through" onChange={(was) => edit({ was })} />
        </div>
      )}
      {d.mode === "pwyw" && (
        <>
          <MoneyInput label={tip ? "Smallest tip" : "Smallest amount"} value={d.min} placeholder="1" error={errors.min} onChange={(min) => edit({ min })} />
          <div className="grid gap-1">
            <div className="text-xs font-semibold text-neutral-600">Amounts to suggest (optional)</div>
            <div className="grid grid-cols-3 gap-2">
              {d.suggested.map((s, i) => (
                <MoneyInput key={i} label={`Suggestion ${i + 1}`} value={s} placeholder={["3", "5", "10"][i]} error={errors[`s${i}`]} onChange={(v) => edit({ suggested: d.suggested.map((x, j) => (j === i ? v : x)) })} />
              ))}
            </div>
            <span className="text-xs text-neutral-500">Buyers tap one or type their own amount.</span>
          </div>
        </>
      )}
      {d.mode === "free" && <p className="text-sm text-neutral-500">{block.kind === "download" ? "Buyers type their email to get it." : "Buyers pay nothing for it."}</p>}
      <SectionActions dirty={dirty} busy={busy} onCancel={() => (setD(saved), setErrors({}))} onSave={() => void save()} />
    </div>
  );
}

function FilesPanel({ block, mutate, pm, canSell, hasBuyers }: { block: ProductBlock; mutate: Mutate; pm: Mutate; canSell: boolean | null; hasBuyers: boolean }) {
  const toast = useToast();
  const uploads = useUploads(block.id);
  const [problem, setProblem] = useState<string | null>(null);
  const [doomed, setDoomed] = useState<{ id: string; name: string } | null>(null);
  const [removeOpen, setRemoveOpen] = useDrawerFlag("remove-file");
  const paid = block.priceCents !== null || !!block.pwyw;
  // Until the page's Stripe status is known, the server decides.
  const sells = canSell ?? true;
  const adding = uploads.filter((u) => !u.replace).length;

  const add = (files: File[], replace?: { id: string; name: string }) => {
    for (const [i, f] of files.entries()) {
      const p = fileProblem(f, { paid, canSell: sells, count: block.files.length + adding + i, replacing: !!replace });
      if (p) return setProblem(`${files.length > 1 ? `${f.name}: ` : ""}${p}`);
    }
    setProblem(null);
    for (const f of files) void startUpload({ blockId: block.id, file: f, type: uploadType(f)!, replace: replace?.id }, uploadHooks(mutate, toast, replace ? `New version of ${replace.name} added` : "File added"));
  };

  return (
    <div className="grid gap-3">
      {block.files.length > 0 && (
        <ul className="grid gap-2">
          {block.files.map((f) => (
            <li key={f.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl bg-neutral-50 px-3 py-2.5 ring-1 ring-black/5">
              <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-white text-neutral-500 ring-1 ring-black/5">
                <UiIcon name="file" className="size-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-semibold">{f.name}</span>
                <span className="block text-xs text-neutral-500">{fileSize(f.size)}</span>
              </span>
              <span className="flex shrink-0 items-center gap-1 max-sm:w-full max-sm:justify-end">
                <label className="inline-flex h-10 cursor-pointer items-center gap-1.5 rounded-full px-3 text-sm font-semibold text-neutral-700 hover:bg-white">
                  <UiIcon name="upload" className="size-4" /> Upload new version
                  <input
                    type="file"
                    className="hidden"
                    accept={fileAccept(sells)}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (file) add([file], { id: f.id, name: f.name });
                    }}
                  />
                </label>
                <button
                  type="button"
                  aria-label={`Remove ${f.name}`}
                  className="grid size-10 place-items-center rounded-full text-neutral-400 hover:bg-red-50 hover:text-red-600"
                  onClick={() => {
                    setDoomed({ id: f.id, name: f.name });
                    setRemoveOpen(true);
                  }}
                >
                  <UiIcon name="trash" className="size-4" />
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}

      {uploads.length > 0 && (
        <ul className="grid gap-2" aria-live="polite">
          {uploads.map((u) => (
            <li key={u.id} className={cx("grid gap-2 rounded-2xl px-3 py-2.5 ring-1", u.error ? "bg-red-50 ring-red-200" : "bg-white ring-black/10")}>
              <div className="flex items-center justify-between gap-3 text-sm">
                <span className="min-w-0 truncate font-semibold">
                  {u.replace ? "New version: " : ""}
                  {u.file.name}
                </span>
                <span className="shrink-0 tabular-nums text-neutral-500">{u.error ? "" : u.started ? `${Math.round(u.progress * 100)}%` : "Waiting…"}</span>
              </div>
              {u.error ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm text-red-700">{u.error}</span>
                  <span className="flex gap-1">
                    <Button size="sm" className="h-10 px-4" onClick={() => void retryUpload(u.id, uploadHooks(mutate, toast, u.replace ? "New version added" : "File added"))}>
                      Try again
                    </Button>
                    <Button size="sm" variant="ghost" className="h-10 px-4" onClick={() => dismissUpload(u.id)}>
                      Dismiss
                    </Button>
                  </span>
                </div>
              ) : (
                <div className="h-1.5 overflow-hidden rounded-full bg-neutral-200" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(u.progress * 100)} aria-label={`Uploading ${u.file.name}`}>
                  <div className="h-full rounded-full bg-neutral-950 transition-[width]" style={{ width: `${Math.round(u.progress * 100)}%` }} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {block.files.length + adding < 10 && (
        <label className="flex min-h-14 cursor-pointer items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-neutral-300 px-4 text-sm font-semibold text-neutral-600 hover:border-neutral-400 hover:text-neutral-900">
          <UiIcon name="upload" className="size-4" /> {block.files.length ? "Add more files" : "Add files"}
          <input
            type="file"
            multiple
            className="hidden"
            accept={fileAccept(sells)}
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = "";
              if (files.length) add(files);
            }}
          />
        </label>
      )}
      {problem && <p className="rounded-xl bg-red-50 px-3 py-2 text-sm font-semibold text-red-700">{problem}</p>}
      <p className="text-xs text-neutral-500">Free products: PDF, images, audio or EPUB up to 25 MB. Paid: up to 10 files, 100 MB each.</p>

      <Confirm
        name="remove-file"
        open={removeOpen}
        setOpen={setRemoveOpen}
        title={`Remove ${doomed?.name ?? "this file"}?`}
        action="Remove"
        danger
        onConfirm={() => doomed && void pm(() => api.removeProductFile(block.id, doomed.id), "File removed")}
      >
        {hasBuyers ? "Buyers keep the copy they bought. New buyers won't get this file." : "New buyers won't get this file."}
      </Confirm>
    </div>
  );
}

function LimitPanel({ block, update }: { block: ProductBlock; update: Update }) {
  const [on, setOn] = useState(block.quantity !== null);
  useEffect(() => setOn(block.quantity !== null), [block.quantity]);
  return (
    <div className="grid gap-3">
      <div className="flex min-h-12 items-center justify-between gap-3">
        <div>
          <div className="text-[15px] font-semibold">Limit how many can sell</div>
          <div className="flex flex-wrap items-center gap-1.5 text-sm text-neutral-500">
            {block.sold !== null && <span>{block.sold} sold</span>}
            {block.soldOut && <span className="rounded-full bg-red-100 px-2 py-px text-xs font-semibold text-red-800">Sold out</span>}
            {block.sold === null && !block.soldOut && <span>For limited runs and spots.</span>}
          </div>
        </div>
        <Toggle
          checked={on}
          label="Limit how many can sell"
          onChange={(v) => {
            setOn(v);
            if (!v && block.quantity !== null) void update({ quantity: null }, "No limit");
          }}
        />
      </div>
      {on && (
        <BlurField
          label="How many"
          value={block.quantity !== null ? String(block.quantity) : ""}
          required
          inputMode="numeric"
          placeholder="e.g. 50"
          transform={(v) => v.replace(/\D/g, "")}
          check={(v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 1_000_000 ? null : "Use a whole number from 1.")}
          hint="A checkout in progress holds a spot for up to 31 minutes."
          onSave={(v) => update({ quantity: Number(v) }, "Limit saved")}
        />
      )}
    </div>
  );
}

function BumpPanel({ block, page, update }: { block: ProductBlock; page: PageView; update: Update }) {
  const others = page.blocks.filter((b): b is ProductBlock => b.type === "product" && b.id !== block.id && b.kind !== "tip");
  return (
    <label className="grid gap-1 text-xs font-semibold text-neutral-600">
      Offer another product at checkout
      <select className={inputClass} value={block.bumpBlockId ?? ""} disabled={others.length === 0} onChange={(e) => void update({ bumpBlockId: e.target.value || null }, e.target.value ? "Order bump saved" : "Order bump off")}>
        <option value="">No order bump</option>
        {others.map((o) => (
          <option key={o.id} value={o.id}>
            {o.title} · {o.price}
          </option>
        ))}
      </select>
      <span className="font-normal text-neutral-500">{others.length ? "Buyers can add it to their order before they pay." : "Add another product to offer it here."}</span>
    </label>
  );
}

/** What editors see of the selling details. */
function ReadOnly({ block, page }: { block: ProductBlock; page: PageView }) {
  const host = useHost();
  const bump = block.bumpBlockId ? page.blocks.find((b) => b.id === block.bumpBlockId) : undefined;
  const rows: [string, React.ReactNode][] = [
    [
      "Price",
      <>
        {block.price}
        {block.compareAt && <s className="ml-1.5 text-neutral-400">{block.compareAt}</s>}
        {block.suggested.length > 0 && <span className="text-neutral-500"> · suggests {block.suggested.join(", ")}</span>}
      </>,
    ],
    ...(block.kind === "download" ? ([["Files", block.files.length ? block.files.map((f) => `${f.name} (${fileSize(f.size)})`).join(", ") : "No files yet"]] as [string, string][]) : []),
    ...(block.kind === "service" || block.kind === "tip" ? ([["After paying", block.serviceNote || "Nothing yet"]] as [string, string][]) : []),
    ...(block.kind === "physical" ? ([["Shipping", block.shipping ?? "Not set"]] as [string, string][]) : []),
    ...(block.kind !== "tip" ? ([["How many", block.quantity !== null ? `Up to ${block.quantity}` : "No limit"]] as [string, string][]) : []),
    ["Order bump", bump && bump.type === "product" ? bump.title : "None"],
    [
      "Link",
      <span className="break-all">
        {host}
        {productPath(page.handle, block.slug)}
      </span>,
    ],
  ];
  return (
    <div className="grid gap-3">
      <p className="rounded-xl bg-neutral-100 px-3 py-2 text-sm text-neutral-600">{NOT_YOURS}</p>
      <dl className="divide-y divide-black/5">
        {rows.map(([label, value]) => (
          <div key={label} className="grid gap-0.5 py-2.5 first:pt-0 sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:gap-3">
            <dt className="text-xs font-semibold text-neutral-500 sm:pt-0.5">{label}</dt>
            <dd className="min-w-0 whitespace-pre-line text-sm text-neutral-900">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

