/** @jsxImportSource hono/jsx */
/**
 * The store's public pages, in the seller's own look: a product's card on their page, the product's own page at
 * /<handle>/p/<slug> with its buy sheet, and the thank-you page at /<handle>/thanks. The sheet is a plain form (no
 * script needed): the buyer picks the amount, the order bump and a discount code and agrees to the refund policy
 * here, then pays on Stripe's page (services/checkout.ts).
 */
import { raw } from "hono/html";
import { randomToken } from "../auth/crypto";
import { ANSWER_MAX, type BuyFields, isPaid, OUTSIDE_US, type OrderRow, type OrderSnapshot, type ProductView, takenDownIn } from "../services/checkout";
import { withOrigin } from "../services/media";
import type { PageView } from "../services/pages";
import { formatCents, TAKEN_DOWN } from "../services/products";
import { useSite } from "./chrome";
import { profileCss, storeCss } from "./css";
import { SeoHead } from "./seo";
import { ConsentBar, thirdPartyScript, trackingNames } from "./tracking";
import { HumanCheck } from "./turnstile";

type Target = { target?: string; rel?: string };

/** What the amount field shows as an example: the smallest amount that works (its minimum, else the smallest suggestion). */
function hint(p: { minCents: number; suggestedCents: number[] }): string {
  const cents = p.minCents > 0 ? p.minCents : Math.min(...p.suggestedCents, Infinity);
  return Number.isFinite(cents) ? (cents / 100).toFixed(2) : "";
}

/** The price as visitors read it: "$12.00" with the price before a sale struck through, "Free", or pay what you want. */
function Price({ p, big }: { p: ProductView; big?: boolean }) {
  const before = p.compareAt && (
    <>
      {" "}
      <s>{p.compareAt}</s>
    </>
  );
  if (p.pwyw) {
    return big ? (
      <>
        Pay what you want
        <small>From {formatCents(p.pwyw.minCents)}</small>
      </>
    ) : (
      <>
        <span class="pprice">Pay what you want</span>
        <span class="pfrom">From {formatCents(p.pwyw.minCents)}</span>
      </>
    );
  }
  const text = (
    <>
      {p.priceCents === null ? "Free" : p.price}
      {before}
    </>
  );
  return big ? text : <span class="pprice">{text}</span>;
}

/** What a product's button says: buy it, or why it can't be bought right now. */
function buttonLabel(p: ProductView, country: string | undefined): string {
  if (p.soldOut) return "Sold out";
  if (isPaid(p) && country !== "US") return OUTSIDE_US;
  if (p.kind === "tip") return "Leave a tip";
  return isPaid(p) ? "Buy" : "Get it";
}

/** A product on the seller's page: its first image, title and price, and a button to its own page. */
export function ProductCard({ block: b, handle, country, target }: { block: ProductView; handle: string; country?: string; target: Target }) {
  const image = b.images[0];
  return (
    <li class={b.spotlight ? "product spotlight" : "product"}>
      <a class="pcard" href={`/${handle}/p/${b.slug}`} data-b={b.id} {...target}>
        {image && <img class="pimg" src={image.url} alt={image.alt} width="72" height="72" loading="lazy" decoding="async" />}
        <span class="pinfo">
          <span class="ptitle">{b.title}</span>
          <Price p={b} />
        </span>
        <span class="pbuy">{buttonLabel(b, country)}</span>
      </a>
    </li>
  );
}

/** Safe to put inside a <script>: no "</script>" or line separators can end it early. */
const js = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/** The site's Buyer terms (links.buyerTerms, options.ts), which the buy sheet links next to the refund policy; null without them. */
const useBuyerTerms = () => useSite().links?.buyerTerms ?? null;

/** Under a free product's button, when the site has Buyer terms: getting it is buying it, at $0. */
const FreeTerms = () => {
  const terms = useBuyerTerms();
  return terms ? (
    <p class="fine">
      Getting it means you agree to stomp.to's{" "}
      <a href={terms} target="_blank" rel="noopener">
        Buyer terms
      </a>
      .
    </p>
  ) : null;
};

