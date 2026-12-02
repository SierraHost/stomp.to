/** @jsxImportSource hono/jsx */
import type { PageView } from "../services/pages";

type Tracking = PageView["settings"]["tracking"];

/** The third-party tools a page uses, by name, for the cookie banner. */
export const trackingNames = (tracking: Tracking) => [tracking.metaPixel && "Meta Pixel", tracking.ga4 && "Google Analytics"].filter((x): x is string => !!x);

/**
 * Meta Pixel and Google Analytics, when the owner added them: nothing loads until the visitor accepts the banner
 * (the choice is remembered per page on this device, so the profile, product and thank-you pages share it), and
 * "Cookie choices" asks again. `afterLoad` runs once they're loaded (the profile's click events, a purchase).
 * `autoConfig: false` turns off Meta's automatic events (button clicks and page details, with where links go)
 * before the pixel starts: the store's pages use it, since a thank-you page's download buttons link to the
 * buyer's files. Profiles keep Meta's default. Empty when the page has neither.
 */
export function thirdPartyScript(pageId: string, tracking: Tracking, afterLoad = "", opts: { autoConfig?: boolean } = {}): string {
  if (!tracking.metaPixel && !tracking.ga4) return "";
  return `
  var ids = ${JSON.stringify({ pixel: tracking.metaPixel, ga: tracking.ga4 })};
  var key = "stomp-consent:" + ${JSON.stringify(pageId)};
  var bar = document.getElementById("consent");
  var loaded = false;
  function load() {
    if (loaded) return;
    loaded = true;
    if (ids.ga) {
      var g = document.createElement("script");
      g.async = true;
      g.src = "https://www.googletagmanager.com/gtag/js?id=" + encodeURIComponent(ids.ga);
      document.head.appendChild(g);
      window.dataLayer = window.dataLayer || [];
      window.gtag = function () { window.dataLayer.push(arguments); };
      window.gtag("js", new Date());
      window.gtag("config", ids.ga);
    }
    if (ids.pixel) {
      var f = window.fbq = function () { f.callMethod ? f.callMethod.apply(f, arguments) : f.queue.push(arguments); };
      if (!window._fbq) window._fbq = f;
      f.push = f; f.loaded = true; f.version = "2.0"; f.queue = [];
      var p = document.createElement("script");
      p.async = true;
      p.src = "https://connect.facebook.net/en_US/fbevents.js";
      document.head.appendChild(p);
      ${opts.autoConfig === false ? 'window.fbq("set", "autoConfig", false, ids.pixel);\n      ' : ""}window.fbq("init", ids.pixel);
      window.fbq("track", "PageView");
    }${afterLoad}
  }
  function choose(value) {
    try { localStorage.setItem(key, value); } catch (e) {}
    if (bar) bar.hidden = true;
    if (value === "yes") load();
    else if (loaded) location.reload();
  }
  var saved = null;
  try { saved = localStorage.getItem(key); } catch (e) {}
  if (saved === "yes") load();
  else if (saved !== "no" && bar) bar.hidden = false;
  document.querySelectorAll("[data-consent]").forEach(function (b) {
    b.addEventListener("click", function () {
      var v = b.getAttribute("data-consent");
      if (v === "ask") { try { localStorage.removeItem(key); } catch (e) {} if (bar) { bar.hidden = false; bar.querySelector("button").focus(); } }
      else choose(v);
    });
  });
`;
}

/** The cookie banner. Hidden until the page script shows it: without script nothing loads, so there's nothing to ask. */
export function ConsentBar({ name, tracking }: { name: string; tracking: Tracking }) {
  const names = trackingNames(tracking);
  if (!names.length) return null;
  return (
    <div id="consent" class="consent-bar" role="region" aria-label="Cookie choice" hidden>
      <p>
        {name} uses {names.join(" and ")} to see how this page is doing. {names.length > 1 ? "They set" : "It sets"} cookies on your device. Is that OK?
      </p>
      <div>
        <button type="button" data-consent="no">
          No thanks
        </button>
        <button type="button" data-consent="yes">
          Accept
        </button>
      </div>
    </div>
  );
}
