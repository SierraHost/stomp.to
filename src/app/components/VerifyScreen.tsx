import { useEffect, useState } from "react";
import { shownVerification, type VerifyKind, VERIFY_NAMES, verifiedLabel } from "../../shared/verify";
import { api, ApiError, type Mutate, type PageView, type VerifyState } from "../api";
import { Button, Card, CopyButton, cx, inputClass } from "./ui";

const metaTag = (code: string) => `<meta name="stomp-verify" content="${code}">`;
const profileLink = (url: string) => url.replace(/\/about$/, "");

/**
 * The verified badge in three steps: pick a profile or website, put the code there, check. The badge then
 * shows a check beside the page's name that says what was verified.
 */
export function VerifyScreen({ page, mutate }: { page: PageView; mutate: Mutate }) {
  const [state, setState] = useState<VerifyState | null>(null);
  const [choice, setChoice] = useState<string>("");
  const [site, setSite] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [again, setAgain] = useState(false);

  useEffect(() => {
    let live = true;
    api
      .verifyState()
      .then((s) => {
        if (!live) return;
        setState(s);
        setChoice(s.pending ? (s.pending.kind === "website" ? "website" : s.pending.url) : (s.options[0]?.url ?? "website"));
        if (s.pending?.kind === "website") setSite(new URL(s.pending.url).hostname);
      })
      .catch(() => live && setProblem("Couldn't load this. Try again in a moment."));
    return () => {
      live = false;
    };
  }, [page.socials.length]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await fn();
    } catch (e) {
      setProblem(e instanceof ApiError ? e.message : "That didn't work. Try again in a moment.");
    }
    setBusy(false);
  };

  const start = () =>
    run(async () => {
      const option = state?.options.find((o) => o.url === choice);
      const kind: VerifyKind = option ? option.kind : "website";
      setState(await api.startVerify(kind, option ? option.url : site));
    });

  const check = () =>
    run(async () => {
      const result = await api.checkVerify();
      if (result.verified) {
        await mutate(async () => result.page, "Verified: the badge is on your page");
        setState((s) => (s ? { ...s, verified: result.verified, pending: null } : s));
        setAgain(false);
      } else setProblem(result.reason ?? "We didn't find the code yet.");
    });

  if (!state) {
    return (
      <Card title="Verified badge">
        <p className="text-sm text-neutral-500">{problem ?? "Loading…"}</p>
      </Card>
    );
  }

  const verified = state.verified;
  const pending = state.pending;
  const typedHost = site.trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0];
  // The choice on screen is the one already waiting for its code: no need to ask for it again.
  const samePending = !!pending && (pending.kind === "website" ? choice === "website" && new URL(pending.url).hostname === typedHost : choice === pending.url);

  if (verified && !again && !pending) {
    const shown = shownVerification(verified, page.socials) !== null;
    return (
      <Card title="Verified badge" description="A check beside your name. Tapping it says what stomp.to checked.">
        <div className="grid gap-3">
          <p className="text-[15px]">
            <b>Verified: {verifiedLabel(verified)}</b>
            <span className="block text-sm text-neutral-500">Checked {new Date(verified.at).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" })}.</span>
          </p>
          {!shown && <p className="text-sm text-amber-700">The badge is hidden while that profile isn't one of your social icons. Add it back to show it.</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" onClick={() => setAgain(true)}>
              Verify something else
            </Button>
            <Button type="button" variant="danger" onClick={() => void mutate(() => api.removeVerify(), "Badge removed").then(() => setState({ ...state, verified: null }))}>
              Remove badge
            </Button>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <Card
      title="Verified badge"
      description="Prove this page is really yours: put a code in the bio of a profile you run, or a tag on your website. Your page gets a check beside your name that says what we checked."
    >
      <div className="grid gap-5">
        <section className="grid gap-2">
          <h3 className="text-sm font-bold">1. What do you run?</h3>
          <div className="grid gap-1.5" role="radiogroup" aria-label="What to verify">
            {state.options.map((o) => (
              <label key={o.url} className={cx("flex min-h-12 cursor-pointer items-center gap-3 rounded-xl px-3 ring-1", choice === o.url ? "bg-neutral-900 text-white ring-neutral-900" : "bg-neutral-50 ring-black/5")}>
                <input type="radio" name="verify" className="sr-only" checked={choice === o.url} onChange={() => setChoice(o.url)} />
                <span className="font-semibold">{VERIFY_NAMES[o.kind]}</span>
                <span className={cx("min-w-0 truncate text-sm", choice === o.url ? "text-white/70" : "text-neutral-500")}>{verifiedLabel(o)}</span>
              </label>
            ))}
            <label className={cx("flex min-h-12 cursor-pointer items-center gap-3 rounded-xl px-3 ring-1", choice === "website" ? "bg-neutral-900 text-white ring-neutral-900" : "bg-neutral-50 ring-black/5")}>
              <input type="radio" name="verify" className="sr-only" checked={choice === "website"} onChange={() => setChoice("website")} />
              <span className="font-semibold">My website</span>
            </label>
            {choice === "website" && (
              <input className={inputClass} placeholder="yourwebsite.com" inputMode="url" autoCapitalize="none" spellCheck={false} value={site} onChange={(e) => setSite(e.target.value)} aria-label="Your website" />
            )}
          </div>
          {state.options.length === 0 && (
            <p className="text-sm text-neutral-500">To use a profile, add your TikTok, YouTube, X or Threads as a social icon first. Instagram doesn't let us read bios, so it can't be checked.</p>
          )}
          {!samePending && (
            <Button type="button" className="justify-self-start" disabled={busy || (choice === "website" && !site.trim())} onClick={() => void start()}>
              {pending ? "Use this instead" : "Get my code"}
            </Button>
          )}
        </section>

        {pending && (
          <section className="grid gap-2">
            <h3 className="text-sm font-bold">2. {pending.kind === "website" ? "Add this tag to your website" : `Put this code in your ${VERIFY_NAMES[pending.kind]} bio`}</h3>
            {pending.kind === "website" ? (
              <>
                <div className="flex items-center gap-2 rounded-xl bg-neutral-50 p-3 ring-1 ring-black/5">
                  <code className="min-w-0 flex-1 break-all text-sm">{metaTag(pending.code)}</code>
                  <CopyButton text={metaTag(pending.code)} />
                </div>
                <p className="text-sm text-neutral-500">
                  Paste it inside the &lt;head&gt; of {new URL(pending.url).hostname}'s home page, then publish. Squarespace: Settings → Advanced → Code Injection. WordPress: your SEO plugin's verification box, or your theme's header. Wix: Settings → Custom Code.
                </p>
              </>
            ) : (
              <>
                <div className="flex items-center gap-2 rounded-xl bg-neutral-50 p-3 ring-1 ring-black/5">
                  <code className="min-w-0 flex-1 text-lg font-bold tracking-wide">{pending.code}</code>
                  <CopyButton text={pending.code} />
                </div>
                <p className="text-sm text-neutral-500">
                  Add it anywhere in the bio of{" "}
                  <a className="font-semibold underline" href={profileLink(pending.url)} target="_blank" rel="noreferrer">
                    {verifiedLabel(pending)}
                  </a>{" "}
                  and save. You can take it out again once you're verified.
                </p>
              </>
            )}
          </section>
        )}

        {pending && (
          <section className="grid gap-2">
            <h3 className="text-sm font-bold">3. Check</h3>
            <Button type="button" className="justify-self-start" disabled={busy} onClick={() => void check()}>
              {busy ? "Checking…" : "Check now"}
            </Button>
          </section>
        )}

        {problem && (
          <p role="alert" className="text-sm font-semibold text-red-700">
            {problem}
          </p>
        )}
      </div>
    </Card>
  );
}