/** The honeypot, and the Turnstile box (render/turnstile.tsx): every buy sheet has both. */
function Honeypot() {
  return (
    <>
      <input class="hp" type="text" name="website" tabindex={-1} autocomplete="off" aria-hidden="true" />
      <HumanCheck action="buy" />
    </>
  );
}

/** Back to the seller's page, with their photo. */
function Back({ page }: { page: PageView }) {
  const name = page.displayName || page.handle;
  return (
    <a class="back" href={`/${page.handle}`}>
      {page.avatarUrl && <img src={page.avatarUrl} alt="" width="28" height="28" />}
      <span>← {name}</span>
    </a>
  );
}

/** The buy sheet's state after a try: what the buyer filled in, what went wrong, or that a code made it free. */
export type SheetState = { values?: BuyFields; error?: string; askEmail?: boolean };

type SheetProps = { page: PageView; product: ProductView; bump: ProductView | null; policy: string; country: string; state: SheetState };

/** The seller's checkout question, when the product has one: the buyer has to answer it. */
function Question({ product, values }: { product: ProductView; values: BuyFields }) {
  if (!product.question) return null;
  return (
    <label class="field">
      {product.question}
      <input type="text" name="answer" required maxlength={ANSWER_MAX} value={values.answer ?? ""} />
    </label>
  );
}

/** A free product: an email to send it to, and the page's updates if the buyer wants them. */
function EmailFields({ page, values }: { page: PageView; values: BuyFields }) {
  return (
    <>
      <label class="field">
        Your email
        <input type="email" name="email" autocomplete="email" required maxlength={254} value={values.email ?? ""} />
      </label>
      {page.allowSubscribe && (
        <label class="check">
          <input type="checkbox" name="updates" value="1" checked={values.updates === "1"} />
          <span>Send me updates from {page.displayName || page.handle}</span>
        </label>
      )}
    </>
  );
}

function Sheet({ page, product, bump, policy, country, state }: SheetProps) {
  const terms = useBuyerTerms();
  const values = state.values ?? {};
  const action = `/${page.handle}/p/${product.slug}/buy`;
  const error = state.error && (
    <p class="err" role="alert">
      {state.error}
    </p>
  );
  if (product.soldOut) {
    return (
      <>
        {error}
        <p class="closed">Sold out</p>
      </>
    );
  }
  if (isPaid(product) && country !== "US") {
    return (
      <>
        {error}
        <p class="closed">
          {OUTSIDE_US}
          <small>Buying is open to people in the United States.</small>
        </p>
      </>
    );
  }
  if (!isPaid(product)) {
    return (
      <form class="sheet" method="post" action={action}>
        {error}
        <Question product={product} values={values} />
        <EmailFields page={page} values={values} />
        <Honeypot />
        <button type="submit">Get it free</button>
        <FreeTerms />
      </form>
    );
  }
  if (state.askEmail) {
    // A discount code made it free: the same choices again, and where to send it.
    return (
      <form class="sheet" method="post" action={action}>
        {error}
        <p class="err">Your code makes this free. Where should it go?</p>
        <input type="hidden" name="code" value={values.code ?? ""} />
        <input type="hidden" name="amount" value={values.amount ?? ""} />
        <input type="hidden" name="other" value={values.other ?? ""} />
        <input type="hidden" name="policy" value="1" />
        {product.question && <input type="hidden" name="answer" value={values.answer ?? ""} />}
        <EmailFields page={page} values={values} />
        <Honeypot />
        <button type="submit">Get it free</button>
        <FreeTerms />
      </form>
    );
  }
  const suggested = product.pwyw?.suggestedCents ?? [];
  // The first suggestion to start with; "other" goes with the typed amount (without script, a radio can't be unpicked).
  const picked = values.amount ?? (values.other ? "other" : String(suggested[0] ?? ""));
  // One per showing of the sheet (kept when it comes back after a try): the same sheet sent twice opens one checkout.
  const nonce = values.nonce && /^[A-Za-z0-9_-]{16,100}$/.test(values.nonce) ? values.nonce : randomToken();
  return (
    <form class="sheet" method="post" action={action}>
      {error}
      <input type="hidden" name="nonce" value={nonce} />
      {product.pwyw && (
        <fieldset>
          <legend>{product.kind === "tip" ? "Your tip" : "Pay what you want"}</legend>
          {suggested.map((c) => (
            <label class="choice">
              <input type="radio" name="amount" value={String(c)} checked={picked === String(c)} />
              {formatCents(c)}
            </label>
          ))}
          {suggested.length > 0 && (
            <label class="choice">
              <input type="radio" name="amount" value="other" checked={picked === "other"} />
              Other
            </label>
          )}
          <label class="field">
            {suggested.length ? "Other amount" : "Amount"} (at least {formatCents(product.pwyw.minCents)})
            <input type="text" name="other" inputmode="decimal" placeholder={hint(product.pwyw)} maxlength={12} value={values.other ?? ""} />
          </label>
        </fieldset>
      )}
      {bump && (
        <label class="check">
          <input type="checkbox" name="bump" value="1" checked={values.bump === "1"} />
          <span>
            Add <b>{bump.title}</b> for {bump.price}
          </span>
        </label>
      )}
      <Question product={product} values={values} />
      {product.kind !== "tip" && (
        <label class="field">
          Discount code
          <input type="text" name="code" autocapitalize="characters" autocomplete="off" maxlength={20} value={values.code ?? ""} />
        </label>
      )}
      <label class="check">
        <input type="checkbox" name="policy" value="1" required checked={values.policy === "1"} />
        <span>
          I agree to the refund policy: {policy}
          {terms && (
            <>
              <br />
              And to stomp.to's{" "}
              <a href={terms} target="_blank" rel="noopener">
                Buyer terms
              </a>
              .
            </>
          )}
        </span>
      </label>
      <Honeypot />
      <button type="submit">{buttonLabel(product, country)}</button>
      <p class="fine">You'll pay {page.displayName || page.handle} on Stripe's secure checkout page.</p>
    </form>
  );
}

