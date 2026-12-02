import type { Me } from "../api";
import { useHost } from "../config";
import { ImportCard } from "../components/ImportCard";
import { PeopleScreen } from "../components/PeopleScreen";
import { AffiliatesScreen, liveRedirect, PrivateScreen, RedirectScreen, SeoScreen, TrackingScreen, UtmScreen } from "../components/settingsScreens";
import { VerifyScreen } from "../components/VerifyScreen";
import { AccountScreen, RequirePasskeyScreen } from "../components/PasskeyScreens";
import { verifiedLabel } from "../../shared/verify";
import { Button, Card, CopyButton, SectionHeader, UiIcon } from "../components/ui";
import { canManageStore, type SettingsRow, settingsRowShown } from "../nav";
import { SellingScreen } from "../components/SellingScreen";
import { useStore } from "../components/storeStatus";
import { closeOverlay, openOverlay } from "../router";
import type { SectionProps } from "../Workspace";
import { Connect } from "./Connect";

type StoreDetail = ReturnType<typeof useStore>["state"];

/** The Selling row's one line: where Stripe stands, or what's inside. */
const sellingDetail = (s: StoreDetail) =>
  !s ? "Stripe, refunds, sales tax and Pro" : !s.ready ? "Almost ready" : s.canSell ? (s.pro.active ? "Ready to sell · Pro" : "Ready to sell") : s.connected ? "Finish setting up Stripe" : "Connect Stripe to sell";

const ROWS: Record<SettingsRow, { label: string; detail: (p: SectionProps["page"], me: Me, store: StoreDetail, host: string) => string }> = {
  handle: { label: "Handle", detail: (p, _me, _store, host) => `${host}/${p.handle}` },
  verified: { label: "Verified badge", detail: (p) => (p.settings.verified ? `Verified: ${verifiedLabel(p.settings.verified)}` : "Prove the page is really yours") },
  people: { label: "People", detail: (_, me) => (me.role === "owner" ? "Invite admins and editors, or hand the page over" : `You're ${me.role === "admin" ? "an admin" : "an editor"} here`) },
  passkeys: { label: "Require passkeys", detail: (_, me) => (me.requirePasskey ? "On: everyone signs in with a passkey" : "Off") },
  seo: { label: "Search and sharing", detail: (p) => (p.settings.seo.title || p.settings.seo.description || p.settings.seo.imageUrl ? "Custom" : "Default") },
  redirect: { label: "Send everyone to one link", detail: (p) => (liveRedirect(p) ? "On now" : p.settings.redirect ? "Scheduled" : "Off") },
  private: { label: "Private page", detail: (p) => (p.settings.private ? "On: passcode needed" : "Off") },
  selling: { label: "Selling", detail: (_, __, store) => sellingDetail(store) },
  utm: { label: "UTM tags", detail: (p) => (p.settings.utm ? "On" : "Off") },
  tracking: { label: "Meta Pixel and Google Analytics", detail: (p) => [p.settings.tracking.metaPixel && "Meta Pixel", p.settings.tracking.ga4 && "Google Analytics"].filter(Boolean).join(" and ") || "Off" },
  affiliates: { label: "Affiliate tags", detail: (p) => [p.settings.affiliates.amazon && "Amazon", p.settings.affiliates.bookshop && "Bookshop.org"].filter(Boolean).join(" and ") || "For book buttons" },
  ai: { label: "Connect your AI", detail: () => "Claude, ChatGPT and other AI apps" },
  import: { label: "Import from Linktree", detail: () => "Links, images, icons and colors" },
  account: { label: "Account", detail: (_, me) => (me.passkeys.count ? `${me.user.email} · ${me.passkeys.count === 1 ? "1 passkey" : `${me.passkeys.count} passkeys`}` : me.user.email) },
};

const GROUPS: { title: string; rows: SettingsRow[] }[] = [
  { title: "This page", rows: ["handle", "verified", "people", "passkeys", "seo", "redirect", "private", "selling"] },
  { title: "Links and tracking", rows: ["utm", "tracking", "affiliates"] },
  { title: "People and AI", rows: ["ai"] },
  { title: "Move and account", rows: ["import", "account"] },
];

