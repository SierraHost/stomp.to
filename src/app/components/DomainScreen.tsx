import { useCallback, useEffect, useRef, useState } from "react";
import { DNS_COMPANIES, type DnsCompanyId, type DomainState, type DomainView, domainSteps, parseHostname } from "../../shared/domains";
import { dollars } from "../../shared/prices";
import { api, ApiError, type PageView } from "../api";
import { useHost } from "../config";
import { Confirm, useDrawerFlag } from "./overlay";
import { Button, Card, CopyButton, inputClass, useToast } from "./ui";

const longDate = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });

/** While the screen is open on a pending domain, it asks again this often, for this long, then waits for a tap. */
const POLL_MS = 5_000;
const POLL_FOR_MS = 15 * 60_000;

/**
 * Settings → Custom domain: the page's own domain (www.yourname.com). Connecting asks for the domain, then shows the
 * steps for the DNS company that runs it and checks every few seconds until it's live. Who may have one, and what it
 * costs, comes from the server: Pro, Agency, a domain plan, or nothing where the site sells none of them.
 */
export function DomainScreen({ page }: { page: PageView }) {
  const [state, setState] = useState<DomainState | Error | null>(null);
  const load = useCallback(() => api.domain().then(setState, (e) => setState(e instanceof Error ? e : new Error("Couldn't load your domain."))), []);
  useEffect(() => {
    void load();
  }, [load, page.id]);

  if (state instanceof Error) return <Card title="Custom domain"><p className="text-sm text-red-700">{state.message}</p></Card>;
  if (!state) return <Card title="Custom domain"><p className="text-sm text-neutral-500">Loading…</p></Card>;
  if (!state.ready) return <Card title="Custom domain"><p className="text-sm text-neutral-600">Custom domains are almost ready.</p></Card>;
  return (
    <div className="flex flex-col gap-5">
      {state.domain ? <ConnectedDomain page={page} state={state} domain={state.domain} onChange={setState} /> : <ConnectForm state={state} onChange={setState} />}
      <PlanCard state={state} />
    </div>
  );
}

/** Sends the browser to Stripe (a checkout or the portal: `busy` says which), or says why it can't. */
function useStripe() {
  const toast = useToast();
  const [busy, setBusy] = useState<"plan" | "pro" | "portal" | null>(null);
  const go = async (which: "plan" | "pro" | "portal", open: () => Promise<{ url: string }>) => {
    setBusy(which);
    try {
      location.assign((await open()).url);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "Stripe didn't open. Try again in a minute.", "error");
      setBusy(null);
    }
  };
  return { busy, go };
}

/** What covers the page's domain now, as a sentence's start: "Pro covers", "An Agency account covers", or null. */
const coveredBy = (s: DomainState) => (s.pro && s.agency ? "Pro and an Agency account cover" : s.pro ? "Pro covers" : s.agency ? "An Agency account covers" : null);

/** What covers the page's domain, and its own domain plan while it has one: when it renews or ends. */
function planWords(cover: string | null, plan: DomainState["plan"]): string {
  const when = plan.currentPeriodEnd ? longDate(plan.currentPeriodEnd) : null;
  if (!plan.active) return `${cover} this page's domain.`;
  if (!cover) return `This page has a domain plan.${when ? ` It ${plan.cancelAtPeriodEnd ? "ends" : "renews"} ${when}.` : ""}`;
  if (plan.cancelAtPeriodEnd && when) return `${cover} this page's domain now. Its own domain plan ends ${when}.`;
  return `${cover} this page's domain now. Its own domain plan stays until you cancel it${when ? `, and renews ${when}` : ""}.`;
}

/**
 * What covers the page's domain: its Pro, an Agency account, its own domain plan (and its billing), or the ways to get
 * one that the site sells. A domain plan bought before Pro or Agency covered the page stays until it's cancelled.
 * Stripe's checkouts for both come back here (?plan=…, ?pro=…).
 */
