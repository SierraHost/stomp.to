import { useEffect, useRef, useState } from "react";
import { REFUND_TEXT_MAX, type RefundPolicy, STRIPE_TAX_SETTINGS } from "../../shared/store";
import { api, ApiError, type DiscountView, type Role, type StoreState } from "../api";
import { useConfig } from "../config";
import { navigate, query, useLocation } from "../router";
import { discountOff, discountUses, refundSentence } from "../selling";
import { parseDollars } from "../../shared/selling";
import { Confirm, useDrawerFlag } from "./overlay";
import { useStore } from "./storeStatus";
import { Button, Card, cx, inputClass, Segmented, Toggle, UiIcon, useToast } from "./ui";

const STRIPE_DASHBOARD = "https://dashboard.stripe.com";
const message = (e: unknown, fallback = "That didn't work. Check your connection and try again.") => (e instanceof ApiError ? e.message : fallback);
const longDate = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });

/** A grey box that holds a screen's place while it loads. */
export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("animate-pulse rounded-2xl bg-neutral-200/70", className)} aria-hidden />;
}

/** A short notice inside a card. */
export function Callout({ tone, children }: { tone: "amber" | "green" | "neutral" | "red"; children: React.ReactNode }) {
  const tones = { amber: "bg-amber-50 text-amber-900 ring-amber-200", green: "bg-emerald-50 text-emerald-900 ring-emerald-200", neutral: "bg-neutral-50 text-neutral-700 ring-black/5", red: "bg-red-50 text-red-800 ring-red-200" };
  return <div className={cx("rounded-2xl px-4 py-3 text-sm ring-1", tones[tone])}>{children}</div>;
}

/** "Selling is almost ready." Shown instead of every store screen until the store's tables exist. */
export function AlmostReady() {
  return (
    <Card>
      <div className="flex items-start gap-3">
        <UiIcon name="clock" className="mt-0.5 size-5 shrink-0 text-neutral-500" />
        <div>
          <h2 className="text-base font-bold tracking-tight">Selling is almost ready.</h2>
          <p className="mt-0.5 text-sm text-neutral-500">Check back in a little while.</p>
        </div>
      </div>
    </Card>
  );
}

/**
 * Settings → Selling, for the owner and admins: the page's Stripe account, the refund policy buyers agree to, sales
 * tax, Pro and discount codes. Stripe's onboarding and Pro's checkout come back here (?stripe=…, ?pro=…).
 */
