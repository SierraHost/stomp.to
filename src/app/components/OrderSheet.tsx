import { useState } from "react";
import { api, ApiError, type SaleView } from "../api";
import { money, saleStatus, TO_SHIP, type Tone, toShip } from "../../shared/selling";
import { Sheet } from "./overlay";
import { Button, cx, inputClass, UiIcon, useToast } from "./ui";

const STRIPE_PAYMENTS = "https://dashboard.stripe.com/payments";
const NOTE_MAX = 200;

const TONES: Record<Tone, string> = { green: "bg-emerald-100 text-emerald-800", neutral: "bg-neutral-100 text-neutral-700", amber: "bg-amber-100 text-amber-900", red: "bg-red-100 text-red-800" };

/** An order's status as a coloured chip, and "To ship" when it's waiting to go out. */
export function StatusChips({ order }: { order: SaleView }) {
  const s = saleStatus(order);
  return (
    <span className="flex flex-wrap items-center gap-1">
      <span className={cx("whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold", TONES[s.tone])}>{s.label}</span>
      {toShip(order) && <span className="whitespace-nowrap rounded-full bg-violet-100 px-2 py-0.5 text-xs font-semibold text-violet-800">{TO_SHIP}</span>}
    </span>
  );
}

export const orderDate = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const when = (ms: number) => new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

function addressLines(a: NonNullable<SaleView["shippingAddress"]>): string[] {
  const x = a.address;
  const cityLine = [x.city, [x.state, x.postal_code].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [a.name, x.line1, x.line2, cityLine, x.country && x.country !== "US" ? x.country : null].filter((l): l is string => !!l);
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-0.5 py-3 first:pt-0 sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:gap-3">
      <dt className="text-xs font-semibold text-neutral-500 sm:pt-0.5">{label}</dt>
      <dd className="min-w-0 text-[15px] text-neutral-900">{children}</dd>
    </div>
  );
}