/**
 * The sheet's one bit of script: typing an amount picks "Other", and picking a suggestion clears what was typed.
 * Without it the sheet still works: a typed amount always wins (services/checkout.ts).
 */
const SHEET_SCRIPT = `
(function () {
  var other = document.querySelector(".sheet [name=other]");
  if (!other) return;
  var choices = document.querySelectorAll(".sheet [name=amount]");
  other.addEventListener("input", function () {
    if (!other.value) return;
    choices.forEach(function (r) { if (r.value === "other") r.checked = true; });
  });
  choices.forEach(function (r) {
    r.addEventListener("change", function () { if (r.checked && r.value !== "other") other.value = ""; });
  });
})();`;

/** A product's own page: images, title, price, description, the buy sheet and the refund policy. */
export function ProductPage(p: { page: PageView; product: ProductView; bump: ProductView | null; policy: string; salesTax?: boolean; origin: string; country: string; state?: SheetState }) {
  const { page, product } = p;
  const name = page.displayName || page.handle;
  const path = `/${page.handle}/p/${product.slug}`;
  // Meta Pixel and Google Analytics as on the profile (after the visitor accepts), without Meta's automatic events.
  const tracked = trackingNames(page.settings.tracking).length > 0;
  const trackers = thirdPartyScript(page.id, page.settings.tracking, "", { autoConfig: false });
  const script = [product.pwyw && SHEET_SCRIPT, trackers && `(function () {${trackers}})();`].filter(Boolean).join("\n");
  const image = product.images[0];
  const words = product.description.trim().replace(/\s+/g, " ");
  const graph = page.settings.private
    ? undefined
    : [
        {
          "@type": "Product",
          name: product.title,
          url: `${p.origin}${path}`,
          ...(words && { description: clip(words, 500) }),
          ...(product.images.length && { image: product.images.map((i) => withOrigin(i.url, p.origin)) }),
          brand: { "@type": "Brand", name },
          ...(!product.pwyw && {
            offers: {
              "@type": "Offer",
              price: ((product.priceCents ?? 0) / 100).toFixed(2),
              priceCurrency: "USD",
              availability: product.soldOut ? "https://schema.org/SoldOut" : "https://schema.org/InStock",
              url: `${p.origin}${path}`,
            },
          }),
        },
      ];
  return (
    <html lang="en">
      <head>
        <SeoHead
          origin={p.origin}
          path={path}
          title={`${product.title} | ${name} on stomp.to`}
          description={words ? clip(words, 160) : `${product.title}, from ${name} on stomp.to.`}
          image={image ? { url: withOrigin(image.url, p.origin), alt: image.alt || product.title } : undefined}
          noindex={page.settings.private}
          themeColor={page.theme.bg.colors[0]}
          graph={graph}
        />
        <style>{raw(profileCss(page.theme) + storeCss(page.theme))}</style>
      </head>
      <body>
        <main>
          <article class="store">
            <Back page={page} />
            {product.images.length > 0 && (
              <div class={product.images.length > 1 ? "pics many" : "pics"}>
                {product.images.map((i, n) => (
                  <img src={i.url} alt={i.alt} width="600" height="600" decoding="async" loading={n ? "lazy" : "eager"} />
                ))}
              </div>
            )}
            <h1>{product.title}</h1>
            <p class="price">
              <Price p={product} big />
            </p>
            {product.kind === "physical" && product.shippingCents !== null && (
              <p class="policy">{product.shippingCents === 0 ? "Free shipping, to US addresses only." : `Shipping: ${product.shipping}, to US addresses only.`}</p>
            )}
            {p.salesTax && isPaid(product) && <p class="policy">Plus sales tax where it applies.</p>}
            {product.description && <p class="desc">{product.description}</p>}
            <Sheet page={page} product={product} bump={p.bump} policy={p.policy} country={p.country} state={p.state ?? {}} />
            <p class="policy">Refund policy: {p.policy}</p>
            {/* A report on a product checks its listing again (services/takedowns.ts). */}
            <a class="report" href={`/report?handle=${page.handle}&product=${product.slug}`}>
              Report this product
            </a>
            {tracked && (
              <button class="report cookie-link" type="button" data-consent="ask">
                Cookie choices
              </button>
            )}
          </article>
        </main>
        <ConsentBar name={name} tracking={page.settings.tracking} />
        {script && <script>{raw(script)}</script>}
      </body>
    </html>
  );
}

