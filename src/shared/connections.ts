import { z } from "zod";

/**
 * Newsletter tools that new confirmed subscribers can be sent to, and what each one needs. Keys are
 * pasted by the owner (no sign-in with the tool); Google Sheets and everything else use a webhook.
 */
export const CONNECTION_KINDS = ["mailchimp", "kit", "beehiiv", "klaviyo", "flodesk", "sheets", "webhook"] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];
/** Connections a page can have with PLAN_LIMITS unset; a page's own number comes from its plan (services/plans.ts). */
export const MAX_CONNECTIONS = 5;

export type ConnectionField = { key: string; label: string; secret?: boolean; optional?: boolean; placeholder?: string; help: string };
export const CONNECTION_INFO: Record<ConnectionKind, { name: string; blurb: string; fields: ConnectionField[] }> = {
  mailchimp: {
    name: "Mailchimp",
    blurb: "Adds each new subscriber to one audience, and can add your contacts too.",
    fields: [
      { key: "apiKey", label: "API key", secret: true, placeholder: "0123abcd…-us21", help: "In Mailchimp: profile → Extras → API keys → Create a key." },
      { key: "listId", label: "Audience ID", placeholder: "a1b2c3d4e5", help: "Audience → Settings → Audience name and defaults → Audience ID." },
    ],
  },
  kit: {
    name: "Kit",
    blurb: "Adds each new subscriber, and a tag if you give one.",
    fields: [
      { key: "apiKey", label: "API key (v4)", secret: true, help: "In Kit: Settings → Developer → API keys → Add a new key." },
      { key: "tagId", label: "Tag ID", optional: true, placeholder: "1234567", help: "Optional. Subscribers → Tags → open a tag; the number in its address." },
    ],
  },
  beehiiv: {
    name: "beehiiv",
    blurb: "Adds each new subscriber to your publication, with its welcome email.",
    fields: [
      { key: "apiKey", label: "API key", secret: true, help: "In beehiiv: Settings → Workspace settings → API → Create new API key." },
      { key: "publicationId", label: "Publication ID", placeholder: "pub_…", help: "Shown on the same API page." },
    ],
  },
  klaviyo: {
    name: "Klaviyo",
    blurb: "Subscribes each new subscriber to one list.",
    fields: [
      { key: "apiKey", label: "Private API key", secret: true, placeholder: "pk_…", help: "In Klaviyo: Settings → API keys → Create private API key, with Lists, Profiles and Subscriptions set to full access." },
      { key: "listId", label: "List ID", placeholder: "AbC123", help: "Audience → Lists & segments → open the list → Settings → List ID." },
    ],
  },
  flodesk: {
    name: "Flodesk",
    blurb: "Adds each new subscriber, to a segment if you give one.",
    fields: [
      { key: "apiKey", label: "API key", secret: true, help: "In Flodesk: Integrations → API keys → Create API key." },
      { key: "segmentId", label: "Segment ID", optional: true, help: "Optional. Audience → Segments → open one; the id in its address." },
    ],
  },
  sheets: {
    name: "Google Sheets",
    blurb: "Adds a row for each new subscriber, through a small script in your sheet.",
    fields: [{ key: "url", label: "Web app URL", placeholder: "https://script.google.com/macros/s/…/exec", help: "Follow the steps above, then paste the web app URL." }],
  },
  webhook: {
    name: "Webhook",
    blurb: "Sends each new subscriber to Zapier, Make or your own server, signed so you can check it came from us.",
    fields: [{ key: "url", label: "Webhook URL", placeholder: "https://hooks.zapier.com/…", help: "We POST JSON to it. Check the X-Stomp-Signature header with your signing secret." }],
  },
};

/** The script that turns a Google Sheet into a webhook target: paste it in Extensions → Apps Script. */
export const SHEETS_SCRIPT = `function doPost(e) {
  var data = JSON.parse(e.postData.contents);
  if (data.event === "subscriber.confirmed") {
    SpreadsheetApp.getActiveSpreadsheet().getSheets()[0]
      .appendRow([new Date(data.confirmedAt), data.email, data.phone || "", data.page]);
  }
  return ContentService.createTextOutput("ok");
}`;

/**
 * Who a connection gets. Every tool gets new subscribers; Mailchimp can also get contact swaps, the contacts the owner
 * scans or adds, and the people who send messages. Each kind has its own Mailchimp tag. Subscribers keep the tag they
 * always had, so segments people made on it keep working.
 */