/** One order: what was bought, by whom, the money, delivery and shipping, and what the seller can do about it. */
export function OrderSheet({ order, onDone, onChange }: { order: SaleView; onDone: () => void; onChange: (o: SaleView) => void }) {
  const toast = useToast();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"resend" | "ship" | null>(null);
  const paid = order.status === "paid";
  const shippable = toShip(order);

  const act = async <T,>(kind: "resend" | "ship", run: () => Promise<T>, done: (r: T) => void) => {
    setBusy(kind);
    try {
      done(await run());
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "That didn't work. Check your connection and try again.", "error");
    }
    setBusy(null);
  };

  // Stripe gives the fee back in proportion to a partial refund.
  const fee = order.feeCents - Math.round((order.feeCents * order.refundedCents) / Math.max(order.amountCents, 1));
  return (
    <Sheet title="Order" onDone={onDone}>
      <div className="grid gap-5">
        <div className="grid gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-3xl font-extrabold tabular-nums tracking-tight">{money(order.amountCents)}</span>
            <StatusChips order={order} />
          </div>
          <div className="text-sm text-neutral-600">
            <b className="text-neutral-950">{order.productTitle}</b>
            {order.bumpTitle && <> with {order.bumpTitle}</>}
          </div>
          <div className="text-xs text-neutral-500">Ordered {when(order.createdAt)}</div>
        </div>

        <dl className="divide-y divide-black/5">
          <Row label="Buyer">
            <a href={`mailto:${order.buyerEmail}`} className="break-all font-semibold underline decoration-neutral-300 underline-offset-2 hover:decoration-neutral-950">
              {order.buyerEmail}
            </a>
          </Row>
          <Row label="Money">
            {order.status === "refunded" ? (
              <span>Refunded in Stripe.</span>
            ) : order.status === "lost" ? (
              <span>The buyer won the dispute, so the payment went back to them.</span>
            ) : (
              <div className="grid gap-0.5 tabular-nums">
                {order.refundedCents > 0 && (
                  <span>
                    Partly refunded <b>{money(order.refundedCents)}</b>
                  </span>
                )}
                <span>
                  stomp.to fee <b>{money(fee)}</b>
                </span>
                <span>
                  You keep <b>{money(order.amountCents - order.refundedCents - fee)}</b> <span className="text-neutral-500">before Stripe's fees and any sales tax you owe</span>
                </span>
              </div>
            )}
          </Row>
          {order.question && (
            <Row label="Their answer">
              <div className="text-xs text-neutral-500">{order.question}</div>
              <div className="whitespace-pre-line">{order.answer || <span className="text-neutral-400">No answer</span>}</div>
            </Row>
          )}
          {order.physical && (
            <Row label="Ship to">
              {order.shippingAddress ? (
                <address className="not-italic">
                  {addressLines(order.shippingAddress).map((l, i) => (
                    <div key={i}>{l}</div>
                  ))}
                </address>
              ) : (
                <span className="text-neutral-500">No address yet</span>
              )}
            </Row>
          )}
          <Row label="Delivery">
            <div className="grid gap-0.5">
              <span>{order.deliveredAt ? `Delivered ${when(order.deliveredAt)}` : "Email not delivered yet"}</span>
              {order.shippedAt && <span>Shipped {when(order.shippedAt)}</span>}
            </div>
          </Row>
        </dl>

        {shippable && (
          <form
            className="grid gap-2 rounded-2xl bg-violet-50 p-4 ring-1 ring-violet-200"
            onSubmit={(e) => {
              e.preventDefault();
              void act(
                "ship",
                () => api.markShipped(order.id, note),
                (r) => {
                  onChange(r.order);
                  setNote("");
                  toast(r.emailed ? "Marked shipped. We emailed the buyer." : "Marked shipped.");
                },
              );
            }}
          >
            <label className="grid gap-1 text-xs font-semibold text-violet-900">
              <span className="flex justify-between">
                Note for the buyer (optional)
                <span className="tabular-nums text-violet-700/70">
                  {note.length}/{NOTE_MAX}
                </span>
              </span>
              <textarea className={cx(inputClass, "min-h-20 bg-white")} value={note} maxLength={NOTE_MAX} placeholder="A tracking number or a note" onChange={(e) => setNote(e.target.value)} />
            </label>
            <Button type="submit" size="lg" disabled={busy !== null}>
              <UiIcon name="box" className="size-4" /> {busy === "ship" ? "Marking…" : "Mark shipped"}
            </Button>
          </form>
        )}

        <div className="grid gap-2">
          {paid && (
            <Button
              variant="secondary"
              size="lg"
              disabled={busy !== null}
              onClick={() =>
                void act(
                  "resend",
                  () => api.resendSale(order.id),
                  (r) => {
                    onChange(r.order);
                    if (r.sent) toast("Sent");
                    else toast("The email didn't go. Try again in a minute.", "error");
                  },
                )
              }
            >
              <UiIcon name="mail" className="size-4" /> {busy === "resend" ? "Sending…" : "Resend email"}
            </Button>
          )}
          <a href={api.evidenceUrl(order.id)} download className="inline-flex h-12 items-center justify-center gap-2 rounded-full bg-neutral-100 px-5 text-base font-semibold text-neutral-900 hover:bg-neutral-200">
            <UiIcon name="download" className="size-4" /> Download evidence
          </a>
          {order.status !== "refunded" && (
            <a href={STRIPE_PAYMENTS} target="_blank" rel="noreferrer" className="inline-flex h-12 items-center justify-center gap-2 rounded-full bg-neutral-100 px-5 text-base font-semibold text-neutral-900 hover:bg-neutral-200">
              {paid ? "Refund in Stripe" : "Open in Stripe"} <UiIcon name="external" className="size-4" />
            </a>
          )}
        </div>
        <p className="text-xs text-neutral-500">
          {order.status === "disputed" || order.status === "lost" ? "For the dispute, download the evidence and add it in Stripe." : "Refunds and disputes happen in Stripe. The evidence file has the order, the refund policy the buyer agreed to, and every download."}
        </p>
      </div>
    </Sheet>
  );
}
