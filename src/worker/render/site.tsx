/** @jsxImportSource hono/jsx */
import type { Child } from "hono/jsx";
import { raw } from "hono/html";
import { useChrome, useSite } from "./chrome";
import { type Faq, SeoHead, type SeoProps } from "./seo";
import { SITE_CSS } from "./styles";

/**
 * The site's own pages (notices, forms, purchases, the home page): one layout system (render/styles.ts) of full-width
 * bands on a 12-column grid, between a header and a footer. A site gives its own header, footer and CSS through its
 * chrome (options.ts); without one, pages get the plain ones below.
 */

export function Logo() {
  return (
    <a class="logo" href="/" aria-label="stomp.to home">
      <svg viewBox="0 0 64 64" width="30" height="30" aria-hidden="true">
        <rect width="64" height="64" rx="16" fill="#111" />
        <path d="M20 42c4 4 20 4 24-2 3-5-2-8-12-9-9-1-12-4-9-8 4-5 17-4 21 1" fill="none" stroke="#c6ff3d" stroke-width="7" stroke-linecap="round" />
      </svg>
      <span>stomp.to</span>
    </a>
  );
}

/** The core's header: the logo, and the way in. */
function PlainHeader() {
  return (
    <header class="site-header">
      <nav class="container nav-row" aria-label="Main">
        <Logo />
        <div class="navlinks">
          <a class="signin" href="/login">
            Sign in
          </a>
        </div>
      </nav>
    </header>
  );
}

/** The core's footer: the logo, where AI agents start, the site's legal pages (when it has them) and the report form. */
function PlainFooter() {
  const { links = {}, host } = useSite();
  return (
    <footer class="site-footer">
      <div class="container">
        <Logo />
        <p class="foot-note">
          For AI assistants: <a href="/llms.txt">llms.txt</a> · <a href="/.well-known/mcp/server-card.json">MCP server card</a>
        </p>
        <div class="base">
          <p class="maker">
            <span>
              © {new Date().getUTCFullYear()} {host || "stomp.to"}
            </span>
          </p>
          <nav class="foot-legal" aria-label="Legal">
            {links.guidelines && <a href={links.guidelines}>Community Guidelines</a>}
            {links.terms && <a href={links.terms}>Terms</a>}
            {links.privacy && <a href={links.privacy}>Privacy</a>}
            <a href="/report">Report a page</a>
          </nav>
        </div>
      </div>
    </footer>
  );
}

/** A breadcrumb trail; the last item is the current page. */
export function Crumbs({ items }: { items: { name: string; href?: string }[] }) {
  return (
    <nav class="crumbs" aria-label="Breadcrumb">
      {items.map((i, n) => (
        <>
          {n > 0 && <span aria-hidden="true">›</span>}
          {i.href ? <a href={i.href}>{i.name}</a> : <span aria-current="page">{i.name}</span>}
        </>
      ))}
    </nav>
  );
}

export type LinkCard = { href: string; tag?: string; title: string; text: string; more?: string };

/** Clickable cards, three to a row on wide screens: hub pages use them to list what they link to. */
export function LinkCards({ cards }: { cards: LinkCard[] }) {
  return (
    <div class="grid top cards">
      {cards.map((c) => (
        <div class="c-4">
          <a class="card" href={c.href}>
            {c.tag && <span class="eyebrow">{c.tag}</span>}
            <h3 class="h3">{c.title}</h3>
            <p>{c.text}</p>
            <span class="more">{c.more ?? "Learn more →"}</span>
          </a>
        </div>
      ))}
    </div>
  );
}

/** The "stomp.to/yourname → Claim it" form (with the site's own host), which starts sign-up with the handle filled in. */
export function ClaimForm() {
  const host = useSite().host ?? "";
  return (
    <form class="claim" action="/login" method="get">
      <span>{host}/</span>
      <input name="handle" placeholder="yourname" aria-label="Choose your handle" {...{ autocapitalize: "none" }} autocomplete="off" spellcheck={false} maxlength={30} required />
      <button type="submit">Claim it</button>
    </form>
  );
}

/** A full-width band with the page container inside. `hero` marks a page's first band, which fits the first screen. */
export function Band({
  tone = "paper",
  tight = false,
  hero = false,
  id,
  children,
  label,
}: {
  tone?: "paper" | "white" | "dark";
  tight?: boolean;
  hero?: boolean;
  id?: string;
  children: Child;
  label?: string;
}) {
  return (
    <section class={`band band-${tone}${tight ? " tight" : ""}${hero ? " hero" : ""}`} id={id} aria-label={label}>
      <div class="container">{children}</div>
    </section>
  );
}