export const AUDIENCE_KINDS = ["subscribers", "swaps", "contacts", "messages"] as const;
export type AudienceKind = (typeof AUDIENCE_KINDS)[number];
export const AUDIENCE_INFO: Record<AudienceKind, { label: string; short: string; help: string; tag: string }> = {
  subscribers: { label: "New subscribers", short: "subscribers", help: "People who confirm their email on your page. Added as subscribed.", tag: "stomp.to" },
  swaps: { label: "Contact swaps", short: "swaps", help: "Visitors who send their details from your contact card.", tag: "stomp.to swap" },
  contacts: { label: "Contacts you scan or add", short: "contacts", help: "Cards and codes you scan, and people you or your AI add.", tag: "stomp.to contact" },
  messages: { label: "People who message you", short: "people who message you", help: "The name and email of everyone who sends you a message.", tag: "stomp.to message" },
};

/** Which pages a connection covers: the one it was made on, every page its maker manages, or chosen ones. */
export const CONNECTION_SCOPES = ["page", "all", "pages"] as const;
export type ConnectionScope = (typeof CONNECTION_SCOPES)[number];

/** What a connection sends, whether Mailchimp asks people first, and which pages it covers. Each is optional: left out, it stays as it is. */
export const connectionOptionsSchema = z.object({
  sends: z.array(z.enum(AUDIENCE_KINDS)).min(1, "Choose who to send.").optional(),
  optIn: z.boolean().optional(),
  scope: z.enum(CONNECTION_SCOPES).optional(),
  pageIds: z.array(z.string().max(40)).max(200).optional(),
});
export type ConnectionOptions = z.infer<typeof connectionOptionsSchema>;

/** Only Mailchimp takes kinds besides subscribers, or more than one page, for now. */
const onlySubscribers = (sends: readonly AudienceKind[] | undefined) => !sends || sends.every((k) => k === "subscribers");

export const connectionInputSchema = z
  .object({ kind: z.enum(CONNECTION_KINDS), values: z.record(z.string(), z.string().trim().max(400)) })
  .extend(connectionOptionsSchema.shape)
  .superRefine((v, ctx) => {
    if (v.kind !== "mailchimp" && !onlySubscribers(v.sends)) ctx.addIssue({ code: "custom", message: "Only Mailchimp can get contacts and message senders for now.", path: ["sends"] });
    if (v.kind !== "mailchimp" && v.scope && v.scope !== "page") ctx.addIssue({ code: "custom", message: "Only Mailchimp connections can cover several pages for now.", path: ["scope"] });
    if (v.scope === "pages" && !v.pageIds?.length) ctx.addIssue({ code: "custom", message: "Choose at least one page.", path: ["pageIds"] });
    for (const f of CONNECTION_INFO[v.kind].fields) {
      if (!f.optional && !v.values[f.key]) ctx.addIssue({ code: "custom", message: `Add the ${f.label}.`, path: ["values", f.key] });
    }
    const url = v.values.url;
    if (url && !/^https:\/\/\S+$/i.test(url)) ctx.addIssue({ code: "custom", message: "Use an https:// address.", path: ["values", "url"] });
    if (v.kind === "sheets" && url && !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec\b/.test(url))
      ctx.addIssue({ code: "custom", message: "Paste the web app URL from Apps Script (it ends in /exec).", path: ["values", "url"] });
    if (v.kind === "mailchimp" && v.values.apiKey && !/-[a-z]+\d+$/i.test(v.values.apiKey))
      ctx.addIssue({ code: "custom", message: "A Mailchimp API key ends with a dash and your data center, like -us21.", path: ["values", "apiKey"] });
  });
export type ConnectionInput = z.infer<typeof connectionInputSchema>;

/** How "Send everyone so far" is going on a connection: its latest run. */
export type BackfillView = {
  status: "running" | "done" | "failed";
  /** People sent so far, of `total`. */
  done: number;
  total: number;
  /** Mailchimp members made; members already in the audience (only tagged); people Mailchimp didn't take. */
  added: number;
  existing: number;
  refused: number;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
};

/**
 * A connection as the editor and AI apps see it: never the key or secret. `pages` is how many pages one that covers
 * several reaches (null for a page's own); `addedBy` is who made it, when that isn't the viewer; `canEdit` is false
 * for one that covers several pages and was made by someone else.
 */
export type ConnectionView = {
  id: string;
  kind: ConnectionKind;
  label: string;
  lastOkAt: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  createdAt: number;
  sends: AudienceKind[];
  optIn: boolean;
  scope: ConnectionScope;
  pages: number | null;
  /** The pages one covering several pages reaches, shown only to its maker (to change them); null otherwise. */
  pageIds: string[] | null;
  /**
   * For its maker: the pages (@handles) an admin there took one covering several pages off. Only an admin of that page
   * can add it back. Null for anyone else.
   */
  removedFrom: { id: string; handle: string }[] | null;
  addedBy: string | null;
  canEdit: boolean;
  backfill: BackfillView | null;
};