/** Links in the seller's note for buyers (they were checked when the note was saved) become links. */
export function Linked({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>"')\]]+)/gi);
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 0) return part;
        const [, url = part, tail = ""] = /^(.*?)([.,;:!?]*)$/.exec(part) ?? [];
        return (
          <>
            <a href={url} target="_blank" rel="noopener noreferrer">
              {url}
            </a>
            {tail}
          </>
        );
      })}
    </>
  );
}

const fileSize = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} MB` : n >= 1000 ? `${Math.round(n / 1000)} KB` : `${n} bytes`);

/**
 * The plain thank-you page with no order to show: the browser didn't keep the cookie the order's link left (it
 * refuses cookies, or it's been more than an hour). Never an error after paying: the receipt email has everything.
 */
export function ReceiptPage({ page, origin }: { page: PageView; origin: string }) {
  const name = page.displayName || page.handle;
  return (
    <html lang="en">
      <head>
        <SeoHead origin={origin} path={`/${page.handle}/thanks`} title={`Your order from ${name} | stomp.to`} description={`Your order from ${name}.`} noindex themeColor={page.theme.bg.colors[0]} />
        <style>{raw(profileCss(page.theme) + storeCss(page.theme))}</style>
      </head>
      <body>
        <main>
          <article class="store">
            <Back page={page} />
            <h1>Your order</h1>
            <p class="desc">Thanks. Your receipt is on its way by email.</p>
          </article>
        </main>
      </body>
    </html>
  );
}

/** "Finishing up…" while Stripe's answer is on its way: `next` is where the page looks again in 3 seconds (null: it stops). */
export type Pending = { next: string | null };

/**
 * The thank-you page: "Finishing up…" until the payment lands (it looks again every 3 seconds, for about a minute),
 * then the downloads, the seller's note or "The seller will ship it to you." Never in search, never cached.
 * Once an order is paid, Meta Pixel and Google Analytics get a purchase, if the visitor accepted cookies.
 */
export function ThanksPage(p: {
  page: PageView;
  origin: string;
  order: OrderRow;
  snapshot: OrderSnapshot;
  files: { fileId: string; name: string; size: number }[];
  /** What Meta and Google know the purchase by: it can't open the order (see purchaseRef). */
  purchaseId: string;
  pending?: Pending;
}) {
  const { page, order, snapshot: s } = p;
  const name = page.displayName || page.handle;
  const paid = !p.pending && order.status === "paid";
  const value = order.amountCents / 100;
  const items = [{ item_id: order.blockId ?? "", item_name: s.title }, ...(s.bump ? [{ item_id: s.bump.blockId, item_name: s.bump.title }] : [])];
  const purchase = `
    if (window.fbq) window.fbq("track", "Purchase", ${js({ value, currency: "USD", content_ids: items.map((i) => i.item_id), content_type: "product" })}, ${js({ eventID: p.purchaseId })});
    if (window.gtag) window.gtag("event", "purchase", ${js({ transaction_id: p.purchaseId, value, currency: "USD", items })});`;
  const script = paid ? thirdPartyScript(page.id, page.settings.tracking, purchase, { autoConfig: false }) : "";
  const physical = s.kind === "physical" || s.bump?.kind === "physical";
  // A product taken down for breaking the rules keeps no note (and its downloads aren't in `files`).
  const notes = [!s.takenDown && s.serviceNote, !s.bump?.takenDown && s.bump?.serviceNote].filter((n): n is string => !!n);
  let body;
  if (p.pending) {
    body = p.pending.next ? (
      <>
        <h1>Finishing up…</h1>
        <p class="desc">We're getting your order ready. This page updates by itself in a moment.</p>
      </>
    ) : (
      <>
        <h1>Thanks for your order</h1>
        <p class="desc">Your receipt is on its way by email.</p>
      </>
    );
  } else if (order.status === "paid") {
    body = (
      <>
        <h1>Thanks for your order</h1>
        <p class="desc">
          You got {s.title}
          {s.bump && <> and {s.bump.title}</>} from {name}.
        </p>
        {p.files.length > 0 && (
          <ul class="files">
            {p.files.map((f) => (
              <li>
                <a href={`/d/${order.token}/${f.fileId}`}>
                  <span>{f.name}</span>
                  <small>{fileSize(f.size)}</small>
                </a>
              </li>
            ))}
          </ul>
        )}
        {notes.map((n) => (
          <p class="note">
            <Linked text={n} />
          </p>
        ))}
        {takenDownIn(s) && <p class="desc">{TAKEN_DOWN}</p>}
        {physical && <p class="desc">The seller will ship it to you.</p>}
      </>
    );
  } else if (order.status === "refunded") {
    body = (
      <>
        <h1>This purchase was refunded</h1>
        <p class="desc">
          {s.refundedOutsideUs
            ? "This purchase couldn't be completed outside the US, so it was refunded. The money goes back the way you paid, usually within 5 to 10 days."
            : `${name} refunded this order.`}
        </p>
      </>
    );
  } else if (order.status === "failed") {
    body = (
      <>
        <h1>Your payment didn't go through</h1>
        <p class="desc">Nothing was charged. You can try again from {name}'s page.</p>
      </>
    );
  } else if (order.status === "lost") {
    body = (
      <>
        <h1>This order is closed</h1>
        <p class="desc">Its payment was disputed and went back to the card it came from.</p>
      </>
    );
  } else {
    body = (
      <>
        <h1>This order is closed</h1>
        <p class="desc">Its payment is being disputed. Contact {name} about it.</p>
      </>
    );
  }
  return (
    <html lang="en">
      <head>
        <SeoHead origin={p.origin} path={`/${page.handle}/thanks`} title={`Your order from ${name} | stomp.to`} description={`Your order from ${name}.`} noindex themeColor={page.theme.bg.colors[0]} />
        {p.pending?.next && <meta http-equiv="refresh" content={`3;url=${p.pending.next}`} />}
        <style>{raw(profileCss(page.theme) + storeCss(page.theme))}</style>
      </head>
      <body>
        <main>
          <article class="store">
            <Back page={page} />
            {body}
          </article>
        </main>
        {paid && <ConsentBar name={name} tracking={page.settings.tracking} />}
        {script && <script>{raw(`(function () {${script}})();`)}</script>}
      </body>
    </html>
  );
}