/** Settings: a grouped list; each row opens its own screen at /edit/settings/<row>. */
/** Rows that need the page settings table (migration 0003); hidden until it exists. */
const NEEDS_SETTINGS: SettingsRow[] = ["verified", "passkeys", "seo", "redirect", "private", "utm", "tracking", "affiliates"];

export function Settings({ page, mutate, apply, route, me, onLogout, onMeChange, access }: SectionProps & { me: Me; onLogout: () => void; onMeChange: (patch: Partial<Me>) => void }) {
  const host = useHost();
  const store = useStore();
  // Editors change content and look; page-wide settings (and selling) are for the owner and admins.
  // "Require passkeys" also waits for passkeys to exist (migration 0010).
  const shown = (r: SettingsRow) =>
    (page.settings.ready || !NEEDS_SETTINGS.includes(r)) && (me.role !== "editor" || !NEEDS_SETTINGS.includes(r)) && (r !== "passkeys" || me.passkeys.ready) && settingsRowShown(r, access);
  const row = route.row && shown(route.row) ? route.row : null;
  const groups = GROUPS.map((g) => ({ ...g, rows: g.rows.filter(shown) })).filter((g) => g.rows.length);
  if (row) {
    return (
      <div className="mx-auto flex max-w-3xl flex-col gap-5">
        <a
          href="/edit/settings"
          onClick={(e) => {
            e.preventDefault();
            closeOverlay("/edit/settings");
          }}
          className="-ml-2 inline-flex h-11 items-center gap-1 self-start rounded-full px-2 text-sm font-semibold text-neutral-600 hover:bg-white"
        >
          <UiIcon name="chevronLeft" className="size-4" /> Settings
        </a>
        {row === "handle" && (
          <Card title="Handle" description="Your address on stomp.to. It can't be changed.">
            <div className="flex items-center gap-2 rounded-xl bg-neutral-100 py-1.5 pl-3.5 pr-1.5">
              <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                {host}/{page.handle}
              </span>
              <CopyButton text={`${location.origin}/${page.handle}`} />
            </div>
          </Card>
        )}
        {row === "people" && <PeopleScreen page={page} selling={canManageStore(access)} />}
        {row === "verified" && <VerifyScreen page={page} mutate={mutate} />}
        {row === "seo" && <SeoScreen page={page} mutate={mutate} />}
        {row === "redirect" && <RedirectScreen page={page} mutate={mutate} />}
        {row === "private" && <PrivateScreen page={page} mutate={mutate} />}
        {row === "selling" && <SellingScreen role={me.role} />}
        {row === "utm" && <UtmScreen page={page} mutate={mutate} />}
        {row === "tracking" && <TrackingScreen page={page} mutate={mutate} />}
        {row === "affiliates" && <AffiliatesScreen page={page} mutate={mutate} />}
        {row === "ai" && <Connect page={page} store={access.storeEnabled} />}
        {row === "import" && <ImportCard onImported={apply} />}
        {row === "passkeys" && <RequirePasskeyScreen me={me} onChange={(on) => onMeChange({ requirePasskey: on })} />}
        {row === "account" && <AccountScreen me={me} onLogout={onLogout} />}
      </div>
    );
  }

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <SectionHeader title="Settings" description="Everything about the page as a whole." />
      {groups.map((g) => (
        <section key={g.title}>
          <h2 className="mb-2 ml-1 text-xs font-bold uppercase tracking-wider text-neutral-500">{g.title}</h2>
          <ul className="divide-y divide-black/5 overflow-hidden rounded-3xl bg-white ring-1 ring-black/5">
            {g.rows.map((r) => (
              <li key={r}>
                <a
                  href={`/edit/settings/${r}`}
                  onClick={(e) => {
                    e.preventDefault();
                    openOverlay(`/edit/settings/${r}`);
                  }}
                  className="flex min-h-14 items-center gap-3 px-4 py-3 hover:bg-neutral-50"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-[15px] font-semibold">{ROWS[r].label}</span>
                    <span className="block truncate text-sm text-neutral-500">{ROWS[r].detail(page, me, store.state, host)}</span>
                  </span>
                  <UiIcon name="chevronRight" className="size-4 shrink-0 text-neutral-400" />
                </a>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
