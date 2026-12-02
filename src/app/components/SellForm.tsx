import { useState } from "react";
import { LIMITS, type ProductKind } from "../../shared/schema";
import type { api, Mutate } from "../api";
import { fileAccept, fileProblem, fileSize, priceInput, uploadType } from "../selling";
import { parseDollars } from "../../shared/selling";
import { startUpload, useUploads } from "../uploads";
import { Choice, Counter, FieldError, MoneyInput, uploadHooks } from "./productParts";
import { useStore } from "./storeStatus";
import { Button, cx, inputClass, UiIcon, useToast } from "./ui";

type Mode = "free" | "price" | "pwyw";
type Create = (input: Parameters<typeof api.addBlock>[0], message: string) => Promise<string | null | undefined>;

const PLACEHOLDER: Record<ProductKind, string> = { download: "e.g. Lightroom presets", service: "e.g. 30-minute call", physical: "e.g. Signed poster", tip: "Buy me a coffee" };

/**
 * Add → Sell: one quick screen per kind (title, price, the file or details), then Publish. Publish adds the product,
 * uploads the file with real progress, and opens the product's sheet for the rest. An upload that fails stays on the
 * sheet with Try again; the product is kept either way.
 */
export function SellForm({ kind, mutate, create, onCreated }: { kind: ProductKind; mutate: Mutate; create: Create; onCreated: (id: string | null) => void }) {
  const toast = useToast();
  const store = useStore();
  const canSell = store.state ? store.state.canSell : null;
  const tip = kind === "tip";
  const [title, setTitle] = useState(tip ? "Buy me a coffee" : "");
  const [mode, setMode] = useState<Mode>(tip ? "pwyw" : "price");
  const [amount, setAmount] = useState("");
  const [min, setMin] = useState(tip ? "1" : "");
  const [suggested, setSuggested] = useState(tip ? ["3", "5", "10"] : ["", "", ""]);
  const [note, setNote] = useState("");
  const [shipping, setShipping] = useState("");
  const [qty, setQty] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [phase, setPhase] = useState<"idle" | "adding" | "uploading">("idle");
  const [createdId, setCreatedId] = useState("");
  const upload = useUploads(createdId)[0];
  // A paid product's files need a Stripe account that can sell: publish now, add the file once Stripe is connected.
  const fileBlocked = kind === "download" && mode !== "free" && canSell === false;
  const err = (key: string) => errors[key];
  const clear = (key: string) => errors[key] && setErrors((e) => ({ ...e, [key]: "" }));

  const pick = (f: File | undefined) => {
    if (!f) return;
    const problem = fileProblem(f, { paid: mode !== "free", canSell: canSell ?? true, count: 0 });
    setErrors((e) => ({ ...e, file: problem ?? "" }));
    setFile(problem ? null : f);
  };

  const publish = async (e: React.FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!title.trim()) errs.title = "Give it a title.";
    const price = priceInput(mode, { amount, min, suggested });
    if ("errors" in price) Object.assign(errs, price.errors);
    const patch = "patch" in price ? price.patch : null;
    let shippingCents: number | undefined;
    let quantity: number | undefined;
    if (kind === "physical") {
      const s = parseDollars(shipping, { min: 0, maxError: "Shipping goes up to $9,999.99." });
      if (s.error !== undefined) errs.shipping = s.error === "Type an amount." ? "Add a shipping price (0 for free shipping)." : s.error;
      else shippingCents = s.cents;
      if (qty.trim()) {
        const n = Number(qty);
        if (!Number.isInteger(n) || n < 1 || n > 1_000_000) errs.qty = "Use a whole number from 1, or leave it empty.";
        else quantity = n;
      }
    }
    const sending = file && !fileBlocked ? file : null;
    if (sending) {
      const problem = fileProblem(sending, { paid: mode !== "free", canSell: canSell ?? true, count: 0 });
      if (problem) errs.file = problem;
    }
    if (Object.values(errs).some(Boolean)) return setErrors(errs);
    setErrors({});
    setPhase("adding");
    const id = await create(
      {
        type: "product",
        kind,
        title: title.trim(),
        // Adding takes no nulls: a free product just has no price.
        ...(patch && "priceCents" in patch && patch.priceCents !== null && { priceCents: patch.priceCents }),
        ...(patch && "pwyw" in patch && { pwyw: patch.pwyw }),
        ...(kind === "service" && note.trim() && { serviceNote: note.trim() }),
        ...(shippingCents !== undefined && { shippingCents }),
        ...(quantity !== undefined && { quantity }),
      },
      sending ? "Added. Uploading your file…" : "Added to the top of your page",
    );
    if (id === undefined) return setPhase("idle");
    if (id && sending) {
      setCreatedId(id);
      setPhase("uploading");
      await startUpload({ blockId: id, file: sending, type: uploadType(sending)! }, uploadHooks(mutate, toast, "File added"));
    }
    onCreated(id);
  };

  const busy = phase !== "idle";
  const percent = Math.round((upload?.progress ?? 0) * 100);
  return (
    <form onSubmit={(e) => void publish(e)} className="grid gap-4" noValidate>
      <label className="grid gap-1 text-xs font-semibold text-neutral-600">
        Title
        <input
          autoFocus={!tip}
          className={cx(inputClass, err("title") && "ring-2 ring-red-500")}
          value={title}
          maxLength={LIMITS.title}
          placeholder={PLACEHOLDER[kind]}
          onChange={(e) => {
            setTitle(e.target.value);
            clear("title");
          }}
        />
        {err("title") && <FieldError>{err("title")}</FieldError>}
      </label>

      {!tip && (
        <div className="grid gap-1.5">
          <span className="text-xs font-semibold text-neutral-600">Price</span>
          <Choice
            label="Price"
            value={mode}
            onChange={(m) => {
              setMode(m);
              setErrors({});
            }}
            options={[
              // Something that ships always costs something: only Stripe's page collects the address.
              ...(kind === "physical" ? [] : [{ value: "free" as const, label: "Free" }]),
              { value: "price", label: "Price" },
              { value: "pwyw", label: "Pay what you want" },
            ]}
          />
        </div>
      )}
      {mode === "price" && (
        <MoneyInput
          label="Amount"
          value={amount}
          placeholder="12"
          error={err("amount")}
          onChange={(v) => {
            setAmount(v);
            clear("amount");
          }}
        />
      )}
      {mode === "pwyw" && (
        <MoneyInput
          label={tip ? "Smallest tip" : "Smallest amount"}
          value={min}
          placeholder="1"
          error={err("min")}
          hint={tip ? undefined : "Buyers pay this or more. You can suggest amounts next."}
          onChange={(v) => {
            setMin(v);
            clear("min");
          }}
        />
      )}
      {tip && (
        <div className="grid gap-1">
          <span className="text-xs font-semibold text-neutral-600">Amounts to suggest</span>
          <div className="grid grid-cols-3 gap-2">
            {suggested.map((s, i) => (
              <MoneyInput
                key={i}
                label={`Suggestion ${i + 1}`}
                value={s}
                error={err(`s${i}`)}
                onChange={(v) => {
                  setSuggested(suggested.map((x, j) => (j === i ? v : x)));
                  clear(`s${i}`);
                }}
              />
            ))}
          </div>
          <span className="text-xs text-neutral-500">Fans tap one or type their own amount.</span>
        </div>
      )}

      {kind === "download" &&
        (fileBlocked ? (
          <p className="rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900 ring-1 ring-amber-200">Connect Stripe before adding files to a paid product. You can publish now and add the file after.</p>
        ) : (
          <div className="grid gap-1">
            <span className="text-xs font-semibold text-neutral-600">File</span>
            {file ? (
              <div className="flex items-center gap-3 rounded-2xl bg-neutral-50 px-3 py-2.5 ring-1 ring-black/5">
                <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-white text-neutral-500 ring-1 ring-black/5">
                  <UiIcon name="file" className="size-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold">{file.name}</span>
                  <span className="block text-xs text-neutral-500">{fileSize(file.size)}</span>
                </span>
                {!busy && (
                  <button type="button" aria-label="Remove the file" className="grid size-10 place-items-center rounded-full text-neutral-400 hover:bg-white hover:text-neutral-900" onClick={() => setFile(null)}>
                    <UiIcon name="x" className="size-4" />
                  </button>
                )}
              </div>
            ) : (
              <label className="flex min-h-16 cursor-pointer items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-neutral-300 px-4 text-sm font-semibold text-neutral-600 hover:border-neutral-400 hover:text-neutral-900">
                <UiIcon name="upload" className="size-4" /> Choose a file
                <input
                  type="file"
                  className="hidden"
                  accept={fileAccept(canSell ?? true)}
                  onChange={(e) => {
                    pick(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
              </label>
            )}
            {err("file") ? <FieldError>{err("file")}</FieldError> : <span className="text-xs text-neutral-500">{canSell === false ? "PDF, images, audio or EPUB up to 25 MB. Connect Stripe for ZIPs, video and bigger files." : "PDF, ZIP, EPUB, images, audio or video, up to 100 MB. You can add more later."}</span>}
          </div>
        ))}

      {kind === "service" && (
        <label className="grid gap-1 text-xs font-semibold text-neutral-600">
          <span className="flex justify-between">
            What buyers see after paying
            <Counter value={note} max={LIMITS.serviceNote} />
          </span>
          <textarea className={cx(inputClass, "min-h-24")} value={note} maxLength={LIMITS.serviceNote} placeholder="Your booking link, like calendly.com/you, and what happens next" onChange={(e) => setNote(e.target.value)} />
          <span className="font-normal text-neutral-500">On their thank-you page and in their email. You can add it later.</span>
        </label>
      )}

      {kind === "physical" && (
        <div className="grid grid-cols-2 gap-2">
          <MoneyInput
            label="Shipping"
            value={shipping}
            placeholder="0"
            error={err("shipping")}
            hint="0 for free shipping"
            onChange={(v) => {
              setShipping(v);
              clear("shipping");
            }}
          />
          <label className="grid content-start gap-1 text-xs font-semibold text-neutral-600">
            How many you have
            <input
              className={cx(inputClass, err("qty") && "ring-2 ring-red-500")}
              value={qty}
              inputMode="numeric"
              placeholder="Optional"
              onChange={(e) => {
                setQty(e.target.value.replace(/\D/g, ""));
                clear("qty");
              }}
            />
            {err("qty") ? <FieldError>{err("qty")}</FieldError> : <span className="font-normal text-neutral-500">Sells out after that many</span>}
          </label>
          <p className="col-span-2 text-xs text-neutral-500">Ships to US addresses only. Stripe collects the address at checkout.</p>
        </div>
      )}

      <div className="sticky bottom-0 -mx-4 -mb-5 grid gap-2 border-t border-black/5 bg-white/95 px-4 pb-5 pt-3 backdrop-blur lg:-mx-6 lg:-mb-6 lg:px-6 lg:pb-6">
        {phase === "uploading" && (
          <div className="grid gap-1">
            <div className="flex justify-between text-xs font-semibold text-neutral-600">
              <span className="min-w-0 truncate">Uploading {file?.name}</span>
              <span className="tabular-nums">{percent}%</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-neutral-200" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label="Upload progress">
              <div className="h-full rounded-full bg-neutral-950 transition-[width]" style={{ width: `${percent}%` }} />
            </div>
          </div>
        )}
        <Button type="submit" size="lg" disabled={busy}>
          {phase === "adding" ? "Publishing…" : phase === "uploading" ? "Uploading…" : "Publish"}
        </Button>
        {!busy && mode !== "free" && canSell === false && <p className="text-center text-xs text-neutral-500">It goes on sale once you connect Stripe in Settings → Selling.</p>}
      </div>
    </form>
  );
}
