import type { ReactNode } from "react";
import { api, type Me, type PageView } from "../api";
import { useConfig, useHost } from "../config";
import { type Access, type EditorRoute, sectionLabel as labelOf, sectionsFor } from "../nav";
import { navigate } from "../router";
import { Drawer, useDrawerFlag } from "./overlay";
import { ShareContent } from "./ShareCard";
import { Button, cx, Logo, UiIcon, type UiIconName } from "./ui";

function go(e: React.MouseEvent, path: string) {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  navigate(path);
}

const sectionLabel = (route: EditorRoute, page: string) => (route.section === "page" ? page : labelOf(route.section));

/** The switcher's last options: claim a handle for another page (/edit/new), and every page with its numbers. */
const NEW_PAGE = "new";
const ALL_PAGES = "all";
/** Past this many pages, the switcher is a button to All my pages instead of a long list. */
const LIST_UP_TO = 5;

/**
 * Which page the editor works on, "All my pages…" (for people with several) and "New page…". On desktop it's always
 * there; on phones only for people with several pages (it takes the place of the section's name), and More has New
 * page. With more than five pages it's a button that opens All my pages.
 */
function PageSwitcher({ me, page, className }: { me: Me; page: PageView; className?: string }) {
  const pages = me.pages.length ? me.pages : [{ id: page.id, handle: page.handle, name: page.displayName, role: me.role }];
  const look = cx("h-9 truncate rounded-full bg-white px-3 text-base font-semibold shadow-sm ring-1 ring-black/5 lg:text-sm", className);
  if (pages.length > LIST_UP_TO) {
    return (
      <button type="button" aria-label={`Page you're editing: @${page.handle}. All my pages`} onClick={() => navigate("/edit/pages")} className={cx(look, "inline-flex items-center gap-1")}>
        <span className="truncate">@{page.handle}</span>
        <UiIcon name="chevronRight" className="size-4 shrink-0 text-neutral-400" />
      </button>
    );
  }
  return (
    <select
      aria-label="Page you're editing"
      value={page.id}
      onChange={(e) => {
        if (e.target.value === NEW_PAGE) navigate("/edit/new");
        else if (e.target.value === ALL_PAGES) navigate("/edit/pages");
        else void api.switchPage(e.target.value).then(() => location.assign("/edit"));
      }}
      className={look}
    >
      {pages.map((p) => (
        <option key={p.id} value={p.id}>
          @{p.handle}
          {p.role === "owner" ? "" : ` (${p.role})`}
        </option>
      ))}
      {pages.length > 1 && <option value={ALL_PAGES}>All my pages…</option>}
      <option value={NEW_PAGE}>+ New page…</option>
    </select>
  );
}

/**
 * The editor frame: a top bar, a sidebar (a slim rail from 1024px, labels from 1280px), and on phones a
 * bottom tab bar with More. Share opens a popover on desktop and a drawer on phones.
 */
