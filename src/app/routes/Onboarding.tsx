import { useEffect, useState } from "react";
import { useHost } from "../config";
import { MAX_OWNED_PAGES, normalizeHandle } from "../../shared/handles";
import { type AccountSummary, api, ApiError, type PageView } from "../api";
import { Button, cx, inputClass, Logo, UiIcon } from "../components/ui";
import { navigate } from "../router";

/**
 * Claiming a handle: the first page after sign-in, or (another) a further page from the editor's page switcher. The
 * server makes the new page the one the editor works on. Agency staff choose who owns it: themselves, or an account
 * they're staff for (a client page of that account).
 */
export function Onboarding({
  initialHandle,
  onCreated,
  another = false,
  account,
}: {
  initialHandle: string;
  onCreated: (page: PageView) => void | Promise<void>;
  another?: boolean;
  account?: AccountSummary;
}) {
  const host = useHost();
  const [handle, setHandle] = useState(normalizeHandle(initialHandle));
  const [owner, setOwner] = useState("");
  const staffFor = account?.staffFor ?? [];
  const ownedLimit = account?.pagesOwnedLimit ?? MAX_OWNED_PAGES;
  const [check, setCheck] = useState<{ handle: string; available: boolean; reason?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!handle) return setCheck(null);
    const t = setTimeout(() => {
      api.handleAvailable(handle).then((r) => setCheck({ handle, ...r }), () => setCheck(null));
    }, 250);
    return () => clearTimeout(t);
  }, [handle]);

  const current = check?.handle === handle ? check : null;

  async function claim(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const page = await api.createPage(handle, owner || undefined);
      await onCreated(page);
      navigate("/edit?welcome=1", true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-svh grid-cols-1 place-items-center px-4 py-10">
      <form onSubmit={claim} className="w-full max-w-md text-center">
        {another && (
          <a
            href="/edit"
            onClick={(e) => {
              e.preventDefault();
              navigate("/edit", true);
            }}
            className="mx-auto mb-8 flex h-11 w-fit items-center gap-1 rounded-full px-3 text-sm font-semibold text-neutral-600 hover:bg-white"
          >
            <UiIcon name="chevronLeft" className="size-4" /> Back to the editor
          </a>
        )}
        {!another && <Logo className="mb-10 text-xl" />}
        <h1 className="text-3xl font-extrabold tracking-tight sm:text-4xl">{another ? "Make another page" : "Claim your link"}</h1>
        <p className="mt-2 text-neutral-500">
          {another
            ? `It gets its own address, look, stats and people. You can hand it to someone else later. Your account can own up to ${ownedLimit.toLocaleString("en-US")} ${ownedLimit === 1 ? "page" : "pages"}.`
            : "This is the address you'll put in your bio. You can't change it later, so pick a good one."}
        </p>
        {another && staffFor.length > 0 && (
          <label className="mt-6 flex flex-col gap-1 text-left text-sm font-semibold text-neutral-600">
            Who owns it
            <select className={cx(inputClass, "bg-white")} value={owner} onChange={(e) => setOwner(e.target.value)}>
              <option value="">You</option>
              {staffFor.map((a) => (
                <option key={a.accountId} value={a.accountId}>
                  {a.email} (you're on their staff)
                </option>
              ))}
            </select>
          </label>
        )}
        <div
          className={cx(
            "mt-8 flex items-center rounded-2xl bg-white p-2 pl-5 text-lg shadow-[0_8px_40px_rgb(0_0_0/.06)] ring-2 transition",
            current?.available ? "ring-lime" : current && !current.available ? "ring-red-300" : "ring-black/5",
          )}
        >
          <span className="font-semibold text-neutral-400">{host}/</span>
          <input
            aria-label="Handle"
            autoFocus
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            maxLength={30}
            className="min-w-0 flex-1 bg-transparent py-2 font-semibold outline-none"
            placeholder="yourname"
            value={handle}
            onChange={(e) => setHandle(normalizeHandle(e.target.value))}
          />
          <Button type="submit" size="lg" disabled={!current?.available || busy}>
            {busy ? "Claiming…" : "Claim"}
          </Button>
        </div>
        <p className={cx("mt-3 h-5 text-sm font-medium", current?.available ? "text-green-700" : "text-red-600")}>
          {error ?? (current ? (current.available ? `${host}/${handle} is yours to take.` : current.reason) : "")}
        </p>
      </form>
    </div>
  );
}
