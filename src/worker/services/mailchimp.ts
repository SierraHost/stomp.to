import { AUDIENCE_INFO, type AudienceKind } from "../../shared/connections";

/**
 * Mailchimp's rules, kept apart from the calls (services/connections.ts and services/backfill.ts make those): how a
 * member is found, the status each kind goes in with, and how a name fills the audience's name fields. Nothing here
 * touches the network.
 */

/** How Mailchimp finds a member: the MD5 of their lowercase email, in hex. */
export async function subscriberHash(email: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("MD5", new TextEncoder().encode(email.trim().toLowerCase())));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The status a new member goes in with. Only subscribers are "subscribed": they confirmed their email on the page.
 * Everyone else is "transactional" (in the audience, never sent the newsletter), or "pending" when the owner chose to
 * have Mailchimp email them to ask.
 */
export function memberStatus(what: AudienceKind, optIn: boolean): "subscribed" | "pending" | "transactional" {
  if (what === "subscribers") return "subscribed";
  return optIn ? "pending" : "transactional";
}

/**
 * A name in the audience's name fields: FNAME gets the first word and LNAME the rest; with FNAME but no LNAME, FNAME
 * gets the whole name. Empty ones are left out, and so is the lot when nothing's left.
 */
export function nameMerge(name: string | null, nameFields: string[]): Record<string, string> | undefined {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return undefined;
  const hasFirst = nameFields.includes("FNAME");
  const hasLast = nameFields.includes("LNAME");
  const out: Record<string, string> = {};
  if (hasFirst) out.FNAME = (hasLast ? words.slice(0, 1) : words).join(" ");
  if (hasLast && words.length > 1) out.LNAME = words.slice(1).join(" ");
  return Object.keys(out).length ? out : undefined;
}

/**
 * The tag a connection covering several pages adds for the page someone came from: the page's address for its
 * subscribers ("stomp.to/maya"), and the address with the kind for everyone else ("stomp.to/maya swap"). So a segment
 * on a page's tag holds only people who subscribed there, and a campaign to it never reaches a page's contacts.
 */
export function pageTag(address: string, what: AudienceKind): string {
  return what === "subscribers" ? address : `${address} ${PAGE_TAG_KIND[what]}`;
}
const PAGE_TAG_KIND: Record<Exclude<AudienceKind, "subscribers">, string> = { swaps: "swap", contacts: "contact", messages: "message" };

/** Our tags for people who didn't sign up for the newsletter: swaps, contacts and message senders. */
export const CONTACT_TAGS: ReadonlySet<string> = new Set([AUDIENCE_INFO.swaps.tag, AUDIENCE_INFO.contacts.tag, AUDIENCE_INFO.messages.tag]);

// --- Send everyone so far ------------------------------------------------------------------------

/** One Mailchimp member in a batch: everyone sharing an email is one person. */
export type BatchPerson = { email: string; status: "subscribed" | "pending" | "transactional"; tags: string[]; merge?: Record<string, string> };

/**
 * People from many rows, one per lowercase email: subscribed when any of their rows is a subscriber, otherwise the
 * status their kind and the opt-in choice give. Their tags are every kind they appear as (and, for a connection that
 * covers several pages, each page's tag for that kind: pageTag); their name fields come from the first row with a name.
 */
export function mergePeople(
  rows: { what: AudienceKind; email: string; name: string | null; pageId: string }[],
  o: { optIn: boolean; nameFields: string[]; pageTag: ((pageId: string, what: AudienceKind) => string) | null },
): BatchPerson[] {
  const people = new Map<string, BatchPerson>();
  for (const r of rows) {
    const email = r.email.trim().toLowerCase();
    if (!email) continue;
    let p = people.get(email);
    if (!p) people.set(email, (p = { email, status: memberStatus(r.what, o.optIn), tags: [] }));
    if (r.what === "subscribers") p.status = "subscribed";
    for (const tag of [AUDIENCE_INFO[r.what].tag, ...(o.pageTag ? [o.pageTag(r.pageId, r.what)] : [])]) if (!p.tags.includes(tag)) p.tags.push(tag);
    if (!p.merge) {
      const merge = nameMerge(r.name, o.nameFields);
      if (merge) p.merge = merge;
    }
  }
  return [...people.values()];
}

/**
 * A batch's operations. "add" makes each person a member (Mailchimp answers "Member Exists" for anyone already there,
 * and changes nothing about them). "tag" then adds the tags to everyone, which is how people already there get them;
 * is_syncing keeps tag automations from firing for that. They're separate batches because Mailchimp doesn't run a batch
 * in order, so a tag could come before its member.
 */
export async function batchOps(listId: string, people: BatchPerson[], phase: "add" | "tag"): Promise<{ method: "POST"; path: string; operation_id: string; body: string }[]> {
  const list = `/lists/${encodeURIComponent(listId)}`;
  if (phase === "add") {
    return people.map((p, i) => ({
      method: "POST",
      path: `${list}/members?skip_merge_validation=true`,
      operation_id: `add-${i}`,
      body: JSON.stringify({ email_address: p.email, status: p.status, tags: p.tags, ...(p.merge && { merge_fields: p.merge }) }),
    }));
  }
  return Promise.all(
    people.map(async (p, i) => ({
      method: "POST" as const,
      path: `${list}/members/${await subscriberHash(p.email)}/tags`,
      operation_id: `tag-${i}`,
      body: JSON.stringify({ tags: p.tags.map((name) => ({ name, status: "active" })), is_syncing: true }),
    })),
  );
}