export function SellingScreen({ role }: { role: Role }) {
  const { state, error, load, set } = useStore();
  const { path, search } = useLocation();
  const toast = useToast();
  const owner = role === "owner";
  // Where Stripe sent us back from, read once; the address is cleaned straight away.
  const [arrived] = useState(() => ({ stripe: query(search, "stripe"), pro: query(search, "pro") }));
  const [returned, setReturned] = useState(false);
  const [proWait, setProWait] = useState<"waiting" | "slow" | null>(arrived.pro === "done" ? "waiting" : null);
  const [busy, setBusy] = useState<"connect" | "pro" | null>(null);
  const [disconnectOpen, setDisconnectOpen] = useDrawerFlag("disconnect-stripe");

  // The status is read again each time this screen opens (the server asks Stripe at most once a minute per page).
  useEffect(() => {
    void load();
  }, [load]);

  // Handled once per visit (React runs effects twice in development), and polling stops when the screen closes.
  const handled = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (handled.current || (!arrived.stripe && !arrived.pro)) return;
    handled.current = true;
    navigate(path, true, history.state);
    if (arrived.stripe === "return")
      void load().then((s) => {
        if (s?.canSell) toast("Stripe is connected");
        else if (s) setReturned(true);
      });
    if (arrived.pro !== "done") return;
    // Stripe's event can land after the redirect: look every 2 seconds for up to 20.
    const started = Date.now();
    const tick = async () => {
      const s = await load();
      if (!alive.current) return;
      if (s?.pro.active) {
        setProWait(null);
        toast("Pro is on");
      } else if (Date.now() - started >= 20_000) setProWait("slow");
      else setTimeout(() => void tick(), 2000);
    };
    void tick();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Why Connect Stripe failed, kept as text beside the button (a toast is gone in a few seconds, at the bottom of the screen).
  const [problem, setProblem] = useState<string | null>(null);
  const go = async (kind: "connect" | "pro", run: () => Promise<{ url: string }>) => {
    setBusy(kind);
    if (kind === "connect") setProblem(null);
    try {
      location.assign((await run()).url);
    } catch (e) {
      if (kind === "connect") setProblem(message(e));
      toast(message(e), "error");
      setBusy(null);
    }
  };
  const disconnect = async () => {
    try {
      await api.disconnectStripe();
      await load();
      toast("Stripe disconnected");
    } catch (e) {
      toast(message(e), "error");
    }
  };

  if (error && !state)
    return (
      <Card title="Selling">
        <Callout tone="red">{error}</Callout>
        <Button variant="secondary" className="mt-3" onClick={() => void load()}>
          Try again
        </Button>
      </Card>
    );
  if (!state)
    return (
      <div className="grid gap-5" aria-busy="true" aria-label="Loading your selling settings">
        <Skeleton className="h-44 rounded-3xl" />
        <Skeleton className="h-64 rounded-3xl" />
        <Skeleton className="h-28 rounded-3xl" />
      </div>
    );
  if (!state.ready) return <AlmostReady />;

  return (
    <div className="grid gap-5">
      <StripeCard
        s={state}
        owner={owner}
        busy={busy === "connect"}
        expired={arrived.stripe === "refresh"}
        returned={returned}
        problem={problem}
        onConnect={() => void go("connect", api.connectStripe)}
        onDisconnect={() => setDisconnectOpen(true)}
      />
      <RefundCard s={state} set={set} />
      <TaxCard s={state} set={set} />
      {(state.pricing.pro || state.pro.status) && (
        <ProCard s={state} busy={busy === "pro"} wait={proWait} onCheckout={() => void go("pro", api.proCheckout)} onPortal={() => void go("pro", api.proPortal)} />
      )}
      <DiscountsCard />
      <Confirm name="disconnect-stripe" open={disconnectOpen} setOpen={setDisconnectOpen} title="Disconnect Stripe?" action="Disconnect" danger onConfirm={() => void disconnect()}>
        Paid products stop selling until you connect again. Your Stripe account, its payouts and your past orders stay in Stripe.
      </Confirm>
    </div>
  );
}

