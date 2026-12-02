/** @jsxImportSource hono/jsx */
import type { Child } from "hono/jsx";
/**
 * The purchases library's pages (/purchases): the email, the code, and the list. Plain forms, no script. The pages are
 * stomp.to's own (they span every seller), never indexed, and the list's download links carry each order's secret, so
 * the route sends them uncached and with no referrer.
 */
import { formatCents, TAKEN_DOWN } from "../services/products";
import type { Purchase } from "../services/purchases";
import { CODE_MINUTES, CODE_SENT } from "../services/purchases";
import { longDate } from "../services/orderMail";
import { ErrorNote, Honeypot } from "./forms";
import { Linked } from "./product";
import { useSite } from "./chrome";
import { SitePage } from "./site";
import { HumanCheck } from "./turnstile";

const TITLE = "Your purchases | stomp.to";
const ABOUT = "Everything you bought from stomp.to sellers, with your downloads.";

const CSS = `
.buys{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:14px}
.buy{background:var(--card);border-radius:var(--radius);padding:18px 20px}
.buy h2{font-size:19px;margin:0 0 4px}
.buy .meta{color:var(--muted);margin:0 0 10px;font-size:15px}
.buy ul{margin:0 0 10px;padding-left:20px;line-height:1.8}
.buy p{margin:0 0 8px}
.buy .contact{font-weight:700}
.signout{margin-top:22px}
`;

const fileSize = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} MB` : n >= 1000 ? `${Math.round(n / 1000)} KB` : `${n} bytes`);

function Shell({ origin, heading, lead, children }: { origin: string; heading: string; lead: string; children: Child }) {
  return (
    <SitePage origin={origin} path="/purchases" title={TITLE} description={ABOUT} noindex eyebrow="Purchases" heading={heading} lead={lead} css={CSS}>
      {children}
    </SitePage>
  );
}

/** Step one: the email the purchases were made with. */
export function PurchasesEmailPage({ origin, error, email = "" }: { origin: string; error?: string; email?: string }) {
  return (
    <Shell origin={origin} heading="Your purchases" lead="Enter the email you used to buy. We'll send you a code to see everything you bought from stomp.to sellers.">
      <div class="form-card">
        <ErrorNote error={error} />
        <form method="post" action="/purchases">
          <label>
            Your email
            <input name="email" type="email" required maxlength={254} autocomplete="email" value={email} />
          </label>
          <Honeypot />
          <HumanCheck action="purchases" />
          <div>
            <button class="btn" type="submit">
              Send me a code
            </button>
          </div>
        </form>
      </div>
    </Shell>
  );
}

/** Step two: the code. The email rides along in the form (never in the address). */
export function PurchasesCodePage({ origin, email, error, devCode }: { origin: string; email: string; error?: string; devCode?: string }) {
  return (
    <Shell origin={origin} heading="Check your email" lead={`${CODE_SENT} It works for ${CODE_MINUTES} minutes.`}>
      <div class="form-card">
        <ErrorNote error={error} />
        {devCode && <p class="note">Dev mode, no email sent: the code is {devCode}.</p>}
        <form method="post" action="/purchases/code">
          <input type="hidden" name="email" value={email} />
          <label>
            The six-digit code
            <input name="code" required inputmode="numeric" pattern="[0-9 ]{6,7}" maxlength={7} autocomplete="one-time-code" />
          </label>
          <Honeypot />
          <HumanCheck action="purchases-code" />
          <div>
            <button class="btn" type="submit">
              See my purchases
            </button>
          </div>
        </form>
        <form method="post" action="/purchases" class="actions">
          <input type="hidden" name="email" value={email} />
          <Honeypot />
          <HumanCheck action="purchases" />
          <button class="btn light" type="submit">
            Send a new code
          </button>
          <a class="btn light" href="/purchases">
            Use another email
          </a>
        </form>
      </div>
    </Shell>
  );
}

const STATUS: Record<Purchase["status"], string> = {
  paid: "Paid",
  refunded: "Refunded",
  disputed: "Payment disputed: downloads are paused",
  lost: "Payment returned after a dispute",
  open: "Not paid",
  failed: "Payment didn't go through",
};

function Item({ p, now }: { p: Purchase; now: number }) {
  const contact = useSite().contact;
  return (
    <li class="buy">
      <h2>{p.what}</h2>
      <p class="meta">
        {p.seller ? <a href={`/${p.seller.handle}`}>{p.seller.name}</a> : "A seller whose page has closed"} · {longDate(p.createdAt)} ·{" "}
        {p.amountCents > 0 ? formatCents(p.amountCents) : "Free"} · {STATUS[p.status]}
      </p>
      {p.files.length > 0 && (
        <ul>
          {p.files.map((f) => (
            <li>
              <a href={f.url}>{f.name}</a> <small>{fileSize(f.size)}</small>
            </li>
          ))}
        </ul>
      )}
      {p.notes.map((n) => (
        <p>
          <Linked text={n} />
        </p>
      ))}
      {p.takenDown && <p>{TAKEN_DOWN}</p>}
      {p.physical && p.status === "paid" && <p>{p.shippedAt ? `Shipped on ${longDate(p.shippedAt)}` : "Not shipped yet"}</p>}
      {p.keepUntil !== null && <p>{p.keepUntil > now ? `Downloads until ${longDate(p.keepUntil)}` : `Downloads ended on ${longDate(p.keepUntil)}`}</p>}
      {p.seller?.messages ? (
        <p>
          <a class="contact" href={`/${p.seller.handle}/message`}>
            Contact the seller
          </a>
        </p>
      ) : (
        contact && (
          <p>
            To reach the seller, email <a href={`mailto:${contact}`}>{contact}</a> and we'll pass your message on.
          </p>
        )
      )}
    </li>
  );
}

/** The library: every purchase of the email, newest first. */
export function PurchasesListPage({ origin, email, purchases, now = Date.now() }: { origin: string; email: string; purchases: Purchase[]; now?: number }) {
  return (
    <Shell origin={origin} heading="Your purchases" lead={`Everything bought with ${email} from stomp.to sellers, newest first.`}>
      {purchases.length ? (
        <ul class="buys">
          {purchases.map((p) => (
            <Item p={p} now={now} />
          ))}
        </ul>
      ) : (
        <p>Nothing here yet.</p>
      )}
      <form method="post" action="/purchases/signout" class="signout">
        <button class="btn light" type="submit">
          Sign out
        </button>
      </form>
    </Shell>
  );
}
