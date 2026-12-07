import { liveRedirect } from "../services/settings";
import { bookStoreName, withAffiliate } from "../../shared/books";
import { blocksForVisitors, blocksOnPage } from "../../shared/blocks";
import { isUpcoming, musicServiceById } from "../../shared/music";
import { shownVerification, verifiedLabel } from "../../shared/verify";
import { platformById } from "../../shared/platforms";
import { productPath } from "../../shared/selling";
import { publicTimes, timesEvents } from "../../shared/times";
import type { PageView } from "../services/pages";
import { withOrigin } from "../services/media";

/** A page's address: its own live domain (https://www.example.org) when it has one, else <origin>/<handle>. */
export const pageUrl = (page: Pick<PageView, "handle" | "domain">, origin: string) => (page.domain ? `https://${page.domain}` : `${origin}/${page.handle}`);
export const absoluteAvatar = (page: PageView, origin: string) => (page.avatarUrl ? withOrigin(page.avatarUrl, origin) : null);

export type PublicProfile = ReturnType<typeof publicProfile>;

/**
 * The public, machine-readable view of a page: only what a visitor could already see. Products are those the page
 * shows (ready to sell, while the store is on), with their price and their page, where buyers pay; never their files,
 * how many sold or anything about buyers.
 */
export function publicProfile(page: PageView, origin: string) {
  const visible = blocksOnPage(page.blocks);
  const productUrl = (slug: string) => `${origin}${productPath(page.handle, slug)}`;
  return {
    handle: page.handle,
    url: pageUrl(page, origin),
    name: page.displayName || page.handle,
    bio: page.bio,
    // The verified badge: stomp.to checked the owner also runs this profile or website (a code in its bio, or a meta tag).
    verified: (() => {
      const v = shownVerification(page.settings.verified, page.socials);
      return v ? { what: verifiedLabel(v), url: v.kind === "website" ? v.url : v.url.replace(/\/about$/, ""), checkedOn: new Date(v.at).toISOString().slice(0, 10) } : null;
    })(),
    avatar: absoluteAvatar(page, origin),
    socials: page.socials.map((s) => ({ platform: s.platform, name: platformById(s.platform).name, url: s.url })),
    // A locked link's address stays private: AI agents get the page, where a visitor can type the code.
    links: visible.flatMap((b) =>
      b.type === "link"
        ? [b.locked ? { title: `${b.title} (needs a code from ${page.displayName || page.handle})`, url: pageUrl(page, origin) } : { title: b.title, url: b.url }]
        : b.type === "music" && b.links[0]
          ? [{ title: `${b.title} by ${b.artist}${isUpcoming(b) ? ` (out ${b.releaseAt}; pre-save)` : ""}`, url: b.links[0].url }]
          : b.type === "app"
            ? [b.appStore && { title: `${b.title} on the App Store`, url: b.appStore }, b.googlePlay && { title: `${b.title} on Google Play`, url: b.googlePlay }].filter((l): l is { title: string; url: string } => !!l)
            : b.type === "feed"
              ? b.items.map((i) => ({ title: i.title, url: i.url }))
              : b.type === "book" && b.stores[0]
                ? [{ title: `${b.title}${b.author ? ` by ${b.author}` : ""}`, url: withAffiliate(b.stores[0].store, b.stores[0].url, b.isbn, page.settings.affiliates) }]
                : b.type === "product"
                  ? [{ title: b.title, url: productUrl(b.slug) }]
                  : [],
    ),
    blocks: visible.map((b) => {
      if (b.type === "link")
        return b.locked
          ? { type: b.type, title: b.title, locked: true as const, ...(b.spotlight && { spotlight: true }) }
          : {
              type: b.type,
              title: b.title,
              url: b.url,
              ...(b.spotlight && { spotlight: true }),
              // Some visitors are sent elsewhere: by country (ISO codes), device or first language.
              ...(b.rules.length && { personalized: b.rules.map((r) => ({ when: r.when, is: r.is, url: r.url, ...(r.title && { title: r.title }) })) }),
            };
      if (b.type === "header") return { type: b.type, text: b.text };
      if (b.type === "music") {
        const listen = b.links.map((l) => ({ service: musicServiceById(l.service)?.name ?? l.service, url: l.url }));
        // An upcoming release counts down on the page; its links (if any) are pre-save links.
        const upcoming = isUpcoming(b) ? { upcoming: true as const, releaseAt: b.releaseAt! } : {};
        return { type: b.type, kind: b.kind, title: b.title, artist: b.artist, listen, ...upcoming, ...(b.spotlight && { spotlight: true }) };
      }
      if (b.type === "posts") return { type: b.type, title: b.title, urls: b.urls };
      if (b.type === "faq") return { type: b.type, title: b.title, questions: b.items.map((i) => ({ question: i.q, answer: i.a })) };
      if (b.type === "gallery") return { type: b.type, title: b.title, images: b.images.map((i) => ({ url: withOrigin(i.url, origin), ...(i.alt && { alt: i.alt }) })) };
      if (b.type === "app") return { type: b.type, title: b.title, ...(b.appStore && { appStore: b.appStore }), ...(b.googlePlay && { googlePlay: b.googlePlay }) };
      if (b.type === "shop") {
        const products = b.items.map((i) => ({ title: i.title, url: i.url, price: i.price, ...(i.compareAt && { compareAt: i.compareAt }), ...(i.soldOut && { soldOut: true }) }));
        return { type: b.type, ...(b.title && { title: b.title }), store: b.store, name: b.name, products };
      }
      if (b.type === "contact") {
        // The owner put these on the page for anyone to save, so AI apps get them too.
        const c = b.card;
        return {
          type: b.type,
          name: c.name,
          ...(c.phone && { phone: c.phone }),
          ...(c.email && { email: c.email }),
          ...(c.company && { company: c.company }),
          ...(c.jobTitle && { jobTitle: c.jobTitle }),
          ...(c.website && { website: c.website }),
          ...(c.address && { address: c.address }),
          // Weekly times (service times, opening hours) in their own time zone, with day names and a summary.
          ...(c.times && { times: publicTimes(c.times) }),
          url: `${pageUrl(page, origin)}/contact.vcf`,
        };
      }
      if (b.type === "book") {
        const buy = b.stores.map((s) => ({ store: bookStoreName(s.store), url: withAffiliate(s.store, s.url, b.isbn, page.settings.affiliates) }));
        return { type: b.type, title: b.title, author: b.author, isbn: b.isbn, buy, ...(b.spotlight && { spotlight: true }) };
      }
      if (b.type === "feed") {
        const latest = b.items.map((i) => ({ title: i.title, url: i.url, ...(i.date && { published: new Date(i.date).toISOString() }) }));
        return { type: b.type, source: b.kind === "youtube" ? ("youtube" as const) : ("feed" as const), name: b.title || b.name, from: b.source, latest };
      }
      if (b.type === "product") {
        return {
          type: b.type,
          kind: b.kind,
          title: b.title,
          description: b.description,
          price: b.price,
          ...(b.compareAt && { compareAt: b.compareAt }),
          ...(b.soldOut && { soldOut: true as const }),
          ...(b.kind === "physical" && b.shipping && { shipping: b.shipping }),
          ...(b.images[0] && { image: withOrigin(b.images[0].url, origin) }),
          url: productUrl(b.slug),
        };
      }
      return { type: b.type, url: b.url };
    }),
    ...(page.settings.kit.on && { mediaKit: `${pageUrl(page, origin)}/kit` }),
    mcp: `${pageUrl(page, origin)}/mcp`,
    /** What a visitor's AI can do through the MCP server, besides reading. */
    actions: { subscribe: page.allowSubscribe, sendMessage: page.allowMessages, remindMe: visible.some((b) => b.type === "music" && isUpcoming(b)) },
    ...(page.settings.private && { private: true }),
    // While "send everyone to one link" is on, visitors land there instead of on the page.
    ...(!page.settings.private && liveRedirect(page.settings) && { redirectsTo: liveRedirect(page.settings) }),
    updatedAt: new Date(page.updatedAt).toISOString(),
  };
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const mdText = (s: string) => oneLine(s).replace(/([\\[\]])/g, "\\$1");

/**
 * What a private page shows to machines: its name and that it's private. No links, bio or actions.
 */
export function privateView(page: PageView): PageView {
  return { ...page, bio: "", socials: [], blocks: [], allowSubscribe: false, allowMessages: false, settings: { ...page.settings, verified: null } };
}

export function llmsTxt(page: PageView, origin: string): string {
  if (page.settings.private) return `# ${mdText(page.displayName || page.handle)} (@${page.handle})\n\nThis page is private. Its owner shares a passcode with the people who can see it.\n`;
  const p = publicProfile(page, origin);
  const lines = [`# ${mdText(p.name)} (@${p.handle})`, ""];
  if (p.bio) lines.push(`> ${oneLine(p.bio)}`, "");
  lines.push(`Link-in-bio page on stomp.to: ${p.url}`, "");
  if (p.verified) lines.push(`Verified: stomp.to checked on ${p.verified.checkedOn} that the owner of this page also runs ${mdText(p.verified.what)} (${p.verified.url}).`, "");
  if (p.socials.length) {
    lines.push("## Social profiles", "", ...p.socials.map((s) => `- ${s.name}: ${s.url}`), "");
  }
  if (p.blocks.length) {
    lines.push("## Links", "");
    for (const b of p.blocks) {
      if (b.type === "link") lines.push("url" in b ? `- [${mdText(b.title)}](${b.url})` : `- ${mdText(b.title)} (locked: needs a code from the owner, typed on the page)`);
      else if (b.type === "header") lines.push("", `### ${mdText(b.text)}`, "");
      else if (b.type === "app") lines.push(`- ${mdText(b.title)} (app): ${["appStore" in b && b.appStore && `[App Store](${b.appStore})`, "googlePlay" in b && b.googlePlay && `[Google Play](${b.googlePlay})`].filter(Boolean).join(", ")}`);
      else if (b.type === "posts") lines.push(`- ${b.title ? `${mdText(b.title)}: ` : "Posts: "}${b.urls.join(", ")}`);
      else if (b.type === "shop") {
        lines.push("", `### ${mdText(b.title || b.name)}`, "");
        for (const p of b.products) lines.push(`- [${mdText(p.title)}](${p.url}): ${p.price}${p.compareAt ? ` (was ${p.compareAt})` : ""}${p.soldOut ? ", sold out" : ""}`);
        lines.push("");
      }
      else if (b.type === "product") {
        // Like a shop's products: the price on its line, then what it is, from the description's first paragraph.
        lines.push(`- [${mdText(b.title)}](${b.url}): ${b.price}${b.compareAt ? ` (was ${b.compareAt})` : ""}${b.soldOut ? ", sold out" : ""}`);
        const about = oneLine(b.description.split(/\n\s*\n/)[0] ?? "");
        if (about) lines.push(`  ${mdText(clip(about, 300))}`);
      }
      else if (b.type === "contact") {
        lines.push(`- Contact card: [Save contact](${b.url})${[b.phone, b.email, b.website].filter(Boolean).map((v) => ` · ${v}`).join("")}`);
        if (b.address) lines.push(`  - Address: ${mdText(b.address)}`);
        if (b.times) lines.push(`  - ${mdText(b.times.title)} (${b.times.timeZoneName}, ${b.times.timeZone}): ${mdText(b.times.summary)}`);
      }
      else if (b.type === "faq") {
        lines.push("", `### ${b.title ? mdText(b.title) : "Questions"}`, "");
        for (const q of b.questions) lines.push(`- **${mdText(q.question)}** ${oneLine(q.answer)}`);
        lines.push("");
      } else if (b.type === "gallery") {
        lines.push(`- ${b.title ? `${mdText(b.title)}: ` : "Photos: "}${b.images.map((i) => (i.alt ? `[${mdText(i.alt)}](${i.url})` : i.url)).join(", ")}`);
      }
      else if (b.type === "book") {
        lines.push(`- Book: ${mdText(b.title)}${b.author ? ` by ${mdText(b.author)}` : ""} (ISBN ${b.isbn}). Get it at ${b.buy.map((s) => `[${s.store}](${s.url})`).join(", ")}`);
      }
      else if (b.type === "feed") {
        lines.push("", `### ${mdText(b.name || (b.source === "youtube" ? "Latest videos" : "Latest posts"))}`, "");
        for (const i of b.latest) lines.push(`- [${mdText(i.title)}](${i.url})${i.published ? ` (${i.published.slice(0, 10)})` : ""}`);
        lines.push("");
      }
      else if (b.type === "music") {
        const where = b.listen.map((l) => `[${l.service}](${l.url})`).join(", ");
        if ("upcoming" in b) lines.push(`- Upcoming ${b.kind === "album" ? "album" : "song"}: ${mdText(b.title)} by ${mdText(b.artist)}, out ${b.releaseAt}.${where ? ` Pre-save on ${where}.` : ""}`);
        else lines.push(`- ${b.kind === "album" ? "Album" : "Song"}: ${mdText(b.title)} by ${mdText(b.artist)}.${where ? ` Listen on ${where}` : " Out now."}`);
      }
      else lines.push(`- Embedded media: ${b.url}`);
    }
    lines.push("");
  }
  if (p.mediaKit) lines.push("## Work with me", "", `- Media kit (audience, partners, rates, contact): ${p.mediaKit} (PDF: ${p.mediaKit}.pdf)`, "");
  lines.push("## For AI agents", "", `- MCP server (streamable HTTP, no auth): ${p.mcp}`, `- JSON: ${p.url}/profile.json`);
  if (p.actions.subscribe) lines.push(`- Subscribe to ${mdText(p.name)}'s updates: MCP tool \`subscribe\` (the person confirms by email)`);
  if (p.actions.remindMe) lines.push(`- Get one email when an upcoming release is out: MCP tool \`remind_me\``);
  if (p.actions.sendMessage) lines.push(`- Message ${mdText(p.name)}: MCP tool \`send_message\` (relayed by email; they can reply)`);
  if (p.blocks.some((b) => b.type === "product")) lines.push("- Buy something: MCP tool `buy` gives the product's page, where the buyer picks options and pays on Stripe (an AI never pays)");
  lines.push("");
  return lines.join("\n");
}

/** True when a page has something to show; empty pages are kept out of search results and the sitemap. */
export const isIndexable = (page: PageView) => page.socials.length > 0 || blocksForVisitors(page.blocks).length > 0;

const clip = (text: string, max = 160) => {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 40)).replace(/[\s,·:;.-]+$/, "")}…`;
};

/** A search-result description: the bio, then the first few link titles if they fit, at most 160 characters. */
export function profileDescription(page: PageView): string {
  const name = page.displayName || page.handle;
  const bio = oneLine(page.bio);
  const titles = blocksForVisitors(page.blocks)
    .flatMap((b) => (b.type === "link" || b.type === "music" ? [b.title] : []))
    .slice(0, 4);
  const links = titles.length ? `Links from ${name}: ${titles.join(", ")}` : `${name}'s links on stomp.to`;
  if (!bio) return clip(links);
  const both = `${bio} · ${links}`;
  return both.length <= 160 ? both : clip(bio);
}

