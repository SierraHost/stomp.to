import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AddCatalog } from "../components/AddCatalog";
import { BlockList, HeaderCard } from "../components/BlockList";
import { BlockSheet } from "../components/BlockSheet";
import { CardStarterCard, CardStarterDrawer } from "../components/CardStarter";
import { ChurchCard, ChurchStarterDrawer } from "../components/ChurchStarter";
import { DescribeCard } from "../components/DescribeCard";
import { ImportCard } from "../components/ImportCard";
import { Drawer, Sheet, useDrawerFlag } from "../components/overlay";
import { PreviewLayout } from "../components/PreviewLayout";
import { ProductSheet } from "../components/ProductSheet";
import { ProfileCard } from "../components/ProfileCard";
import { SaveOnClose, useFlushRegistry } from "../components/saveOnClose";
import { SocialsCard } from "../components/SocialsCard";
import { liveRedirect } from "../components/settingsScreens";
import { Button, cx, SectionHeader, UiIcon, useToast } from "../components/ui";
import { canManageStore, closeAction, editorPath, type SheetRoute } from "../nav";
import { closeOverlay, navigate, openOverlay } from "../router";
import type { SectionProps } from "../Workspace";

const pathOf = (sheet: SheetRoute | null) => editorPath({ section: "page", sheet, row: null });

/** A page-wide state worth knowing while editing (a live redirect, a private page), with a way to change it. */
function Banner({ tone, href, action, children }: { tone: "amber" | "violet"; href: string; action: string; children: React.ReactNode }) {
  return (
    <div className={cx("flex items-center gap-3 rounded-2xl px-4 py-3 text-sm font-semibold", tone === "amber" ? "bg-amber-100 text-amber-900" : "bg-violet-100 text-violet-900")}>
      <span className="min-w-0 flex-1 break-words">{children}</span>
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          navigate(href);
        }}
        className="shrink-0 rounded-full bg-white/70 px-3 py-1.5 hover:bg-white"
      >
        {action}
      </a>
    </div>
  );
}

