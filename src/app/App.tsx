import { useCallback, useEffect, useState } from "react";
import { ApiError, api, type Config, type Me, type PageView } from "./api";
import { ConfigContext } from "./config";
import { PasskeyGate } from "./components/PasskeyScreens";
import { checkDeviceCanMakePasskeys } from "./passkeys";
import { ToastProvider } from "./components/ui";
import { navigate, query, useLocation } from "./router";
import { safeNext } from "../shared/next";
import { parseEditorPath } from "./nav";
import { Login } from "./routes/Login";
import { Onboarding } from "./routes/Onboarding";
import { AllPages } from "./routes/AllPages";
import { Workspace } from "./Workspace";

export function App() {
  const { path, search } = useLocation();
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  // Switches read once before anything renders, so store screens and sign-in buttons never flash in or out.
  const [config, setConfig] = useState<Config | undefined>(undefined);
  // And whether this device can make a passkey, so the editor's "sign in faster" offer doesn't pop in after it draws.
  const [deviceChecked, setDeviceChecked] = useState(false);

  const load = useCallback(async () => {
    try {
      let next = await api.me();
      // A link to one page (/stats?page=<handle>, from a weekly email) opens that page, if this person manages it.
      const wanted = query(location.search, "page");
      const pick = wanted ? next.pages.find((p) => p.handle === wanted) : null;
      if (pick && pick.id !== next.page?.id) {
        await api.switchPage(pick.id);
        next = await api.me();
      }
      if (wanted) {
        const params = new URLSearchParams(location.search);
        params.delete("page");
        const rest = params.toString();
        navigate(location.pathname + (rest ? `?${rest}` : ""), true);
      }
      setMe(next);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setMe(null);
      else throw e;
    }
  }, []);

  useEffect(() => {
    void load();
    // Whatever the answer (or an error), the editor opens: this only decides whether the passkey offer shows.
    void checkDeviceCanMakePasskeys()
      .catch(() => {})
      .finally(() => setDeviceChecked(true));
    const text = (v: unknown) => (typeof v === "string" && v ? v : null);
    api.config().then(
      (c) =>
        setConfig({
          storeEnabled: c.storeEnabled === true,
          google: c.google === true,
          passkeys: c.passkeys === true,
          host: text(c.host) ?? location.host,
          help: text(c.help),
          contact: text(c.contact),
          signInNote: text(c.signInNote),
          customDomains: c.customDomains === true,
        }),
      () => setConfig({ storeEnabled: false, google: false, passkeys: false, host: location.host, help: null, contact: null, signInNote: null, customDomains: false }),
    );
  }, [load]);

  // /login?passkey=1 is where a signed-in person confirms it's them with a passkey, so it doesn't send them on.
  const confirming = path === "/login" && query(search, "passkey") === "1";
  useEffect(() => {
    if (me === null && path !== "/login") navigate(`/login?next=${encodeURIComponent(path + search)}`, true);
    if (me && path === "/login" && !confirming) navigate(safeNext(query(search, "next")), true);
  }, [me, path, search, confirming]);

  const setPage = useCallback((page: PageView) => setMe((m) => (m ? { ...m, page } : m)), []);
  const setDigest = useCallback((digest: boolean) => setMe((m) => (m ? { ...m, user: { ...m.user, digest } } : m)), []);
  const passkeyAdded = useCallback(() => setMe((m) => (m ? { ...m, passkeys: { ...m.passkeys, count: m.passkeys.count + 1 } } : m)), []);
  const patchMe = useCallback((patch: Partial<Me>) => setMe((m) => (m ? { ...m, ...patch } : m)), []);

  if (me === undefined || config === undefined || !deviceChecked) return <div className="grid min-h-svh place-items-center text-neutral-400">Loading…</div>;

  return (
    <ConfigContext.Provider value={config}>
      <ToastProvider>
        {path === "/login" || !me ? (
          <Login config={config} signedIn={!!me} />
        ) : me.locked ? (
          <PasskeyGate me={{ ...me, locked: me.locked }} onLogout={() => setMe(null)} />
        ) : !me.page ? (
          <Onboarding initialHandle={query(search, "handle") ?? ""} onCreated={load} />
        ) : path === "/edit/new" ? (
          <Onboarding initialHandle="" another account={me.account} onCreated={load} />
        ) : path === "/edit/pages" ? (
          <AllPages />
        ) : (
          <Workspace
            me={me}
            page={me.page}
            storeEnabled={config.storeEnabled}
            route={parseEditorPath(path, { storeEnabled: config.storeEnabled, role: me.role, customDomains: config.customDomains })}
            setPage={setPage}
            setDigest={setDigest}
            onPasskeyAdded={passkeyAdded}
            onMeChange={patchMe}
            onLogout={() => setMe(null)}
          />
        )}
      </ToastProvider>
    </ConfigContext.Provider>
  );
}