function PlanCard({ state }: { state: DomainState }) {
  const { busy, go } = useStripe();
  const { plan, offer, proOffer } = state;
  const cover = coveredBy(state);
  const query = new URLSearchParams(location.search);
  const done = query.get("plan") === "done";
  const proDone = query.get("pro") === "done";
  const open = !cover && !plan.active;
  if (!cover && !plan.active && !plan.status && !offer && !proOffer) return null;
  return (
    <Card title="Plan">
      <div className="grid grid-cols-1 gap-3 text-sm text-neutral-700">
        {done && !plan.active && <p className="rounded-2xl bg-lime/30 px-4 py-3 text-neutral-900">Thanks. Your domain plan turns on as soon as Stripe confirms.</p>}
        {proDone && !state.pro && <p className="rounded-2xl bg-lime/30 px-4 py-3 text-neutral-900">Thanks. Pro turns on as soon as Stripe confirms.</p>}
        {(cover || plan.active) && <p>{planWords(cover, plan)}</p>}
        {open && state.reason && <p>{state.reason}</p>}
        {open && offer && <p>The domain itself you buy from a domain company, like the one you use now.</p>}
        <div className="flex flex-wrap gap-2">
          {open && offer && (
            <Button className="max-sm:w-full" disabled={!!busy} onClick={() => void go("plan", api.domainPlanCheckout)}>
              {busy === "plan" ? "Opening Stripe…" : `Get a domain plan: ${dollars(offer.yearlyUsd)} a year`}
            </Button>
          )}
          {open && proOffer && (
            <Button variant={offer ? "secondary" : "primary"} className="max-sm:w-full" disabled={!!busy} onClick={() => void go("pro", () => api.proCheckout("domain"))}>
              {busy === "pro" ? "Opening Stripe…" : `Get Pro: ${dollars(proOffer.monthlyUsd)} a month`}
            </Button>
          )}
          {(plan.active || plan.status) && (
            <Button variant="secondary" className="max-sm:w-full" disabled={!!busy} onClick={() => void go("portal", api.domainPlanPortal)}>
              {busy === "portal" ? "Opening Stripe…" : "Manage domain plan"}
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}

/** "To connect one, get Pro or a domain plan below.", naming what the Plan card sells; null when it sells nothing. */
function waysBelow(s: DomainState): string | null {
  const ways = [s.proOffer && "Pro", s.offer && "a domain plan"].filter(Boolean);
  return ways.length ? `To connect one, get ${ways.join(" or ")} below.` : null;
}

/** No domain yet: the field, checked as it's typed, with a one-tap fix for a bare domain. */
function ConnectForm({ state, onChange }: { state: DomainState; onChange: (s: DomainState) => void }) {
  const toast = useToast();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const parsed = value.trim() ? parseHostname(value, []) : null;
  const connect = async (hostname: string) => {
    setBusy(true);
    try {
      onChange(await api.connectDomain(hostname));
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "That didn't work. Try again in a minute.", "error");
    } finally {
      setBusy(false);
    }
  };
  if (!state.allowed) {
    return (
      <Card title="Custom domain" description="Your page at an address of your own, like www.yourname.com.">
        <p className="text-sm text-neutral-600">{waysBelow(state) ?? state.reason}</p>
      </Card>
    );
  }
  return (
    <Card title="Custom domain" description="Your page at an address of your own, like www.yourname.com. You keep the domain where you bought it.">
      <form
        className="grid grid-cols-1 gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (parsed?.ok) void connect(parsed.hostname);
        }}
      >
        <label className="grid gap-1.5">
          <span className="text-sm font-semibold">Your domain</span>
          <input className={inputClass} value={value} onChange={(e) => setValue(e.target.value)} placeholder="www.yourname.com" autoCapitalize="none" autoCorrect="off" spellCheck={false} inputMode="url" maxLength={253} />
        </label>
        <p className="text-sm text-neutral-500">Use www or another subdomain, like links.yourname.com.</p>
        {parsed && !parsed.ok && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-red-700">
            <span className="min-w-0 break-words">{parsed.message}</span>
            {parsed.suggestion && (
              // A plain button that wraps: a long domain mustn't push the screen sideways on a phone.
              <button type="button" className="min-h-8 rounded-full bg-neutral-100 px-3 py-1 text-left text-sm font-semibold break-all text-neutral-900 hover:bg-neutral-200" onClick={() => setValue(parsed.suggestion!)}>
                Use {parsed.suggestion}
              </button>
            )}
          </div>
        )}
        <div>
          <Button type="submit" className="max-sm:w-full" disabled={busy || !parsed?.ok}>
            {busy ? "Connecting…" : "Connect"}
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** A row to copy one value of the record from. */
function CopyRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center gap-2 rounded-xl bg-neutral-100 py-1.5 pl-3.5 pr-1.5">
      <span className="min-w-0 flex-1">
        <span className="block text-xs font-semibold uppercase tracking-wider text-neutral-500">{label}</span>
        <span className="block break-all text-sm font-semibold">{value}</span>
      </span>
      <CopyButton text={value} />
    </div>
  );
}