/**
 * Questions and answers: heading on the left, answers on the right (in two columns on wide screens). Pages that show one
 * also publish FAQPage data.
 */
export function FaqBand({ faqs, heading = "Questions", tone = "white" }: { faqs: Faq[]; heading?: string; tone?: "paper" | "white" }) {
  return (
    <Band tone={tone}>
      <div class="grid top">
        <div class="c-4 lg-3">
          <span class="eyebrow">FAQ</span>
          <h2 class="h2">{heading}</h2>
        </div>
        <div class="c-8 lg-9 faq">
          {faqs.map((f) => (
            <div class="qa">
              <h3>{f.q}</h3>
              <p>{f.a}</p>
            </div>
          ))}
        </div>
      </div>
    </Band>
  );
}

export const COPY_SCRIPT = `
document.querySelectorAll("[data-copy]").forEach(function (button) {
  button.addEventListener("click", function (event) {
    event.preventDefault();
    var text = button.getAttribute("data-copy");
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(text).then(function () {
      var label = button.textContent;
      button.textContent = "Copied";
      setTimeout(function () { button.textContent = label; }, 1500);
    });
  });
});
`;

/** Every site page: SEO head, sticky header, full-width bands, footer. Buttons with data-copy copy their text. */
export function SiteShell({ children, css = "", ...seo }: SeoProps & { children: Child; css?: string }) {
  const chrome = useChrome();
  const Header = chrome.header ?? PlainHeader;
  const Footer = chrome.footer ?? PlainFooter;
  return (
    <html lang="en">
      <head>
        <SeoHead {...seo} siteIcons />
        <style>{raw(SITE_CSS + (chrome.css ?? "") + css)}</style>
      </head>
      <body>
        <Header />
        <main>{children}</main>
        <Footer />
        <script>{raw(COPY_SCRIPT)}</script>
      </body>
    </html>
  );
}

export type TocItem = { id: string; label: string };

/**
 * A document-style page (Terms, Privacy, Guidelines, forms): a hero band with the title (and the lead beside it on wide
 * screens), then the content on the same grid, with a table of contents (c-3 + c-9) or a side panel (c-7 + c-5) when
 * given. `wide` lets plain content use the full width on wide screens.
 */
export function SitePage({
  children,
  eyebrow,
  heading,
  lead,
  toc,
  aside,
  after,
  css,
  wide = false,
  ...seo
}: SeoProps & { children: Child; eyebrow?: string; heading: string; lead?: Child; toc?: TocItem[]; aside?: Child; after?: Child; css?: string; wide?: boolean }) {
  return (
    <SiteShell {...seo} css={css}>
      <Band tight hero>
        <div class="grid">
          <div class="c-8 split-head">
            <div>
              {eyebrow && <span class="eyebrow">{eyebrow}</span>}
              <h1 class="display doc-title">{heading}</h1>
            </div>
            {lead && (
              <div>
                <p class="lede">{lead}</p>
              </div>
            )}
          </div>
        </div>
      </Band>
      <Band tone="white">
        {toc ? (
          <div class="grid top">
            <nav class="c-3 toc" aria-label="On this page">
              <b>On this page</b>
              {toc.map((t) => (
                <a href={`#${t.id}`}>{t.label}</a>
              ))}
            </nav>
            <article class="c-9 prose">{children}</article>
          </div>
        ) : aside ? (
          <div class="grid top">
            <div class="c-7">{children}</div>
            <aside class="c-5 prose">{aside}</aside>
          </div>
        ) : (
          <div class="grid top">
            <div class={wide ? "c-8 lg-12 prose wide" : "c-8 prose"}>{children}</div>
          </div>
        )}
      </Band>
      {after}
    </SiteShell>
  );
}

/** A one-message page for form results ("Check your email", "Sent"), with the way home and the site's about page. */
export function NoticePage({ origin, title, body, status }: { origin: string; title: string; body: string; status?: string }) {
  const about = useChrome().about;
  return (
    <SitePage origin={origin} path="/" title={`${title} | stomp.to`} description={body} noindex eyebrow={status} heading={title} lead={body}>
      <div class="actions" style="margin-top:0">
        <a class="btn" href="/">
          stomp.to home
        </a>
        {about && (
          <a class="btn light" href={about.href}>
            {about.label}
          </a>
        )}
      </div>
    </SitePage>
  );
}
