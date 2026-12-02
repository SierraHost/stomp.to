/** @jsxImportSource hono/jsx */
import { type Child, createContext, useContext } from "hono/jsx";
import type { TurnstileAction } from "../services/turnstile";

/**
 * The Turnstile check on our server-rendered visitor forms (services/turnstile.ts). Pages stay as fast as before: a
 * form gets one hidden field for the token, and a page with such fields gets one small script at the end of its body,
 * which loads Cloudflare's script only when someone starts using a form (focus, tap or send). Pages without forms
 * don't change at all.
 *
 * The widget is Managed with appearance "interaction-only", so people see nothing unless Cloudflare is unsure; then a
 * small card with a checkbox shows in the middle of the screen. The widget itself lives at the end of <body>, never
 * inside the form, so no form's layout (or a <details> that clips) can squeeze or trap it; its token goes into the
 * form's hidden field. Sending waits for the check (a second or so) and goes on by itself; a second tap while the form
 * is on its way does nothing, so a token is never sent twice. If Cloudflare's script can't load or the check errors,
 * the form is sent anyway and the server decides; the next try loads and checks again, without a reload.
 *
 * Visitors without JavaScript can't get a token: once the keys are set, their visitor forms are refused (with the
 * "couldn't check that you're a person" note). The honeypot and rate limits are the same for everyone.
 */

/** Per page render: whether any form got a field. Null (the default) while Turnstile is off. */
type HumanCheckState = { used: boolean } | null;
const HumanCheckContext = createContext<HumanCheckState>(null);

/**
 * Renders a page with its forms' <HumanCheck> fields, and the script before </body> when it has any. With no site key
 * (Turnstile off, see turnstileSiteKey) the page renders exactly as it would without this.
 */
export function renderWithHumanCheck(siteKey: string | null, node: unknown): string {
  if (!siteKey) return String(node);
  const state = { used: false };
  const html = String(<HumanCheckContext.Provider value={state}>{node as Child}</HumanCheckContext.Provider>);
  if (!state.used) return html;
  const script = `<script>${loader(siteKey)}</script>`;
  const end = html.lastIndexOf("</body>");
  return end < 0 ? html + script : html.slice(0, end) + script + html.slice(end);
}

/** The form's token field (services/turnstile.ts TURNSTILE_FIELD), filled by the script; nothing while Turnstile is off. */
export function HumanCheck({ action }: { action: TurnstileAction }) {
  const state = useContext(HumanCheckContext);
  if (!state) return null;
  state.used = true;
  return <input type="hidden" class="cf-ts" name="cf-turnstile-response" data-action={action} autocomplete="off" />;
}

/** The widget while it works: out of the layout, and Turnstile shows nothing unless it needs a click. */
const QUIET = "position:absolute;left:0;top:0";
/** After a token (or an error): nothing to see, so Turnstile's "Success!" never sits over the page. */
const HIDDEN = "position:fixed;left:0;top:0;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)";
/** When Cloudflare asks for a click: a small card in the middle of the screen. */
const CARD =
  "position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:max-content;z-index:2147483647;padding:8px;border-radius:14px;background:#fff;box-shadow:0 12px 48px rgb(0 0 0/.3)";
/** How long a sent form waits for an unseen check before going anyway (the server then decides). */
const WAIT_MS = 12_000;

/** The page's script, kept short: it goes out on every page with a visitor form. */
function loader(siteKey: string): string {
  const js = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
  return `
(function () {
  var key = ${js(siteKey)}, quiet = ${js(QUIET)}, hidden = ${js(HIDDEN)}, card = ${js(CARD)}, api;
  function load() {
    return api || (api = new Promise(function (ok, no) {
      window.stompTurnstileReady = function () { ok(window.turnstile); };
      var s = document.createElement("script");
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=stompTurnstileReady";
      s.async = true;
      s.onerror = function () { api = null; s.remove(); no(); };
      document.head.appendChild(s);
    }));
  }
  function field(f) { return f.querySelector && f.querySelector("input.cf-ts"); }
  function token(f, v) { f.tsToken = v; field(f).value = v; }
  function send(f) { clearTimeout(f.tsTimer); f.tsWait = false; f.tsGo = true; f.requestSubmit ? f.requestSubmit() : f.submit(); }
  function start(f) {
    if (!field(f) || f.tsOn) return;
    f.tsOn = true;
    var b = f.tsBox || (f.tsBox = document.body.appendChild(document.createElement("div")));
    b.style.cssText = quiet;
    load().then(function (t) {
      f.tsId = t.render(b, { sitekey: key, action: field(f).dataset.action, appearance: "interaction-only", theme: "light", "response-field": false,
        callback: function (v) { b.style.cssText = hidden; f.tsErr = false; token(f, v); if (f.tsWait) send(f); },
        "expired-callback": function () { token(f, ""); },
        "before-interactive-callback": function () { clearTimeout(f.tsTimer); b.style.cssText = card; },
        "after-interactive-callback": function () { b.style.cssText = hidden; },
        "error-callback": function () { b.style.cssText = hidden; f.tsErr = true; if (f.tsWait) send(f); } });
    }, function () { f.tsOn = false; if (f.tsWait) send(f); });
  }
  function early(e) { var f = e.target.closest && e.target.closest("form"); if (f) start(f); }
  document.addEventListener("focusin", early);
  document.addEventListener("pointerdown", early);
  document.addEventListener("submit", function (e) {
    var f = e.target;
    if (!field(f)) return;
    if (f.tsSent) return e.preventDefault();
    if (f.tsGo || f.tsToken) { field(f).value = f.tsToken || ""; f.tsToken = ""; f.tsSent = true; return; }
    e.preventDefault();
    if (f.tsWait) return;
    f.tsWait = true;
    f.tsTimer = setTimeout(function () { send(f); }, ${WAIT_MS});
    // After an error, try again now (Turnstile's own retry waits a while); a second error sends the form as it is.
    if (f.tsErr && window.turnstile) { f.tsErr = false; f.tsBox.style.cssText = quiet; window.turnstile.reset(f.tsId); }
    start(f);
  });
  // Back to this page from the next one: the token sent is spent, so every form starts over.
  addEventListener("pageshow", function (e) {
    if (e.persisted) document.querySelectorAll("input.cf-ts").forEach(function (i) {
      var f = i.form;
      if (!f) return;
      clearTimeout(f.tsTimer);
      f.tsGo = f.tsWait = f.tsSent = f.tsErr = false;
      token(f, "");
      if (f.tsId !== undefined && window.turnstile) { f.tsBox.style.cssText = quiet; window.turnstile.reset(f.tsId); }
      else f.tsOn = false;
    });
  });
})();`;
}