export function Shell({ me, page, route, access, onLogout, onPreview, children }: { me: Me; page: PageView; route: EditorRoute; access: Access; onLogout: () => void; onPreview: () => void; children: ReactNode }) {
  const host = useHost();
  const help = useConfig()?.help ?? null;
  const sections = sectionsFor(access);
  const url = `${location.origin}/${page.handle}`;
  const [shareOpen, setShareOpen] = useDrawerFlag("share");
  const [moreOpen, setMoreOpen] = useDrawerFlag("more");
  const logout = () => void api.logout().then(onLogout);
  const several = me.pages.length > 1;

  return (
    <div className="min-h-svh">
      <header className="sticky top-0 z-30 border-b border-black/5 bg-[#f4f4f0]/90 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-[1440px] items-center gap-2 pl-4 pr-2 lg:h-16 lg:gap-3 lg:px-6">
          <a href="/" aria-label="stomp.to home" className="shrink-0">
            <Logo className="text-lg max-lg:hidden" />
            <Logo markOnly className="lg:hidden" />
          </a>
          {several ? (
            <PageSwitcher me={me} page={page} className="min-w-0 max-w-full flex-1 lg:hidden" />
          ) : (
            <span className="min-w-0 flex-1 truncate text-[15px] font-bold lg:hidden">{sectionLabel(route, `${host}/${page.handle}`)}</span>
          )}
          <span className="hidden flex-1 lg:block" />
          <PageSwitcher me={me} page={page} className="max-w-48 shrink-0 max-lg:hidden" />
          <a href={url} target="_blank" rel="noreferrer" className="hidden max-w-64 items-center gap-1.5 truncate rounded-full bg-white px-3.5 py-2 text-sm font-semibold shadow-sm ring-1 ring-black/5 lg:inline-flex">
            {host}/{page.handle}
            <UiIcon name="external" className="size-3.5 shrink-0 text-neutral-400" />
          </a>
          <Button variant="secondary" className="bg-white shadow-sm ring-1 ring-black/5 max-lg:hidden" onClick={() => setShareOpen(true)}>
            <UiIcon name="share" className="size-4" /> Share
          </Button>
          <button type="button" aria-label="Share" onClick={() => setShareOpen(true)} className="grid size-11 place-items-center rounded-full text-neutral-800 hover:bg-white lg:hidden">
            <UiIcon name="share" className="size-5" />
          </button>
          <Button size="sm" className="h-9 px-3.5 lg:hidden" onClick={onPreview}>
            <UiIcon name="eye" className="size-4" /> Preview
          </Button>
          <button
            type="button"
            title={`Sign out (${me.user.email})`}
            aria-label="Sign out"
            className="hidden size-10 place-items-center rounded-full text-neutral-500 hover:bg-white hover:text-neutral-950 lg:grid"
            onClick={logout}
          >
            <UiIcon name="logout" className="size-[18px]" />
          </button>
        </div>
      </header>

      <div className="mx-auto flex max-w-[1440px] gap-6 px-4 lg:px-6">
        <nav aria-label="Editor" className="sticky top-16 hidden w-[72px] shrink-0 flex-col gap-1 self-start py-6 lg:flex xl:w-[216px]">
          {sections.map((s) => {
            const active = route.section === s.id;
            return (
              <a
                key={s.id}
                href={s.path}
                onClick={(e) => go(e, s.path)}
                aria-current={active ? "page" : undefined}
                className={cx(
                  "flex flex-col items-center gap-1 rounded-2xl px-1 py-2.5 text-[11px] font-semibold transition xl:flex-row xl:gap-2.5 xl:px-3 xl:py-2.5 xl:text-sm",
                  active ? "bg-white text-neutral-950 shadow-sm ring-1 ring-black/5" : "text-neutral-500 hover:bg-white/60 hover:text-neutral-950",
                )}
              >
                <UiIcon name={s.icon} className="size-5 xl:size-[18px]" />
                {s.label}
              </a>
            );
          })}
          <a href="/edit/settings/ai" onClick={(e) => go(e, "/edit/settings/ai")} className="mt-5 hidden rounded-2xl bg-neutral-950 p-4 text-white hover:bg-neutral-800 xl:block">
            <span className="flex items-center gap-2 text-sm font-bold">
              <UiIcon name="sparkles" className="size-4 text-lime" /> Edit by asking your AI
            </span>
            <span className="mt-1 block text-xs leading-relaxed text-neutral-300">Claude, ChatGPT and other AI apps can do everything here.</span>
          </a>
        </nav>
        <main className="min-w-0 flex-1 pb-28 pt-4 lg:pb-12 lg:pt-6">{children}</main>
      </div>

      <nav aria-label="Editor" className="fixed inset-x-0 bottom-0 z-40 border-t border-black/10 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden">
        <div className="mx-auto flex max-w-lg">
          {sections.filter((s) => s.phoneTab).map((s) => (
            <Tab key={s.id} icon={s.icon} label={s.label} active={route.section === s.id && !moreOpen} href={s.path} />
          ))}
          <button type="button" onClick={() => setMoreOpen(true)} aria-expanded={moreOpen} className={cx("flex h-16 flex-1 flex-col items-center justify-center gap-1 text-[11px] font-semibold", route.section === "settings" || moreOpen ? "text-neutral-950" : "text-neutral-500")}>
            <UiIcon name="more" className="size-6" />
            More
          </button>
        </div>
      </nav>

      <Drawer label="Share your page" open={shareOpen} onClose={() => setShareOpen(false)} desktop="popover">
        <h2 className="mb-4 text-base font-bold tracking-tight">Share your page</h2>
        <ShareContent page={page} />
      </Drawer>

      <Drawer label="More" open={moreOpen} onClose={() => setMoreOpen(false)} desktop="none">
        <ul className="divide-y divide-black/5">
          <MoreRow icon="settings" label="Settings" detail="Page, AI, import, account" onClick={() => navigate("/edit/settings", true)} />
          <MoreRow icon="plus" label="New page" detail="Another page on this account" onClick={() => navigate("/edit/new", true)} />
          <MoreRow icon="sparkles" label="Connect your AI" detail="Claude, ChatGPT and more" onClick={() => navigate("/edit/settings/ai", true)} />
          {help && (
            <MoreRow
              icon="help"
              label="Help and guides"
              onClick={() => {
                setMoreOpen(false);
                window.open(help, "_blank", "noopener");
              }}
            />
          )}
          <MoreRow icon="logout" label="Sign out" detail={me.user.email} danger onClick={logout} />
        </ul>
      </Drawer>
    </div>
  );
}

function Tab({ icon, label, active, href }: { icon: UiIconName; label: string; active: boolean; href: string }) {
  return (
    <a href={href} onClick={(e) => go(e, href)} aria-current={active ? "page" : undefined} className={cx("flex h-16 flex-1 flex-col items-center justify-center gap-1 text-[11px] font-semibold", active ? "text-neutral-950" : "text-neutral-500")}>
      <UiIcon name={icon} className="size-6" />
      {label}
    </a>
  );
}

function MoreRow({ icon, label, detail, onClick, danger }: { icon: UiIconName; label: string; detail?: string; onClick: () => void; danger?: boolean }) {
  return (
    <li>
      <button type="button" onClick={onClick} className={cx("flex min-h-14 w-full items-center gap-3 py-2 text-left text-[15px] font-semibold", danger ? "text-red-600" : "text-neutral-950")}>
        <UiIcon name={icon} className="size-5 shrink-0 opacity-70" />
        <span className="flex-1">{label}</span>
        {detail && <span className="max-w-[50%] truncate text-sm font-medium text-neutral-500">{detail}</span>}
      </button>
    </li>
  );
}