/** A domain connected: the steps and their checks while it's pending; where it lives once it's live; Remove. */
function ConnectedDomain({ page, state, domain, onChange }: { page: PageView; state: DomainState; domain: DomainView; onChange: (s: DomainState) => void }) {
  const host = useHost();
  const toast = useToast();
  const [company, setCompany] = useState<DnsCompanyId>(domain.dnsCompany ?? "other");
  const [confirm, setConfirm] = useDrawerFlag("remove-domain");
  const [removing, setRemoving] = useState(false);
  const [polling, setPolling] = useState(domain.status === "pending");
  const started = useRef(Date.now());

  // Ask again every few seconds while it's pending and the screen is open, for 15 minutes.
  useEffect(() => {
    if (domain.status !== "pending" || !polling) return;
    const timer = setInterval(() => {
      if (Date.now() - started.current > POLL_FOR_MS) {
        setPolling(false);
        return;
      }
      api.domain().then(onChange, () => {});
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [domain.status, polling, onChange]);

  const remove = async () => {
    setRemoving(true);
    try {
      onChange(await api.removeDomain());
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "That didn't work. Try again in a minute.", "error");
    } finally {
      setRemoving(false);
    }
  };
  const removeButton = (
    <Button variant="danger" className="max-sm:w-full" disabled={removing} onClick={() => setConfirm(true)}>
      {removing ? "Removing…" : domain.status === "live" ? "Remove domain" : "Stop connecting"}
    </Button>
  );
  const confirmRemove = (
    <Confirm name="remove-domain" open={confirm} setOpen={setConfirm} title={`Remove ${domain.hostname}?`} action="Remove" danger onConfirm={() => void remove()}>
      It stops showing this page. Your page stays at {host}/{page.handle}.
    </Confirm>
  );

  if (domain.status === "live") {
    return (
      <Card title="Custom domain">
        <div className="grid grid-cols-1 gap-3 text-sm text-neutral-700">
          <p className="break-words text-base font-bold tracking-tight text-neutral-950">
            <a className="underline" href={`https://${domain.hostname}`} target="_blank" rel="noreferrer">
              {domain.hostname}
            </a>{" "}
            is live.
          </p>
          {domain.keepsWorkingUntil && (
            <p className="rounded-2xl bg-amber-50 px-4 py-3 text-amber-900">
              Keeps working until {longDate(domain.keepsWorkingUntil)}. {state.reason}
            </p>
          )}
          <p className="break-words">
            Your page also stays at {host}/{page.handle}. QR codes use that address, so printed codes always work.
          </p>
          <div>{removeButton}</div>
        </div>
        {confirmRemove}
      </Card>
    );
  }

  const steps = domainSteps(company, domain);
  const chosen = DNS_COMPANIES.find((c) => c.id === company)!;
  const guessed = domain.dnsCompany && DNS_COMPANIES.find((c) => c.id === domain.dnsCompany);
  return (
    <Card title="Custom domain">
      <div className="grid grid-cols-1 gap-4 text-sm text-neutral-700">
        <p className="break-words">
          {domain.disconnectsAt ? `${domain.hostname} stopped working.` : `Connecting ${domain.hostname}.`} One record at your DNS company points it here.
        </p>
        <label className="grid gap-1.5">
          <span className="break-words font-semibold text-neutral-950">Who runs DNS for {domain.apex}?</span>
          <select className={inputClass} value={company} onChange={(e) => setCompany(e.target.value as DnsCompanyId)}>
            {DNS_COMPANIES.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          {guessed && guessed.id !== "other" && <span className="text-neutral-500">We think it's {guessed.name}.</span>}
        </label>
        <ol className="grid list-decimal gap-2 pl-5">
          {steps.cname.map((s, i) => (
            <li key={i} className="break-words">
              {s}
            </li>
          ))}
        </ol>
        <div className="grid gap-2">
          <CopyRow label="Name" value={domain.name} />
          <CopyRow label="Target" value={domain.target} />
        </div>
        {steps.forward.length > 0 && (
          <div className="grid gap-2">
            <p className="break-words font-semibold text-neutral-950">Send {domain.apex} here too</p>
            <ol className="grid list-decimal gap-2 pl-5">
              {steps.forward.map((s, i) => (
                <li key={i} className="break-words">
                  {s}
                </li>
              ))}
            </ol>
          </div>
        )}
        <a className="font-semibold underline" href={chosen.help} target="_blank" rel="noreferrer">
          {chosen.id === "other" ? "What a CNAME record is" : `${chosen.name}'s help with DNS records`}
        </a>
        {domain.problem && <p className="break-words rounded-2xl bg-neutral-50 px-4 py-3 ring-1 ring-black/5">{domain.problem}</p>}
        {domain.disconnectsAt && (
          <p className="rounded-2xl bg-amber-50 px-4 py-3 text-amber-900">If it isn't working again by {longDate(domain.disconnectsAt)}, it's disconnected. Your page stays at its usual address either way.</p>
        )}
        <div className="flex flex-wrap gap-2">
          {!polling && (
            <Button
              variant="secondary"
              className="max-sm:w-full"
              onClick={() => {
                started.current = Date.now();
                setPolling(true);
                api.domain().then(onChange, () => {});
              }}
            >
              Check again
            </Button>
          )}
          {removeButton}
        </div>
        {polling && <p className="text-neutral-500">Checking every few seconds while this screen is open.</p>}
      </div>
      {confirmRemove}
    </Card>
  );
}