/**
 * schema.org nodes for a profile: the ProfilePage and the person (or brand) it is about. `now` dates the next
 * weekly times; profiles are rendered on every request (max-age=0), so it's the time of the visit.
 */
export function profileGraph(page: PageView, origin: string, now = new Date()): Record<string, unknown>[] {
  const p = publicProfile(page, origin);
  return [
    {
      "@type": "ProfilePage",
      "@id": `${p.url}#webpage`,
      url: p.url,
      name: `${p.name} (@${p.handle})`,
      description: profileDescription(page),
      dateModified: p.updatedAt,
      inLanguage: "en",
      isPartOf: { "@type": "WebSite", "@id": `${origin}/#website`, name: "stomp.to", url: `${origin}/` },
      relatedLink: p.links.map((l) => l.url),
      mainEntity: {
        "@type": "Person",
        "@id": `${p.url}#person`,
        name: p.name,
        alternateName: `@${p.handle}`,
        ...(p.bio && { description: p.bio }),
        ...(p.avatar && { image: p.avatar }),
        url: p.url,
        sameAs: p.socials.map((s) => s.url),
      },
    },
    // FAQ blocks become an FAQPage, so search engines and AI answers can quote them.
    ...faqGraph(p),
    // Weekly times on the contact card become Events with a weekly Schedule, held where the card's address is.
    ...timesGraph(page, p.url, now),
  ];
}

