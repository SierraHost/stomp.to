/** @jsxImportSource hono/jsx */
import { DIAL_CODES } from "../../shared/phone";
import type { PageView } from "../services/pages";
import { REPORT_REASONS } from "../services/visitors";
import { useSite } from "./chrome";
import { SitePage } from "./site";
import { HumanCheck } from "./turnstile";

export const Honeypot = () => <input class="hp" type="text" name="website" tabindex={-1} autocomplete="off" aria-hidden="true" />;

export const ErrorNote = ({ error }: { error?: string }) =>
  error ? (
    <p class="note error" role="alert">
      {error}
    </p>
  ) : null;

export function MessageFormPage({
  origin,
  page,
  error,
  values = {},
}: {
  origin: string;
  page: PageView;
  error?: string;
  values?: { fromName?: string; fromEmail?: string; message?: string };
}) {
  const name = page.displayName || page.handle;
  return (
    <SitePage
      origin={origin}
      path={`/${page.handle}/message`}
      title={`Message ${name} | stomp.to`}
      description={`Send ${name} a message through stomp.to.`}
      noindex
      eyebrow={`@${page.handle}`}
      heading={`Message ${name}`}
      lead={`We email it to ${name}, who can reply to you directly. We never show you their address.`}
      aside={
        <>
          <h2>What happens next</h2>
          <p>{name} gets your message by email. When they hit reply, it comes straight to you.</p>
          <p>
            <a href={`/${page.handle}`}>Back to {name}'s page</a>
          </p>
        </>
      }
    >
      <div class="form-card">
        <ErrorNote error={error} />
        <form method="post" action={`/${page.handle}/message`}>
          <label>
            Your name
            <input name="fromName" required maxlength={80} autocomplete="name" value={values.fromName ?? ""} />
          </label>
          <label>
            Your email (for the reply)
            <input name="fromEmail" type="email" required maxlength={254} autocomplete="email" value={values.fromEmail ?? ""} />
          </label>
          <label>
            Message
            <textarea name="message" required maxlength={2000}>
              {values.message ?? ""}
            </textarea>
          </label>
          <Honeypot />
          <HumanCheck action="message" />
          <div>
            <button class="btn" type="submit">
              Send message
            </button>
          </div>
        </form>
      </div>
    </SitePage>
  );
}