/** The Page section: the header, the blocks top to bottom, the Add catalog and each block's sheet. */
export function Editor({ page, mutate, apply, version, route, access, reorderBlocks, reorderSocials }: SectionProps & { reorderBlocks: (ids: string[]) => void; reorderSocials: (ids: string[]) => void }) {
  const toast = useToast();
  const registry = useFlushRegistry();
  const empty = page.blocks.length === 0 && page.socials.length === 0;
  const [church, setChurch] = useDrawerFlag("church-starter");
  const [card, setCard] = useDrawerFlag("card-starter");
  const routeSheet = route.sheet;

  // The sheet on screen lags the route: when Back or Escape drops a sheet that still has unsaved
  // edits, it stays mounted while they save, and comes back (with the error toast) if a save fails.
  const [shown, setShown] = useState<SheetRoute | null>(routeSheet);
  const latest = useRef(routeSheet);
  latest.current = routeSheet;
  const flushing = useRef(false);
  useEffect(() => {
    if (pathOf(routeSheet) === pathOf(shown)) return;
    if (shown && shown.kind !== "add" && registry.hasDirty()) {
      if (flushing.current) return;
      flushing.current = true;
      const leaving = shown;
      void registry.flushAll().then((ok) => {
        flushing.current = false;
        if (ok) return setShown(latest.current);
        // Put the sheet's address back: over the entry we're on if it's one of ours, else as a new one.
        if (closeAction(history.state) === "back") navigate(pathOf(leaving), true, history.state);
        else openOverlay(pathOf(leaving));
      });
      return;
    }
    setShown(routeSheet);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathOf(routeSheet)]);

  // Leaving the Page section (the sidebar stays clickable on desktop) saves what's open first. A layout
  // cleanup runs before the fields unregister, so their pending saves are still there.
  useLayoutEffect(
    () => () => {
      if (registry.hasDirty()) void registry.flushAll();
    },
    [registry],
  );

  // A link to a block that's gone (deleted, or from an old email) lands on the page instead.
  useEffect(() => {
    if (routeSheet?.kind === "block" && !page.blocks.some((b) => b.id === routeSheet.id)) {
      navigate("/edit", true);
      toast("That block isn't on your page anymore.", "error");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeSheet?.kind === "block" ? routeSheet.id : null]);

  // Switching sheets replaces the entry, keeping whether the editor pushed it, so Done never leaves the editor.
  const open = (sheet: SheetRoute) => {
    if (route.sheet) navigate(pathOf(sheet), true, history.state);
    else openOverlay(pathOf(sheet));
  };
  const done = async () => {
    if (await registry.flushAll()) closeOverlay("/edit");
  };

  const block = shown?.kind === "block" ? page.blocks.find((b) => b.id === shown.id) : undefined;
  const panel =
    shown?.kind === "header" ? (
      <Sheet title="Edit header" onDone={() => void done()}>
        <div className="flex flex-col gap-4 [&>section]:p-0 [&>section]:shadow-none [&>section]:ring-0">
          <ProfileCard page={page} mutate={mutate} />
          <SocialsCard page={page} mutate={mutate} reorder={reorderSocials} />
        </div>
      </Sheet>
    ) : block?.type === "product" ? (
      <ProductSheet
        key={block.id}
        block={block}
        page={page}
        access={access}
        mutate={mutate}
        onDone={() => void done()}
        onDeleted={() => {
          registry.discard();
          closeOverlay("/edit");
        }}
      />
    ) : block ? (
      <BlockSheet
        key={block.id}
        block={block}
        avatarUrl={page.avatarUrl}
        mutate={mutate}
        onDone={() => void done()}
        onDeleted={() => {
          // Unsaved edits to a block being deleted are dropped, not sent after the delete.
          registry.discard();
          closeOverlay("/edit");
        }}
      />
    ) : undefined;

  return (
    <SaveOnClose registry={registry}>
      <PreviewLayout handle={page.handle} version={version} panel={panel}>
        <SectionHeader
          title="Page"
          description="What visitors see, top to bottom. Tap anything to edit it."
          action={
            <Button className="max-lg:h-12 max-lg:w-full" onClick={() => open({ kind: "add" })}>
              <UiIcon name="plus" className="size-4" /> Add
            </Button>
          }
        />
        {liveRedirect(page) && (
          <Banner tone="amber" href="/edit/settings/redirect" action="Change">
            Everyone who opens your page goes to {liveRedirect(page)}
          </Banner>
        )}
        {page.settings.private && (
          <Banner tone="violet" href="/edit/settings/private" action="Change">
            Your page is private. Visitors need the passcode.
          </Banner>
        )}
        <HeaderCard page={page} onOpen={() => open({ kind: "header" })} />
        {empty && (
          <>
            <DescribeCard onBuilt={apply} />
            <ImportCard onImported={apply} />
            <CardStarterCard onStart={() => setCard(true)} />
            <ChurchCard onStart={() => setChurch(true)} />
          </>
        )}
        <BlockList page={page} mutate={mutate} reorder={reorderBlocks} onOpen={(id) => open({ kind: "block", id })} onAdd={() => open({ kind: "add" })} selected={block?.id} />
      </PreviewLayout>
      <Drawer label="Add to your page" open={shown?.kind === "add"} onClose={() => closeOverlay("/edit")} desktop="modal" wide>
        <AddCatalog
          page={page}
          mutate={mutate}
          apply={apply}
          sell={canManageStore(access)}
          first={(history.state as { addGroup?: string } | null)?.addGroup === "sell" ? "Sell" : undefined}
          onClose={() => closeOverlay("/edit")}
          onCreated={(id) => {
            // Only if the catalog is still open: a block that finishes adding after it closed just appears in the list.
            if (location.pathname !== "/edit/add") return;
            if (id) navigate(pathOf({ kind: "block", id }), true, history.state);
            else closeOverlay("/edit");
          }}
        />
      </Drawer>
      {/* Outside the empty-page cards, so it stays open to show what was added once the page has blocks. */}
      <ChurchStarterDrawer open={church} onClose={() => setChurch(false)} apply={apply} />
      <CardStarterDrawer open={card} onClose={() => setCard(false)} page={page} apply={apply} />
    </SaveOnClose>
  );
}