/**
 * The contact card's weekly times as schema.org Events at one Place node (the card's address, named after the
 * card), organized by the page's person. Each has a weekly Schedule in the card's time zone and a startDate,
 * its next time after `now`. Search engines need a place for an Event, so a card with no address gets none
 * here; its times are still on the page, in profile.json, llms.txt and the visitor MCP.
 */
function timesGraph(page: PageView, url: string, now: Date): Record<string, unknown>[] {
  const card = blocksForVisitors(page.blocks).find((b) => b.type === "contact");
  if (!card || card.type !== "contact") return [];
  const c = card.card;
  if (!c.times || !c.address) return [];
  const place = { "@type": "Place", "@id": `${url}#place`, name: c.name, address: c.address, ...(c.phone && { telephone: c.phone }) };
  return [place, ...timesEvents(c.times, { idPrefix: `${url}#times`, url, location: { "@id": place["@id"] }, organizer: { "@id": `${url}#person` }, now })];
}

function faqGraph(p: ReturnType<typeof publicProfile>): Record<string, unknown>[] {
  const questions = p.blocks.flatMap((b) => (b.type === "faq" ? b.questions : []));
  if (questions.length === 0) return [];
  return [
    {
      "@type": "FAQPage",
      "@id": `${p.url}#faq`,
      isPartOf: { "@id": `${p.url}#webpage` },
      mainEntity: questions.map((q) => ({ "@type": "Question", name: q.question, acceptedAnswer: { "@type": "Answer", text: q.answer } })),
    },
  ];
}
