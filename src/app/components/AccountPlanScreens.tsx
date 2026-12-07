import { useEffect, useState } from "react";
import { dollars } from "../../shared/prices";
import { api, type AccountPlanView, ApiError } from "../api";
import { Button, Card, cx, inputClass, useToast } from "./ui";

const longDate = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
const n = (x: number) => x.toLocaleString("en-US");
const clientPages = (count: number) => `${n(count)} client ${count === 1 ? "page" : "pages"}`;
/** Past this share of a pool, the screen says to email for more. */
const NEAR = 0.8;

/** Sends the browser to Stripe (checkout or portal), or says why it can't. */
function useStripeLink() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const go = async (open: () => Promise<{ url: string }>) => {
    setBusy(true);
    try {
      location.assign((await open()).url);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "Stripe didn't open. Try again in a minute.", "error");
      setBusy(false);
    }
  };
  return { busy, go };
}

/**
 * Settings → Plan: the account's own plan. Without Agency, what it costs for the client pages this account runs now
 * and a way to buy it; with Agency, this month's price, the next bill, the cap, today's shared pools and Stripe's
 * portal. Every number comes from the server, which reads them from config.
 */
export function PlanScreen() {
  const [view, setView] = useState<AccountPlanView | Error | null>(null);
  const { busy, go } = useStripeLink();
  const done = new URLSearchParams(location.search).get("agency") === "done";
  useEffect(() => {
    api.accountPlan().then(setView, (e) => setView(e instanceof ApiError ? e : new Error("Couldn't load your plan.")));
  }, []);

  if (view instanceof Error) return <Card title="Plan"><p className="text-sm text-red-700">{view.message}</p></Card>;
  if (!view) return <Card title="Plan"><p className="text-sm text-neutral-500">Loading…</p></Card>;
  const { offer, agency, clients, priceUsd, contact } = view;
  const email = contact ? (
    <a className="font-semibold underline" href={`mailto:${contact}`}>
      {contact}
    </a>
  ) : null;
  const manage = (
    <Button size="lg" variant="secondary" className="max-sm:w-full" disabled={busy} onClick={() => void go(api.agencyPortal)}>
      {busy ? "Opening Stripe…" : "Manage billing"}
    </Button>
  );

  if (agency.active) {
    return (
      <Card title="Plan" description="Your account's own plan. It covers every page you own or help run, and your staff.">
        <div className="grid grid-cols-1 gap-3 text-sm text-neutral-700">
          <p className="text-base font-bold tracking-tight text-neutral-950">
            Agency is on. {clientPages(clients.count)}
            {priceUsd !== null && `: ${dollars(priceUsd)} this month`}.
          </p>
          {agency.currentPeriodEnd && <p>{agency.cancelAtPeriodEnd ? `Agency ends ${longDate(agency.currentPeriodEnd)}.` : view.nextBillAt ? `Next bill: ${longDate(view.nextBillAt)}.` : null}</p>}
          {clients.cap !== null && (
            <p>
              Up to {clientPages(clients.cap)}.
              {email && (
                <>
                  {" "}
                  More than {n(clients.cap)}? Email us at {email}.
                </>
              )}
            </p>
          )}
          {view.pools && (
            <ul className="grid grid-cols-1 gap-2">
              {(
                [
                  ["API and AI-app calls today", view.pools.api],
                  ["Webhook deliveries today", view.pools.hooks],
                ] as const
              ).map(([label, pool]) => (
                <li key={label} className="rounded-2xl bg-neutral-50 px-4 py-3 ring-1 ring-black/5">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <span className="font-semibold">{label}</span>
                    <span className="tabular-nums text-neutral-600">
                      {n(pool.used)} of {n(pool.limit)}
                    </span>
                  </div>
                  {email && pool.limit > 0 && pool.used / pool.limit >= NEAR && <p className="mt-1 text-neutral-500">Need more? Email us at {email}.</p>}
                </li>
              ))}
            </ul>
          )}
          <p>Shared by you and your staff, on every client page. They start again at midnight UTC.</p>
          <p>Pages you hand over stay client pages while you're still on them.</p>
          {view.feePercent > 0 && <p>Selling still costs {view.feePercent}% a sale on a page without its own Pro.</p>}
          <div className="flex flex-wrap gap-2">{manage}</div>
        </div>
      </Card>
    );
  }

  return (
    <Card title="Plan" description="Your account's own plan. It covers every page you own or help run, and your staff.">
      <div className="grid grid-cols-1 gap-3 text-sm text-neutral-700">
        {done && <p className="rounded-2xl bg-lime/30 px-4 py-3 text-neutral-900">Thanks. Agency turns on as soon as Stripe confirms.</p>}
        {offer ? (
          <>
            <p className="text-base font-bold tracking-tight text-neutral-950">
              Agency: {dollars(offer.monthlyUsd)} a month with {clientPages(offer.includedClients)}, then {dollars(offer.extraClientUsd)} a month for each one after.
            </p>
            <p>
              A client page is a page you own or help run as an admin or editor. With Agency, each one can have more people, connections and contacts, and you get
              staff who can help run them all, and bigger daily limits for AI apps, shared by your account.
            </p>
            <p>
              You have {clientPages(clients.count)} now{priceUsd !== null && `: ${dollars(priceUsd)} a month`}. The bill follows your client pages, counted once a day.
            </p>
            {view.feePercent > 0 && (
              <p>
                Selling still costs {view.feePercent}% a sale, unless a page has its own Pro{view.proMonthlyUsd !== null && ` (${dollars(view.proMonthlyUsd)} a month)`}.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button size="lg" className="max-sm:w-full" disabled={busy} onClick={() => void go(api.agencyCheckout)}>
                {busy ? "Opening Stripe…" : "Get Agency"}
              </Button>
              {agency.status && manage}
            </div>
          </>
        ) : (
          <>
            <p>Agency has ended for this account. See past invoices in Stripe.</p>
            {agency.status && <div className="flex flex-wrap gap-2">{manage}</div>}
          </>
        )}
      </div>
    </Card>
  );
}

type Staff = Awaited<ReturnType<typeof api.staff>>;

/**
 * Settings → Staff: the account's staff, who get its role on every page it runs (an admin's at most), and its
 * pending invites; and the accounts this person is on the staff of, which they can leave.
 */
export function StaffScreen() {
  const toast = useToast();
  const [data, setData] = useState<Staff | null>(null);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => api.staff().then(setData, (e) => toast(e instanceof ApiError ? e.message : "Couldn't load your staff.", "error"));
  useEffect(() => void load(), []); // eslint-disable-line react-hooks/exhaustive-deps
  const act = async (run: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await run();
      toast(done);
      await load();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "That didn't work.", "error");
    }
    setBusy(false);
  };
  if (!data) return <Card title="Staff"><p className="text-sm text-neutral-500">Loading…</p></Card>;
  const used = data.staff.length + data.invites.length;
  const yours = data.limit > 0 || data.staff.length > 0 || data.invites.length > 0;

  return (
    <div className="grid grid-cols-1 gap-5">
      {yours && (
        <Card
          title="Your staff"
          description={`They get your role on every page you run, as an admin at most. They can't buy Pro, hand a page over or connect payouts. ${n(used)} of ${n(data.limit)}.`}
        >
          <ul className="grid grid-cols-1 gap-2">
            {data.staff.map((s) => (
              <li key={s.userId} className="flex flex-wrap items-center gap-3 rounded-2xl bg-neutral-50 px-4 py-3 ring-1 ring-black/5">
                <div className="min-w-0 flex-1 truncate text-sm font-semibold">{s.email}</div>
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void act(() => api.removeStaff(s.userId), "Removed")}>
                  Remove
                </Button>
              </li>
            ))}
            {data.invites.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center gap-3 rounded-2xl px-4 py-3 ring-1 ring-dashed ring-black/15">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold">{i.email}</div>
                  <div className="text-xs text-neutral-500">Invited · not accepted yet</div>
                </div>
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void act(() => api.revokeStaffInvite(i.id), "Invite canceled")}>
                  Cancel
                </Button>
              </li>
            ))}
          </ul>
          {data.limit > 0 && (
            <form
              className="mt-3 flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  const { devLink } = await api.inviteStaff(email);
                  if (devLink) console.info("Staff invite link:", devLink);
                  setEmail("");
                }, "Invite sent");
              }}
            >
              <input
                type="email"
                required
                aria-label="Email address"
                placeholder="name@example.com"
                className={cx(inputClass, "min-w-0 flex-1")}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <Button type="submit" disabled={busy || !email} className="max-sm:w-full">
                Invite
              </Button>
            </form>
          )}
        </Card>
      )}
      {data.staffFor.length > 0 && (
        <Card title="Staff you're on" description="You help run every page these accounts run. Leaving takes you off all of them at once.">
          <ul className="grid grid-cols-1 gap-2">
            {data.staffFor.map((a) => (
              <li key={a.accountId} className="flex flex-wrap items-center gap-3 rounded-2xl bg-neutral-50 px-4 py-3 ring-1 ring-black/5">
                <div className="min-w-0 flex-1 truncate text-sm font-semibold">{a.email}</div>
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void act(() => api.leaveAgency(a.accountId), "You left")}>
                  Leave
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