function StripeCard({ s, owner, busy, expired, returned, problem, onConnect, onDisconnect }: { s: StoreState; owner: boolean; busy: boolean; expired: boolean; returned: boolean; problem: string | null; onConnect: () => void; onDisconnect: () => void }) {
  const status = s.canSell ? "ready" : s.connected ? (s.detailsSubmitted ? "review" : "finish") : "none";
  const words = {
    none: ["Not connected", "Connect Stripe to sell paid products. Free downloads work without it."],
    finish: ["Finish setting up Stripe", "Stripe needs a few more details before you can take payments."],
    review: ["Stripe is checking your details", "You can sell once Stripe turns on payments. We check again each time you open this screen."],
    ready: ["Ready to sell", "Payouts, refunds and disputes are in your Stripe account."],
  }[status];
  return (
    <Card title="Stripe" description="Buyers pay with Stripe, straight into your own Stripe account.">
      <div className="grid gap-4">
        {expired && !s.canSell && (
          <Callout tone="amber">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="font-semibold">That Stripe link expired.</span>
              {owner && (
                <Button size="sm" disabled={busy} onClick={onConnect}>
                  {busy ? "Opening Stripe…" : "Get a new link"}
                </Button>
              )}
            </div>
          </Callout>
        )}
        {returned && !s.canSell && <Callout tone="amber">{status === "review" ? "Thanks. Stripe is checking your details now." : "Stripe still needs a few details before you can take payments."}</Callout>}
        <div className="flex items-start gap-3 rounded-2xl bg-neutral-50 p-4 ring-1 ring-black/5">
          <span className={cx("grid size-9 shrink-0 place-items-center rounded-full", status === "ready" ? "bg-emerald-500 text-white" : status === "none" ? "bg-neutral-200 text-neutral-600" : "bg-amber-100 text-amber-800")}>
            <UiIcon name={status === "ready" ? "check" : status === "none" ? "plug" : "clock"} className="size-[18px]" />
          </span>
          <div className="min-w-0">
            <div className="text-[15px] font-bold">{words[0]}</div>
            <div className="text-sm text-neutral-600">{words[1]}</div>
          </div>
        </div>
        {problem && (
          <div role="alert">
            <Callout tone="red">{problem}</Callout>
          </div>
        )}
        {((owner && (status === "none" || status === "finish")) || s.connected) && (
        <div className="flex flex-wrap items-center gap-2">
          {owner && (status === "none" || status === "finish") && (
            <Button size="lg" className="max-sm:w-full" disabled={busy} onClick={onConnect}>
              {busy ? "Opening Stripe…" : status === "none" ? "Connect Stripe" : "Finish setting up Stripe"}
            </Button>
          )}
          {s.connected && (
            <a href={STRIPE_DASHBOARD} target="_blank" rel="noreferrer" className="inline-flex h-11 items-center gap-2 rounded-full bg-neutral-100 px-4 text-sm font-semibold text-neutral-900 hover:bg-neutral-200 max-sm:w-full max-sm:justify-center">
              Open Stripe <UiIcon name="external" className="size-4" />
            </a>
          )}
        </div>
        )}
        {!owner && <p className="text-sm text-neutral-500">Only the page's owner can connect Stripe.</p>}
        {owner && s.connected && (
          <Button variant="danger" className="h-11 justify-self-start" onClick={onDisconnect}>
            Disconnect Stripe
          </Button>
        )}
      </div>
    </Card>
  );
}

const POLICIES: { value: RefundPolicy; label: string; hint: string }[] = [
  { value: "final", label: "All sales final", hint: "No refunds. You can still refund anyone in Stripe." },
  { value: "14days", label: "Refunds within 14 days", hint: "Buyers contact you; you refund them in Stripe." },
  { value: "custom", label: "My own words", hint: "Write your policy, up to 500 characters." },
];

function RefundCard({ s, set }: { s: StoreState; set: (s: StoreState) => void }) {
  const saved = s.settings;
  const [policy, setPolicy] = useState(saved.refundPolicy);
  const [text, setText] = useState(saved.refundText);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const dirty = policy !== saved.refundPolicy || (policy === "custom" && text.trim() !== saved.refundText);
  const sentence = refundSentence(policy, text);
  const save = async () => {
    setBusy(true);
    try {
      const { settings } = await api.storeSettings({ refundPolicy: policy, ...(policy === "custom" && { refundText: text.trim() }) });
      set({ ...s, settings });
      toast("Refund policy saved");
    } catch (e) {
      toast(message(e), "error");
    }
    setBusy(false);
  };
  return (
    <Card title="Refund policy" description="Shown on every product, and every buyer agrees to it before paying.">
      <div className="grid gap-3">
        <div role="radiogroup" aria-label="Refund policy" className="grid gap-2">
          {POLICIES.map((p) => (
            <button
              key={p.value}
              type="button"
              role="radio"
              aria-checked={policy === p.value}
              onClick={() => setPolicy(p.value)}
              className={cx("flex min-h-14 items-center gap-3 rounded-2xl px-4 py-3 text-left ring-1 transition", policy === p.value ? "bg-white ring-2 ring-neutral-950" : "bg-neutral-50 ring-black/5 hover:ring-black/20")}
            >
              <span className={cx("grid size-5 shrink-0 place-items-center rounded-full ring-2", policy === p.value ? "ring-neutral-950" : "ring-neutral-300")}>{policy === p.value && <span className="size-2.5 rounded-full bg-neutral-950" />}</span>
              <span className="min-w-0">
                <span className="block text-[15px] font-semibold">{p.label}</span>
                <span className="block text-sm text-neutral-500">{p.hint}</span>
              </span>
            </button>
          ))}
        </div>
        {policy === "custom" && (
          <label className="grid gap-1 text-xs font-semibold text-neutral-600">
            <span className="flex justify-between">
              Your refund policy
              <span className={cx("tabular-nums", text.length > REFUND_TEXT_MAX - 50 ? "text-amber-700" : "text-neutral-400")}>
                {text.length}/{REFUND_TEXT_MAX}
              </span>
            </span>
            <textarea className={cx(inputClass, "min-h-24")} value={text} maxLength={REFUND_TEXT_MAX} placeholder="e.g. Exchanges within 30 days. Email me with your order." onChange={(e) => setText(e.target.value)} />
          </label>
        )}
        <div className="rounded-2xl bg-neutral-50 px-4 py-3 ring-1 ring-black/5">
          <div className="text-xs font-semibold text-neutral-500">Buyers see</div>
          <p className={cx("mt-0.5 text-sm", sentence ? "text-neutral-900" : "text-neutral-400")}>{sentence ?? "Write your policy above."}</p>
        </div>
        {dirty && (
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              onClick={() => {
                setPolicy(saved.refundPolicy);
                setText(saved.refundText);
              }}
            >
              Cancel
            </Button>
            <Button disabled={busy || !sentence} onClick={() => void save()}>
              {busy ? "Saving…" : "Save"}
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}

/** "Charge sales tax": it turns on once Stripe Tax is set up on the seller's account, and warns if that stops. */
function TaxCard({ s, set }: { s: StoreState; set: (s: StoreState) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  // Why turning it on was refused (Stripe Tax isn't set up yet), shown with the way into Stripe.
  const [refused, setRefused] = useState<string | null>(null);
  const toggle = async (chargeTax: boolean) => {
    setBusy(true);
    try {
      const { settings } = await api.storeSettings({ chargeTax });
      set({ ...s, settings, taxProblem: null });
      setRefused(null);
      toast(chargeTax ? "Sales tax on" : "Sales tax off");
    } catch (e) {
      if (e instanceof ApiError && e.status === 400) setRefused(e.message);
      else toast(message(e), "error");
    }
    setBusy(false);
  };
  const warning = refused ?? s.taxProblem;
  return (
    <Card>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-bold tracking-tight">Charge sales tax</h2>
          <p className="mt-0.5 text-sm text-neutral-500">Stripe adds sales tax at checkout where you're registered. Set your registrations in Stripe.</p>
        </div>
        <Toggle checked={s.settings.chargeTax} label="Charge sales tax" onChange={(v) => void (busy || toggle(v))} />
      </div>
      {warning && (
        <div className="mt-3">
          <Callout tone="amber">
            {warning}{" "}
            <a href={STRIPE_TAX_SETTINGS} target="_blank" rel="noreferrer" className="font-semibold underline underline-offset-2">
              Open Stripe Tax
            </a>
          </Callout>
        </div>
      )}
    </Card>
  );
}

/**
 * Pro, where the site sells it (s.pricing.pro), or where the page has had it: its status, the way to buy it, and the
 * fee it takes away, all as the server says; and, where the site has custom domains on, that Pro covers the page's.
 */
function ProCard({ s, busy, wait, onCheckout, onPortal }: { s: StoreState; busy: boolean; wait: "waiting" | "slow" | null; onCheckout: () => void; onPortal: () => void }) {
  const domains = useConfig()?.customDomains === true;
  const pro = s.pro;
  const { feePercent, pro: offer } = s.pricing;
  const failing = !pro.active && (pro.status === "past_due" || pro.status === "unpaid");
  const manage = (
    <Button variant="secondary" disabled={busy} onClick={onPortal}>
      {busy ? "Opening Stripe…" : "Manage"}
    </Button>
  );
  return (
    <Card className={pro.active ? "bg-[linear-gradient(135deg,#f1ffd4,#ffffff_60%)]" : undefined}>
      <div className="grid gap-3">
        <div className="flex items-start gap-3">
          <span className={cx("grid size-9 shrink-0 place-items-center rounded-full", pro.active ? "bg-neutral-950 text-lime" : "bg-neutral-100 text-neutral-700")}>
            <UiIcon name="star" className="size-[18px]" />
          </span>
          <div className="min-w-0 flex-1">
            {pro.active ? (
              <>
                <h2 className="text-base font-bold tracking-tight">Pro is on</h2>
                <p className="mt-0.5 text-sm text-neutral-600">
                  No stomp.to fee on your sales{domains && ", and a custom domain is included"}.{" "}
                  {pro.currentPeriodEnd && (pro.cancelAtPeriodEnd ? `Ends ${longDate(pro.currentPeriodEnd)}.` : `Renews ${longDate(pro.currentPeriodEnd)}.`)}
                </p>
              </>
            ) : failing ? (
              <>
                <h2 className="text-base font-bold tracking-tight">Pro is off for now</h2>
                <p className="mt-0.5 text-sm text-neutral-600">Your last Pro payment didn't go through. The {feePercent}% fee is back until it does.</p>
              </>
            ) : offer ? (
              <>
                <h2 className="text-base font-bold tracking-tight">Pro: no stomp.to fee on your sales. ${offer.monthlyUsd} a month.</h2>
                <p className="mt-0.5 text-sm text-neutral-600">
                  Without Pro, stomp.to keeps {feePercent}% of the product price, never of shipping or tax.{domains && " Pro also covers a custom domain for this page."} Cancel any
                  time in Stripe.
                </p>
              </>
            ) : (
              <>
                <h2 className="text-base font-bold tracking-tight">Pro has ended</h2>
                <p className="mt-0.5 text-sm text-neutral-600">See past invoices in Stripe.</p>
              </>
            )}
          </div>
        </div>
        {wait === "waiting" && !pro.active && <Callout tone="neutral">Checking for your Pro plan…</Callout>}
        {wait === "slow" && !pro.active && <Callout tone="neutral">Pro can take a minute to show here.</Callout>}
        <div className="flex flex-wrap gap-2">
          {pro.active || failing || !offer ? (
            manage
          ) : (
            <Button size="lg" className="max-sm:w-full" disabled={busy} onClick={onCheckout}>
              {busy ? "Opening Stripe…" : "Get Pro"}
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}

const endOfDay = (day: string) => new Date(`${day}T23:59:59`).toISOString();
const shortDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
const today = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/** Discount codes: page-wide, so they work on every product. Buyers type them on the product's page. */
function DiscountsCard() {
  const toast = useToast();
  const [codes, setCodes] = useState<DiscountView[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [kind, setKind] = useState<"percent" | "cents">("percent");
  const [amount, setAmount] = useState("");
  const [ends, setEnds] = useState("");
  const [uses, setUses] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [doomed, setDoomed] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useDrawerFlag("delete-code");

  useEffect(() => {
    api.discounts().then(
      (r) => setCodes(r.discounts),
      (e) => setFailed(message(e, "Couldn't load your discount codes.")),
    );
  }, []);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^[A-Z0-9]{3,20}$/.test(code)) return setProblem("Use 3 to 20 letters and numbers for the code.");
    let off: { percent: number } | { cents: number };
    if (kind === "percent") {
      const n = Number(amount.trim().replace(/%$/, ""));
      if (!Number.isInteger(n) || n < 1 || n > 100) return setProblem("Take off a whole percent from 1 to 100.");
      off = { percent: n };
    } else {
      const parsed = parseDollars(amount, { min: 1 });
      if (parsed.error !== undefined) return setProblem(parsed.error);
      off = { cents: parsed.cents };
    }
    const maxUses = uses.trim() ? Number(uses) : null;
    if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) return setProblem("Allow at least 1 use, or leave it empty for no limit.");
    if (ends && ends < today()) return setProblem("Pick an end date in the future.");
    setProblem(null);
    setBusy(true);
    try {
      const r = await api.addDiscount({ code, ...off, endsAt: ends ? endOfDay(ends) : null, maxUses });
      setCodes(r.discounts);
      setCode("");
      setAmount("");
      setEnds("");
      setUses("");
      toast(`${code} added`);
    } catch (err) {
      setProblem(message(err));
    }
    setBusy(false);
  };

  const remove = async (c: string) => {
    try {
      setCodes((await api.removeDiscount(c)).discounts);
      toast(`${c} deleted`);
    } catch (err) {
      toast(message(err), "error");
    }
  };

  return (
    <Card title="Discount codes" description="They work on every product. Buyers type the code on the product's page before they pay.">
      <div className="grid gap-4">
        {failed && <Callout tone="red">{failed}</Callout>}
        {!codes && !failed && <Skeleton className="h-14" />}
        {codes && codes.length > 0 && (
          <ul className="divide-y divide-black/5 overflow-hidden rounded-2xl ring-1 ring-black/5">
            {codes.map((d) => {
              const ended = d.endsAt !== null && Date.parse(d.endsAt) <= Date.now();
              const usedUp = d.maxUses !== null && d.uses >= d.maxUses;
              return (
                <li key={d.code} className={cx("flex items-center gap-3 px-4 py-2.5", (ended || usedUp) && "bg-neutral-50")}>
                  <UiIcon name="tag" className="size-4 shrink-0 text-neutral-400" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="font-mono text-[15px] font-bold tracking-wide">{d.code}</span>
                      <span className="text-sm font-semibold text-neutral-700">{discountOff(d)}</span>
                    </div>
                    <div className="text-xs text-neutral-500">
                      {discountUses(d)} · {ended ? `Ended ${shortDate(d.endsAt!)}` : usedUp ? "Used up" : d.endsAt ? `Ends ${shortDate(d.endsAt)}` : "No end date"}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Delete ${d.code}`}
                    className="grid size-11 shrink-0 place-items-center rounded-full text-neutral-400 hover:bg-red-50 hover:text-red-600"
                    onClick={() => {
                      setDoomed(d.code);
                      setConfirmOpen(true);
                    }}
                  >
                    <UiIcon name="trash" className="size-4" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {codes && codes.length === 0 && <p className="text-sm text-neutral-500">No codes yet.</p>}

        <form onSubmit={(e) => void add(e)} className="grid gap-3 rounded-2xl bg-neutral-50 p-4 ring-1 ring-black/5">
          <div className="text-sm font-bold">Add a code</div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1 text-xs font-semibold text-neutral-600">
              Code
              <input
                className={cx(inputClass, "bg-white font-mono uppercase tracking-wide")}
                value={code}
                maxLength={20}
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
                placeholder="SPRING20"
                onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))}
              />
            </label>
            <div className="grid gap-1 text-xs font-semibold text-neutral-600">
              Takes off
              <div className="grid grid-cols-[minmax(0,1fr)_7.5rem] gap-2">
                <input
                  className={cx(inputClass, "bg-white")}
                  value={amount}
                  inputMode="decimal"
                  aria-label={kind === "percent" ? "Percent off" : "Dollars off"}
                  placeholder={kind === "percent" ? "20" : "5.00"}
                  onChange={(e) => setAmount(e.target.value)}
                />
                <Segmented
                  label="Percent or dollars off"
                  value={kind}
                  onChange={setKind}
                  options={[
                    { value: "percent", label: "% off" },
                    { value: "cents", label: "$ off" },
                  ]}
                />
              </div>
            </div>
            <label className="grid gap-1 text-xs font-semibold text-neutral-600">
              Ends (optional)
              <input type="date" className={cx(inputClass, "bg-white")} value={ends} min={today()} onChange={(e) => setEnds(e.target.value)} />
            </label>
            <label className="grid gap-1 text-xs font-semibold text-neutral-600">
              Most uses (optional)
              <input className={cx(inputClass, "bg-white")} value={uses} inputMode="numeric" placeholder="No limit" onChange={(e) => setUses(e.target.value.replace(/\D/g, ""))} />
            </label>
          </div>
          {problem && <p className="text-sm font-semibold text-red-600">{problem}</p>}
          <Button type="submit" className="justify-self-start" disabled={busy || !code || !amount.trim()}>
            {busy ? "Adding…" : "Add code"}
          </Button>
        </form>
      </div>
      <Confirm name="delete-code" open={confirmOpen} setOpen={setConfirmOpen} title={`Delete ${doomed ?? "this code"}?`} action="Delete" danger onConfirm={() => doomed && void remove(doomed)}>
        Buyers can't use it anymore. Orders that used it keep their discount.
      </Confirm>
    </Card>
  );
}