export function ReportFormPage({
  origin,
  handle,
  product = "",
  error,
  values = {},
}: {
  origin: string;
  handle: string;
  product?: string;
  error?: string;
  /** What was typed, when the form comes back after a check that didn't pass. */
  values?: { reason?: string; details?: string; contact?: string };
}) {
  // The site's guidelines and contact address, each only when it has one; the host as people type page addresses.
  const { links, contact, host = "" } = useSite();
  const guidelines = links?.guidelines;
  return (
    <SitePage
      origin={origin}
      path="/report"
      title="Report a page | stomp.to"
      description="Tell us about a stomp.to page that breaks the rules."
      noindex
      eyebrow="Trust and safety"
      heading="Report a page"
      lead={`Tell us what breaks ${guidelines ? "our Community Guidelines" : "the rules"} and we'll look at it, usually within a day.`}
      aside={
        <>
          <h2>What we look for</h2>
          <p>
            Anything that isn't PG-13: sexual or adult content, violent extremism, hate, harassment, scams and malware, illegal goods and impersonation.
            {guidelines && (
              <>
                {" "}
                The full list is in our <a href={guidelines}>Community Guidelines</a>.
              </>
            )}
          </p>
          {contact && (
            <p>
              For anything urgent, email <a href={`mailto:${contact}`}>{contact}</a>.
            </p>
          )}
        </>
      }
    >
      <div class="form-card">
        <ErrorNote error={error} />
        <form method="post" action="/report">
          <label>
            Page (handle or link)
            <input name="handle" maxlength={64} value={handle} placeholder={`${host}/handle`} />
          </label>
          {product && (
            <p>
              About the product at {host}/{handle}/p/{product}
              <input type="hidden" name="product" value={product} />
            </p>
          )}
          <label>
            What's wrong
            <select name="reason" required>
              {REPORT_REASONS.map((r) => (
                <option value={r} selected={r === values.reason}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          <label>
            Details (optional)
            <textarea name="details" maxlength={2000}>
              {values.details ?? ""}
            </textarea>
          </label>
          <label>
            Your email, if you'd like a reply (optional)
            <input name="contact" type="email" maxlength={254} autocomplete="email" value={values.contact ?? ""} />
          </label>
          <Honeypot />
          <HumanCheck action="report" />
          <div>
            <button class="btn" type="submit">
              Send report
            </button>
          </div>
        </form>
      </div>
    </SitePage>
  );
}

/** A one-button page for links in emails: a GET only shows it, the POST acts, so link scanners can't click for people. */
export function ConfirmActionPage({ origin, title, body, action, token, button }: { origin: string; title: string; body: string; action: string; token: string; button: string }) {
  return (
    <SitePage origin={origin} path={action} title={`${title} | stomp.to`} description={body} noindex heading={title} lead={body}>
      <form method="post" action={action}>
        <input type="hidden" name="t" value={token} />
        <button class="btn" type="submit">
          {button}
        </button>
      </form>
    </SitePage>
  );
}

/** Fields the step page never carries on: the honeypot and a Turnstile token (each form gets its own). */
const NOT_CARRIED = new Set(["website", "cf-turnstile-response"]);

/**
 * "One more step": a visitor form sent from a page's own domain, where Turnstile can't run, comes to the main host
 * here. What they typed goes on in hidden fields, and one tap sends it again from this host, with the check.
 */
export function HumanStepPage({ origin, page, action, fields, button }: { origin: string; page: PageView; action: string; fields: Record<string, string>; button: string }) {
  const name = page.displayName || page.handle;
  return (
    <SitePage origin={origin} path={action} title={`One more step | ${name}`} description="Tap the button to finish." noindex eyebrow={`@${page.handle}`} heading="One more step" lead="Tap the button to finish.">
      <form method="post" action={action}>
        {Object.entries(fields)
          .filter(([k]) => !NOT_CARRIED.has(k))
          .map(([k, v]) => (
            <input type="hidden" name={k} value={v} />
          ))}
        <Honeypot />
        <HumanCheck action={action.endsWith("/remind") ? "remind" : "subscribe"} />
        <button class="btn" type="submit">
          {button}
        </button>
      </form>
    </SitePage>
  );
}

export type SwapValues = { name?: string; email?: string; phone?: string; dial?: string; company?: string; note?: string };

/** The phone row: a country code beside the number, on one line at every width. */
const SWAP_CSS = ".form-card .tel{display:flex;gap:8px}.form-card .tel select{flex:none;width:7.5em;padding-right:6px}.form-card .tel input{flex:1;min-width:0}.form-card .hint{margin:-6px 0 0;font-size:14px;color:#55554e}";

/**
 * Swap contacts (/:handle/swap): a visitor who saved a card sends their own details back. Name, then an email or a
 * phone number (one is enough), company and a note. They go into the page's Contacts, and the owner is emailed about
 * the first few each day (services/contacts.ts), so the copy doesn't promise an email.
 */
export function SwapFormPage({ origin, page, cardName, country, error, values = {} }: { origin: string; page: PageView; cardName: string; country: string; error?: string; values?: SwapValues }) {
  const first = cardName.trim().split(/\s+/)[0] || cardName;
  // The country picked: the visitor's own (from where they are), or the first with the code they sent last time.
  const mine = DIAL_CODES.find(([cc]) => cc === country);
  const picked = !values.dial ? (mine?.[0] ?? "US") : mine?.[1] === values.dial ? mine[0] : (DIAL_CODES.find(([, code]) => code === values.dial)?.[0] ?? "US");
  return (
    <SitePage
      origin={origin}
      path={`/${page.handle}/swap`}
      title={`Swap contacts with ${first} | stomp.to`}
      description={`Send ${cardName} your contact details through stomp.to.`}
      noindex
      css={SWAP_CSS}
      eyebrow={`@${page.handle}`}
      heading={`Swap contacts with ${first}`}
      lead={`You have ${first}'s card. Send yours back, so ${first} can reach you.`}
      aside={
        <>
          <h2>What happens next</h2>
          <p>
            They go to {cardName}'s contacts on stomp.to. {first}, the people who help run this page and an AI assistant they connect can see them.
          </p>
          <p>We don't add you to a mailing list or make you an account.</p>
          <p>
            <a href={`/${page.handle}`}>Back to {first}'s page</a>
          </p>
        </>
      }
    >
      <div class="form-card">
        <ErrorNote error={error} />
        <form method="post" action={`/${page.handle}/swap`}>
          <label>
            Your name
            <input name="name" required maxlength={100} autocomplete="name" value={values.name ?? ""} />
          </label>
          <label>
            Your email
            <input name="email" type="email" maxlength={254} autocomplete="email" value={values.email ?? ""} />
          </label>
          <label>
            Your phone
            <div class="tel">
              <select name="dial" aria-label="Country code">
                {DIAL_CODES.map(([cc, code]) => (
                  <option value={code} selected={cc === picked}>
                    {cc} {code}
                  </option>
                ))}
              </select>
              <input name="phone" type="tel" inputmode="tel" maxlength={20} autocomplete="tel-national" aria-label="Phone number" value={values.phone ?? ""} />
            </div>
          </label>
          <p class="hint">An email or a phone number is enough.</p>
          <label>
            Company (optional)
            <input name="company" maxlength={100} autocomplete="organization" value={values.company ?? ""} />
          </label>
          <label>
            Note (optional)
            <textarea name="note" maxlength={1000} placeholder="Where you met, or what to talk about">
              {values.note ?? ""}
            </textarea>
          </label>
          <Honeypot />
          <HumanCheck action="swap" />
          <div>
            <button class="btn" type="submit">
              Send my details
            </button>
          </div>
        </form>
      </div>
    </SitePage>
  );
}

/** After a swap: where the details went, and the way back to the page. */
export function SwapSentPage({ origin, page, cardName, emailed }: { origin: string; page: PageView; cardName: string; emailed: boolean }) {
  const first = cardName.trim().split(/\s+/)[0] || cardName;
  const body = emailed ? `Sent to ${first}. They'll get your details by email.` : `Sent to ${first}. Your details are in their contacts.`;
  return (
    <SitePage origin={origin} path={`/${page.handle}/swap`} title={`Sent to ${first} | stomp.to`} description={body} noindex eyebrow={`@${page.handle}`} heading={`Sent to ${first}`} lead={body}>
      <div class="actions" style="margin-top:0">
        <a class="btn" href={`/${page.handle}`}>
          Back to @{page.handle}
        </a>
      </div>
    </SitePage>
  );
}
