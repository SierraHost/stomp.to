import { z } from "zod";

/**
 * Newsletter tools that new confirmed subscribers can be sent to, and what each one needs. Keys are
 * pasted by the owner (no sign-in with the tool); Google Sheets and everything else use a webhook.
 */
export const CONNECTION_KINDS = ["mailchimp", "kit", "beehiiv", "klaviyo", "flodesk", "sheets", "webhook"] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];
export const MAX_CONNECTIONS = 5;

export type ConnectionField = { key: string; label: string; secret?: boolean; optional?: boolean; placeholder?: string; help: string };
export const CONNECTION_INFO: Record<ConnectionKind, { name: string; blurb: string; fields: ConnectionField[] }> = {
  mailchimp: {
    name: "Mailchimp",
    blurb: "Adds each new subscriber to one audience.",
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

export const connectionInputSchema = z
  .object({ kind: z.enum(CONNECTION_KINDS), values: z.record(z.string(), z.string().trim().max(400)) })
  .superRefine((v, ctx) => {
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

/** A connection as the editor and AI apps see it: never the key or secret. */
export type ConnectionView = { id: string; kind: ConnectionKind; label: string; lastOkAt: number | null; lastError: string | null; lastErrorAt: number | null; createdAt: number };
