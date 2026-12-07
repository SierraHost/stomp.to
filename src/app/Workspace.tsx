import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, type Me, type Mutate, type PageView } from "./api";
import { useDrawerFlag } from "./components/overlay";
import { isScrollLocked, scrollPageTo } from "./scrollLock";
import { PasskeyOffer } from "./components/PasskeyScreens";
import { FullScreenPreview } from "./components/PhonePreview";
import { Shell } from "./components/Shell";
import { StoreProvider } from "./components/storeStatus";
import { useToast } from "./components/ui";
import { useConfig } from "./config";
import { type Access, canManageStore, type EditorRoute, type Section } from "./nav";
import { Audience } from "./routes/Audience";
import { Design } from "./routes/Design";
import { Editor } from "./routes/Editor";
import { Sales } from "./routes/Sales";
import { Settings } from "./routes/Settings";
import { StatsPage } from "./routes/Stats";

/** What every section gets: the page, a safe way to save, and the preview's version counter. */
export type SectionProps = {
  page: PageView;
  mutate: Mutate;
  apply: (next: PageView) => void;
  version: number;
  route: EditorRoute;
  /** The store switch and this person's role: what of the store they see. */
  access: Access;
};

/** The signed-in editor: holds the page, saves changes, and renders the section the route names. */
export function Workspace({
  me,
  page: fullPage,
  storeEnabled,
  route,
  setPage,
  setDigest,
  onPasskeyAdded,
  onMeChange,
  onLogout,
}: {
  me: Me;
  page: PageView;
  storeEnabled: boolean;
  route: EditorRoute;
  setPage: (p: PageView) => void;
  setDigest: (on: boolean) => void;
  onPasskeyAdded: () => void;
  onMeChange: (patch: Partial<Me>) => void;
  onLogout: () => void;
}) {
  const toast = useToast();
  const [version, setVersion] = useState(0);
  const [previewOpen, setPreviewOpen] = useDrawerFlag("preview");
  const customDomains = useConfig()?.customDomains === true;
  const access = useMemo<Access>(() => ({ storeEnabled, role: me.role, customDomains }), [storeEnabled, me.role, customDomains]);
  // While the store is off there's no trace of it: the server leaves products out, and so does the editor.
  const page = useMemo(() => (storeEnabled ? fullPage : { ...fullPage, blocks: fullPage.blocks.filter((b) => b.type !== "product") }), [fullPage, storeEnabled]);

  const apply = useCallback(
    (next: PageView) => {
      setPage(next);
      setVersion((v) => v + 1);
    },
    [setPage],
  );

  // Every response carries the whole page; only the newest request's response is applied,
  // so a slow earlier save can't overwrite a later one.
  const latest = useRef(0);
  const mutate: Mutate = useCallback(
    async (fn, success) => {
      const seq = ++latest.current;
      try {
        const next = await fn();
        if (seq === latest.current) apply(next);
        if (success) toast(success);
        return true;
      } catch (err) {
        toast(err instanceof ApiError ? err.message : "Couldn't save that. Check your connection.", "error");
        return false;
      }
    },
    [apply, toast],
  );

  // Reorders show instantly; the server response then confirms (or the error toast explains).
  const reorderBlocks = (ids: string[]) => {
    setPage({ ...page, blocks: ids.map((id) => page.blocks.find((b) => b.id === id)!) });
    void mutate(() => api.reorderBlocks(ids));
  };
  const reorderSocials = (ids: string[]) => {
    setPage({ ...page, socials: ids.map((id) => page.socials.find((s) => s.id === id)!) });
    void mutate(() => api.reorderSocials(ids));
  };

  // Each section keeps its scroll position while you move between sections.
  const scrolls = useRef(new Map<Section, number>());
  const shown = useRef(route.section);
  useEffect(() => {
    // While a sheet pins the page, scrollY reads 0; that's not where the section is.
    const save = () => {
      if (!isScrollLocked()) scrolls.current.set(shown.current, window.scrollY);
    };
    window.addEventListener("scroll", save, { passive: true });
    return () => window.removeEventListener("scroll", save);
  }, []);
  useLayoutEffect(() => {
    if (shown.current === route.section) return;
    shown.current = route.section;
    scrollPageTo(scrolls.current.get(route.section) ?? 0);
  }, [route.section]);

  const props: SectionProps = { page, mutate, apply, version, route, access };
  const section =
    route.section === "design" ? (
      <Design {...props} />
    ) : route.section === "audience" ? (
      me.role === "editor" ? (
        <div className="mx-auto max-w-3xl rounded-3xl bg-white p-6 text-sm text-neutral-600 ring-1 ring-black/5">
          Subscribers, messages, newsletter connections and the media kit are for this page's owner and admins. You can change the page's content and look.
        </div>
      ) : (
        <Audience {...props} />
      )
    ) : route.section === "stats" ? (
      <StatsPage page={page} digest={me.user.digest} setDigest={setDigest} />
    ) : route.section === "sales" ? (
      <Sales {...props} />
    ) : route.section === "settings" ? (
      <Settings {...props} me={me} onLogout={onLogout} onMeChange={onMeChange} />
    ) : (
      <Editor {...props} reorderBlocks={reorderBlocks} reorderSocials={reorderSocials} />
    );

  return (
    <StoreProvider enabled={canManageStore(access)} pageId={page.id}>
      <Shell me={me} page={page} route={route} access={access} onLogout={onLogout} onPreview={() => setPreviewOpen(true)}>
        {/* Settings → Account has its own Add a passkey button. */}
        {route.row !== "account" && <PasskeyOffer me={me} onAdded={onPasskeyAdded} />}
        {section}
        {previewOpen && <FullScreenPreview handle={page.handle} version={version} onClose={() => setPreviewOpen(false)} />}
      </Shell>
    </StoreProvider>
  );
}
