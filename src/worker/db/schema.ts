import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  createdAt: integer("created_at").notNull(),
  /** True when the owner turned off the Monday summary email. */
  digestOptOut: integer("digest_opt_out", { mode: "boolean" }).notNull().default(false),
  /** Random token in the summary email's unsubscribe link; set when the first summary is sent. */
  digestToken: text("digest_token"),
});

/**
 * Getting-started emails (services/startEmails.ts) to people who signed up but haven't put anything on a page yet:
 * how many each one got, and their one-click opt-out (the token in the email's unsubscribe link).
 */
export const startEmails = sqliteTable("start_emails", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  sent: integer("sent").notNull().default(0),
  lastSentAt: integer("last_sent_at"),
  optedOut: integer("opted_out", { mode: "boolean" }).notNull().default(false),
  token: text("token").notNull(),
});

/**
 * Every email stomp.to sends (services/emailLog.ts), kept 90 days for /admin: what kind, who to, the subject and
 * when. Tracked emails (getting-started and Monday summaries) also count opens (a 1px image) and clicks (the button
 * goes through /mail/c/<id>), and a getting-started email is credited when its reader starts their page.
 */
export const emailLog = sqliteTable(
  "email_log",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    to: text("to_address").notNull(),
    subject: text("subject").notNull(),
    sentAt: integer("sent_at").notNull(),
    tracked: integer("tracked", { mode: "boolean" }).notNull().default(false),
    opens: integer("opens").notNull().default(0),
    openedAt: integer("opened_at"),
    clicks: integer("clicks").notNull().default(0),
    clickedAt: integer("clicked_at"),
    convertedAt: integer("converted_at"),
  },
  (t) => [index("email_log_sent_idx").on(t.sentAt), index("email_log_user_idx").on(t.userId, t.sentAt)],
);

export const sessions = sqliteTable(
  "sessions",
  {
    /** SHA-256 hex of the cookie token; the raw token is never stored. */
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const loginTokens = sqliteTable(
  "login_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    email: text("email").notNull(),
    next: text("next"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    usedAt: integer("used_at"),
  },
  (t) => [index("login_tokens_email_idx").on(t.email, t.createdAt)],
);

/** A page and its owner. One account can own several (up to MAX_OWNED_PAGES, services/members.ts); before migration 0009 only one. */
export const pages = sqliteTable(
  "pages",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    handle: text("handle").notNull().unique(),
    displayName: text("display_name").notNull().default(""),
    bio: text("bio").notNull().default(""),
    avatarKey: text("avatar_key"),
    themeJson: text("theme_json").notNull(),
    showBadge: integer("show_badge", { mode: "boolean" }).notNull().default(true),
    /** Visitors (and their AI) may subscribe to updates by email. */
    allowSubscribe: integer("allow_subscribe", { mode: "boolean" }).notNull().default(true),
    /** Visitors (and their AI) may send the owner a message, relayed by email. */
    allowMessages: integer("allow_messages", { mode: "boolean" }).notNull().default(true),
    /** Unused since 2026-11-24: stomp.to is PG-13, so there are no 18+ pages. Kept to avoid a migration. */
    sensitive: integer("sensitive", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("pages_user_idx").on(t.userId)],
);

/**
 * Page-wide settings that most pages never use (redirect, passcode, search and sharing, UTM tags), kept
 * apart from pages as one JSON document per page. Added in migration 0003; until it's applied the app
 * reads defaults and hides these settings.
 */
export const pageSettings = sqliteTable("page_settings", {
  pageId: text("page_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  settingsJson: text("settings_json").notNull().default("{}"),
  updatedAt: integer("updated_at").notNull(),
});

export const socials = sqliteTable(
  "socials",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    platform: text("platform").notNull(),
    url: text("url").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [index("socials_page_idx").on(t.pageId, t.position)],
);

export const blocks = sqliteTable(
  "blocks",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    type: text("type", { enum: ["link", "header", "embed", "music", "posts", "faq", "gallery", "app", "feed", "book", "contact", "shop", "product"] }).notNull(),
    position: integer("position").notNull(),
    visible: integer("visible", { mode: "boolean" }).notNull().default(true),
    dataJson: text("data_json").notNull(),
  },
  (t) => [index("blocks_page_idx").on(t.pageId, t.position)],
);

export const dailyStats = sqliteTable(
  "daily_stats",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    /** UTC day, "YYYY-MM-DD". */
    day: text("day").notNull(),
    /** "" for page views. */
    blockId: text("block_id").notNull().default(""),
    /** ISO country code from Cloudflare, or "". */
    country: text("country").notNull().default(""),
    views: integer("views").notNull().default(0),
    clicks: integer("clicks").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.day, t.blockId, t.country] })],
);

/** People who asked for updates from a page. Double opt-in: "pending" until they click the emailed link. */
export const subscribers = sqliteTable(
  "subscribers",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    status: text("status", { enum: ["pending", "confirmed"] }).notNull(),
    /** SHA-256 hex of the token in the confirm and remove links. */
    tokenHash: text("token_hash").notNull().unique(),
    via: text("via", { enum: ["web", "mcp"] }).notNull(),
    createdAt: integer("created_at").notNull(),
    confirmedAt: integer("confirmed_at"),
  },
  (t) => [uniqueIndex("subscribers_page_email_idx").on(t.pageId, t.email)],
);

/**
 * A phone number a subscriber chose to add, with the exact consent text they agreed to (TCPA). stomp.to
 * never sends texts; the page owner gets the numbers in their export.
 */
export const subscriberPhones = sqliteTable("subscriber_phones", {
  subscriberId: text("subscriber_id")
    .primaryKey()
    .references(() => subscribers.id, { onDelete: "cascade" }),
  pageId: text("page_id")
    .notNull()
    .references(() => pages.id, { onDelete: "cascade" }),
  /** E.164, like +15035550123. */
  phone: text("phone").notNull(),
  consentText: text("consent_text").notNull(),
  consentedAt: integer("consented_at").notNull(),
});

/**
 * Where a page sends new confirmed subscribers: a newsletter tool or a webhook. API keys and webhook
 * secrets are encrypted (AES-GCM, key in the INTEGRATIONS_KEY secret); everything else is plain.
 */
export const connections = sqliteTable(
  "connections",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["mailchimp", "kit", "beehiiv", "klaviyo", "flodesk", "webhook", "sheets"] }).notNull(),
    /** What it sends to, in words: "Mailchimp: Fans", "Google Sheets". */
    label: text("label").notNull(),
    /** Not secret: list, publication, tag or segment ids, the webhook URL. */
    settingsJson: text("settings_json").notNull(),
    secretEnc: text("secret_enc").notNull(),
    lastOkAt: integer("last_ok_at"),
    lastError: text("last_error"),
    lastErrorAt: integer("last_error_at"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("connections_page_idx").on(t.pageId)],
);

/** Deliveries still to make (new, or retried with backoff by the hourly cron). */
export const connectionJobs = sqliteTable(
  "connection_jobs",
  {
    id: text("id").primaryKey(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    pageId: text("page_id").notNull(),
    email: text("email").notNull(),
    phone: text("phone"),
    attempts: integer("attempts").notNull().default(0),
    nextAt: integer("next_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("connection_jobs_next_idx").on(t.nextAt)],
);

/**
 * A Mailchimp connection that covers several pages: every page its maker can admin ("all"), or chosen ones ("pages",
 * in connection_pages). Which pages it covers is worked out live from the maker's rights (services/connections.ts).
 * connections.page_id is only where it's stored. No foreign key on user_id: a deleted account just covers nothing.
 */
export const accountConnections = sqliteTable(
  "account_connections",
  {
    connectionId: text("connection_id")
      .primaryKey()
      .references(() => connections.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    scope: text("scope", { enum: ["all", "pages"] }).notNull(),
    /** Made in a passkey session, so it may cover pages that require passkeys. */
    madeWithPasskey: integer("made_with_passkey", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("account_connections_user_idx").on(t.userId)],
);

/** The pages an account-wide connection was given ("pages"), or was taken off by another admin ("all", excluded). */
export const connectionPages = sqliteTable(
  "connection_pages",
  {
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    excluded: integer("excluded", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.pageId] }), index("connection_pages_page_idx").on(t.pageId)],
);

/**
 * What a connection job sends: a subscriber, a swap, a contact or a message sender, with their name. Written with its
 * job in one batch, and gone with it. A job without a row here was queued before this table existed, when every job was
 * a subscriber, and is sent as one.
 */
export const connectionJobMeta = sqliteTable("connection_job_meta", {
  jobId: text("job_id")
    .primaryKey()
    .references(() => connectionJobs.id, { onDelete: "cascade" }),
  what: text("what", { enum: ["subscribers", "swaps", "contacts", "messages"] }).notNull(),
  name: text("name"),
});

/**
 * "Send everyone so far" on a Mailchimp connection: one run, in chunks, each a batch that adds members and then one that
 * tags them (services/backfill.ts). At most one run is going per connection (the partial unique index).
 */
export const connectionBackfills = sqliteTable(
  "connection_backfills",
  {
    id: text("id").primaryKey(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["running", "done", "failed"] }).notNull(),
    /** Which batch of the chunk is out or next: adding members, then tagging them. */
    phase: text("phase", { enum: ["add", "tag"] }).notNull().default("add"),
    batchId: text("batch_id"),
    batchAt: integer("batch_at"),
    /**
     * The pages it sends from, in order, and the kinds, as they were when it started (a kind the owner stops sending is
     * skipped from then on), and whether Mailchimp asks people first, as it was when it started.
     */
    pagesJson: text("pages_json").notNull(),
    sends: text("sends").notNull(),
    optIn: integer("opt_in", { mode: "boolean" }).notNull().default(false),
    /** Where the chunk being sent starts, and where the next one does. */
    cursorJson: text("cursor_json").notNull(),
    nextCursorJson: text("next_cursor_json"),
    chunkRows: integer("chunk_rows").notNull().default(0),
    chunkOps: integer("chunk_ops").notNull().default(0),
    chunkErrors: integer("chunk_errors").notNull().default(0),
    total: integer("total").notNull().default(0),
    done: integer("done").notNull().default(0),
    added: integer("added").notNull().default(0),
    existing: integer("existing").notNull().default(0),
    refused: integer("refused").notNull().default(0),
    tries: integer("tries").notNull().default(0),
    error: text("error"),
    startedBy: text("started_by").notNull(),
    startedAt: integer("started_at").notNull(),
    checkedAt: integer("checked_at"),
    finishedAt: integer("finished_at"),
  },
  (t) => [
    index("connection_backfills_connection_idx").on(t.connectionId, t.startedAt),
    uniqueIndex("connection_backfills_running_idx").on(t.connectionId).where(sql`status = 'running'`),
  ],
);

/**
 * Where a page sends its events as signed webhooks (services/webhooks.ts), apart from connections: these get every
 * event they ask for, in the WebhookPayload envelope (src/shared/webhooks.ts). The signing secret is encrypted like a
 * connection's (INTEGRATIONS_KEY).
 */
export const webhookEndpoints = sqliteTable(
  "webhook_endpoints",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    /** The events it gets: a JSON array of WebhookEvent. */
    eventsJson: text("events_json").notNull(),
    /** The payload format it was made with (WEBHOOK_FORMAT then). */
    format: integer("format").notNull().default(1),
    secretEnc: text("secret_enc").notNull(),
    /** Who added it: its deliveries are charged to their agency's pool once there are agencies (plans.ts deliveryBucket). */
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at").notNull(),
    /** Failed deliveries in a row; WEBHOOK_PAUSE_AFTER pauses it. */
    failures: integer("failures").notNull().default(0),
    pausedAt: integer("paused_at"),
    lastOkAt: integer("last_ok_at"),
    lastError: text("last_error"),
    lastErrorAt: integer("last_error_at"),
  },
  (t) => [index("webhook_endpoints_page_idx").on(t.pageId)],
);

/**
 * One event for one endpoint: the queue (pending and held rows, sent when next_at comes) and the delivery log (sent and
 * failed rows, kept WEBHOOK_LOG_DAYS, at most WEBHOOK_LOG_SIZE per endpoint). event_id is the same on every endpoint.
 */
export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    endpointId: text("endpoint_id")
      .notNull()
      .references(() => webhookEndpoints.id, { onDelete: "cascade" }),
    pageId: text("page_id").notNull(),
    eventId: text("event_id").notNull(),
    event: text("event").notNull(),
    payloadJson: text("payload_json").notNull(),
    /** held: over the day's limit, waiting for midnight UTC. */
    status: text("status", { enum: ["pending", "held", "sent", "failed"] }).notNull(),
    /** Tries that failed. */
    attempts: integer("attempts").notNull().default(0),
    nextAt: integer("next_at").notNull(),
    firstTryAt: integer("first_try_at"),
    lastTryAt: integer("last_try_at"),
    statusCode: integer("status_code"),
    error: text("error"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("webhook_deliveries_due_idx").on(t.status, t.nextAt),
    index("webhook_deliveries_endpoint_idx").on(t.endpointId, t.createdAt),
    index("webhook_deliveries_page_idx").on(t.pageId, t.event, t.createdAt),
  ],
);

/** People who help manage a page besides its owner: editors (content and look) and admins (also settings, subscribers and people). */
export const pageMembers = sqliteTable(
  "page_members",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["editor", "admin"] }).notNull(),
    addedBy: text("added_by").notNull(),
    addedAt: integer("added_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.userId] }), index("page_members_user_idx").on(t.userId)],
);

/** Invitations by email; accepted by signing in with that address. Role "owner" is a handover: the page changes hands. */
export const pageInvites = sqliteTable(
  "page_invites",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role", { enum: ["editor", "admin", "owner"] }).notNull(),
    /** SHA-256 hex of the token in the invite link. */
    tokenHash: text("token_hash").notNull().unique(),
    invitedBy: text("invited_by").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("page_invites_page_idx").on(t.pageId)],
);

/** Who changed what on a page, newest kept for 90 days. */
export const pageActivity = sqliteTable(
  "page_activity",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    action: text("action").notNull(),
    at: integer("at").notNull(),
  },
  (t) => [index("page_activity_page_idx").on(t.pageId, t.at)],
);

/**
 * Fans who asked for one email when an upcoming release comes out (a music button with a release date).
 * Each row is deleted once its email is sent; the block keeps only the count.
 */
export const releaseReminders = sqliteTable(
  "release_reminders",
  {
    blockId: text("block_id")
      .notNull()
      .references(() => blocks.id, { onDelete: "cascade" }),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    via: text("via", { enum: ["web", "mcp"] }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.blockId, t.email] }), index("release_reminders_page_idx").on(t.pageId)],
);

/** Messages visitors sent to a page owner. Emailed to the owner; kept so their AI can read them too. */
export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    fromName: text("from_name").notNull(),
    fromEmail: text("from_email").notNull(),
    body: text("body").notNull(),
    via: text("via", { enum: ["web", "mcp"] }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("messages_page_idx").on(t.pageId, t.createdAt)],
);

/**
 * The people a page owner met (services/contacts.ts): visitors who swapped contacts, cards and codes the owner scanned,
 * people they added by hand, from a message or through their AI. They belong to the page (its helpers see them, as
 * with messages), stay until deleted, and go with the page. source_detail is where one came from, like a scanned link.
 */
export const contacts = sqliteTable(
  "contacts",
  {
    id: text("id").primaryKey(),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    email: text("email"),
    phone: text("phone"),
    company: text("company"),
    jobTitle: text("job_title"),
    website: text("website"),
    note: text("note"),
    tag: text("tag"),
    source: text("source", { enum: ["swap", "scan", "manual", "message", "mcp"] }).notNull(),
    sourceDetail: text("source_detail"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("contacts_page_idx").on(t.pageId, t.createdAt)],
);

/** Abuse reports about a page, from the report link on every profile. */
export const reports = sqliteTable("reports", {
  id: text("id").primaryKey(),
  handle: text("handle").notNull(),
  reason: text("reason").notNull(),
  details: text("details").notNull().default(""),
  contact: text("contact").notNull().default(""),
  createdAt: integer("created_at").notNull(),
});

/** The AI-written weekly summary of a page's stats, one per page per week (weekStart = Monday, "YYYY-MM-DD"). */
export const weeklySummaries = sqliteTable(
  "weekly_summaries",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    weekStart: text("week_start").notNull(),
    text: text("text").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.weekStart] })],
);

/** Daily counters for capped features, such as AI page builds per user and in total. */
export const usageCounters = sqliteTable(
  "usage_counters",
  {
    key: text("key").notNull(),
    /** UTC day, "YYYY-MM-DD". */
    day: text("day").notNull(),
    count: integer("count").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.key, t.day] })],
);

// --- Store ---------------------------------------------------------------------------------------------
// Sellers connect their own Stripe account and buyers pay on Stripe Checkout; stomp.to never holds money.
// Buyers keep what they paid for, so orders, order files and downloads do NOT cascade from pages or blocks
// (page_id and block_id on orders are nullable, with no foreign key, and survive a deleted page or product).

/** A page's connected Stripe account (the seller's own, Accounts v1). */
export const stripeAccounts = sqliteTable("stripe_accounts", {
  pageId: text("page_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  accountId: text("account_id").notNull(),
  /** Card payments are active, so paid products can show. */
  canSell: integer("can_sell", { mode: "boolean" }).notNull().default(false),
  detailsSubmitted: integer("details_submitted", { mode: "boolean" }).notNull().default(false),
  updatedAt: integer("updated_at").notNull(),
});

/** One paid checkout. Kept after the seller deletes the product or the page (see keepUntil). */
export const orders = sqliteTable(
  "orders",
  {
    id: text("id").primaryKey(),
    /** The page and product block it was sold from. No foreign keys: both can be deleted and the order stays. */
    pageId: text("page_id"),
    blockId: text("block_id"),
    /** The product the buyer also took as the order bump, if any (no foreign key either). */
    bumpBlockId: text("bump_block_id"),
    /** The seller's Stripe account (acct_...), kept here because stripe_accounts goes with the page: refunds, disputes and evidence for old orders still need it. */
    stripeAccountId: text("stripe_account_id").notNull(),
    /** What was bought, frozen at checkout: title, price, options, the refund policy shown. */
    productJson: text("product_json").notNull(),
    buyerEmail: text("buyer_email").notNull(),
    amountCents: integer("amount_cents").notNull(),
    /** The site's fee (PLATFORM_FEE_PERCENT, taken as the application fee), in cents. */
    feeCents: integer("fee_cents").notNull().default(0),
    currency: text("currency").notNull().default("usd"),
    /**
     * open: the buyer is on Stripe's checkout page (services/checkout.ts). An open order holds its product's quantity
     * for CHECKOUT_HOLD_MS, then counts for nothing but still keeps the product from being deleted outright.
     * paid: downloads work. failed: a delayed payment (a bank debit) didn't go through. refunded (in full), disputed
     * (a chargeback is open) and lost (the seller lost it): downloads stop (services/orders.ts).
     */
    status: text("status", { enum: ["open", "paid", "failed", "refunded", "disputed", "lost"] }).notNull().default("paid"),
    billingState: text("billing_state"),
    shippingState: text("shipping_state"),
    shippingJson: text("shipping_json"),
    acceptedPolicy: text("accepted_policy"),
    acceptedAt: integer("accepted_at"),
    checkoutSessionId: text("checkout_session_id").notNull(),
    paymentIntentId: text("payment_intent_id"),
    chargeId: text("charge_id"),
    /** The secret in the buyer's download link. */
    token: text("token").notNull(),
    /** When the seller marked it shipped (physical products), with an email to the buyer. */
    shippedAt: integer("shipped_at"),
    /** When the delivery email went to the buyer (services/orderMail.ts sendDelivery). Null until it has. */
    deliveredAt: integer("delivered_at"),
    /**
     * When a sender last started the delivery email: two senders at once send it once, and the hourly sweep tries one
     * that failed or didn't finish again, less often as the order ages (services/orderMail.ts RETRY_DUE).
     */
    deliveryTriedAt: integer("delivery_tried_at"),
    createdAt: integer("created_at").notNull(),
    /** Buyers keep downloads until then once the seller or their account is gone (12 months). Null while the page is live. */
    keepUntil: integer("keep_until"),
  },
  (t) => [
    uniqueIndex("orders_session_idx").on(t.checkoutSessionId),
    uniqueIndex("orders_token_idx").on(t.token),
    index("orders_page_idx").on(t.pageId, t.createdAt),
    index("orders_intent_idx").on(t.paymentIntentId),
    index("orders_buyer_idx").on(t.buyerEmail),
    index("orders_account_idx").on(t.stripeAccountId),
    // A product that sold, as itself or as someone's order bump, is kept for its buyers (services/products.ts).
    index("orders_block_idx").on(t.blockId),
    index("orders_bump_idx").on(t.bumpBlockId),
  ],
);

/** The files an order can download, as they were when it was paid. File bytes live in the private bucket. */
export const orderFiles = sqliteTable(
  "order_files",
  {
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    /** The product file's id (stable across versions): download links are /d/<token>/<fileId>. */
    fileId: text("file_id").notNull().default(""),
    fileKey: text("file_key").notNull(),
    name: text("name").notNull(),
    size: integer("size").notNull(),
  },
  (t) => [primaryKey({ columns: [t.orderId, t.fileKey] })],
);

/** Each time a buyer downloads a file: when, from where, with what. */
export const downloads = sqliteTable(
  "downloads",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    fileKey: text("file_key").notNull(),
    at: integer("at").notNull(),
    ip: text("ip").notNull().default(""),
    userAgent: text("user_agent").notNull().default(""),
  },
  (t) => [index("downloads_order_idx").on(t.orderId, t.at)],
);

/** A seller's discount code for their products. A percent or a fixed amount in cents, never both. */
export const discountCodes = sqliteTable(
  "discount_codes",
  {
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    percent: integer("percent"),
    cents: integer("cents"),
    endsAt: integer("ends_at"),
    maxUses: integer("max_uses"),
    uses: integer("uses").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.code] })],
);

/** A page's paid Pro plan (Stripe Billing on stomp.to's own account). */
export const proPlans = sqliteTable("pro_plans", {
  pageId: text("page_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  customerId: text("customer_id").notNull(),
  subscriptionId: text("subscription_id"),
  /** Stripe's subscription status: Pro is on while it's active or trialing and the period hasn't ended (3 days' grace: proOn in billing/stripe). */
  status: text("status").notNull(),
  /** Milliseconds, like every time in this database (Stripe sends seconds). */
  currentPeriodEnd: integer("current_period_end"),
  /** Cancelled in Stripe's portal: Pro stays on until the period ends, then Stripe ends the subscription. */
  cancelAtPeriodEnd: integer("cancel_at_period_end", { mode: "boolean" }).notNull().default(false),
});

/**
 * An account's own plan (Agency): one per person, kept in step with Stripe by platform billing (billing/stripe/agency.ts),
 * the only code that reads it. Migration 0016; before it, no one has Agency.
 */
export const accountPlans = sqliteTable(
  "account_plans",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    plan: text("plan", { enum: ["agency"] }).notNull(),
    customerId: text("customer_id").notNull(),
    subscriptionId: text("subscription_id"),
    /** Stripe's subscription status: Agency is on by Pro's rule (active or trialing, period not over, 3 days' grace). */
    status: text("status").notNull(),
    /** Milliseconds. */
    currentPeriodEnd: integer("current_period_end"),
    cancelAtPeriodEnd: integer("cancel_at_period_end", { mode: "boolean" }).notNull().default(false),
    /** Client pages on the bill: the subscription's quantity, set by the daily job (services/agency.ts). */
    billedClients: integer("billed_clients").notNull().default(1),
    /** Client pages this account may have; null: AGENCY_MAX_CLIENTS. Raised by hand for a big agency. */
    maxClients: integer("max_clients"),
  },
  (t) => [index("account_plans_subscription_idx").on(t.subscriptionId)],
);

/**
 * Agency staff: people with an Agency account's role on every client page it runs (owner → admin), worked out live
 * from these rows (services/staff.ts), never copied onto pages. Removing a row takes effect everywhere at once.
 */
export const agencyStaff = sqliteTable(
  "agency_staff",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    staffUserId: text("staff_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    addedAt: integer("added_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.staffUserId] }), index("agency_staff_user_idx").on(t.staffUserId)],
);

/** Invitations to join an account's staff, by email; accepted at /invite by signing in with that address. */
export const agencyInvites = sqliteTable(
  "agency_invites",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    /** SHA-256 hex of the token in the invite link. */
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("agency_invites_account_idx").on(t.accountId)],
);

/** A page's store settings: its refund policy (shown on every product and bought into) and Stripe Tax. */
export const storeSettings = sqliteTable("store_settings", {
  pageId: text("page_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  refundPolicy: text("refund_policy", { enum: ["final", "14days", "custom"] }).notNull().default("final"),
  /** The seller's own policy, used when refundPolicy is "custom" (up to 500 characters). */
  refundText: text("refund_text").notNull().default(""),
  /** "Charge sales tax": Stripe Tax on this page's checkouts. */
  chargeTax: integer("charge_tax", { mode: "boolean" }).notNull().default(false),
  updatedAt: integer("updated_at").notNull(),
});

/** Sign-in codes for the purchases library: emailed to the buyer, stored hashed (salted with the email). */
export const purchaseCodes = sqliteTable(
  "purchase_codes",
  {
    email: text("email").notNull(),
    codeHash: text("code_hash").notNull(),
    expiresAt: integer("expires_at").notNull(),
    /** Wrong (or right) codes entered while this one was live; at 5 it's dead. */
    tries: integer("tries").notNull().default(0),
    /** When it was sent: an email gets 3 an hour. */
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.email, t.codeHash] })],
);

/** A buyer signed in to the purchases library (24 hours): the cookie holds the token, this table its hash. */
export const purchaseSessions = sqliteTable("purchase_sessions", {
  tokenHash: text("token_hash").primaryKey(),
  email: text("email").notNull(),
  expiresAt: integer("expires_at").notNull(),
});

/** Sales and money per US state per day, for the weekly sales-tax watch. */
export const stateTotals = sqliteTable(
  "state_totals",
  {
    state: text("state").notNull(),
    /** UTC day, "YYYY-MM-DD". */
    day: text("day").notNull(),
    count: integer("count").notNull().default(0),
    cents: integer("cents").notNull().default(0),
  },
  (t) => [uniqueIndex("state_totals_idx").on(t.state, t.day)],
);

// --- Sign-in: codes, passkeys and Google (migration 0010) -----------------------------------------
// New tables only: until the migration runs, sign-in by link keeps working and these features say they're almost ready.

/**
 * The six-digit code sent with each sign-in link, for finishing on another device or in an app's browser. Only a hash
 * is kept (salted with the link's token hash); it expires with the link, works once, and dies after 5 wrong tries.
 */
export const loginCodes = sqliteTable(
  "login_codes",
  {
    tokenHash: text("token_hash")
      .primaryKey()
      .references(() => loginTokens.tokenHash, { onDelete: "cascade" }),
    email: text("email").notNull(),
    codeHash: text("code_hash").notNull(),
    tries: integer("tries").notNull().default(0),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("login_codes_email_idx").on(t.email, t.expiresAt)],
);

/** Passkeys (WebAuthn credentials). They belong to a person, not a page. */
export const passkeys = sqliteTable(
  "passkeys",
  {
    /** The credential id, base64url. */
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The COSE public key, base64url. */
    publicKey: text("public_key").notNull(),
    /** The signature counter the authenticator reported last (0 for passkeys that don't count). */
    counter: integer("counter").notNull().default(0),
    /** How the browser can reach it (JSON array, e.g. ["internal","hybrid"]). */
    transports: text("transports"),
    /** Shown in Account: the password manager or device it was made on. */
    name: text("name").notNull(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
  },
  (t) => [index("passkeys_user_idx").on(t.userId)],
);

/** A passkey ceremony's challenge: short-lived and used once. Registration challenges belong to the signed-in person. */
export const passkeyChallenges = sqliteTable("passkey_challenges", {
  id: text("id").primaryKey(),
  challenge: text("challenge").notNull(),
  purpose: text("purpose", { enum: ["register", "login"] }).notNull(),
  userId: text("user_id"),
  expiresAt: integer("expires_at").notNull(),
});

/** Sessions that were signed in with a passkey (what "Require passkeys" on a page asks for). */
export const passkeySessions = sqliteTable("passkey_sessions", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => sessions.id, { onDelete: "cascade" }),
  passkeyId: text("passkey_id")
    .notNull()
    .references(() => passkeys.id, { onDelete: "cascade" }),
  createdAt: integer("created_at").notNull(),
});

/** Sign-in accounts at other providers ("google" and its stable subject id), linked to a person by verified email. */
export const userIdentities = sqliteTable(
  "user_identities",
  {
    provider: text("provider").notNull(),
    subject: text("subject").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.subject] }), index("user_identities_user_idx").on(t.userId)],
);

/**
 * A page's sign-in rules, apart from page_settings' JSON so a settings save running at the same moment can't drop them.
 * No row (or no table yet) means off.
 */
export const pageSecurity = sqliteTable("page_security", {
  pageId: text("page_id")
    .primaryKey()
    .references(() => pages.id, { onDelete: "cascade" }),
  /** "Require passkeys for everyone who manages this page." */
  requirePasskey: integer("require_passkey", { mode: "boolean" }).notNull().default(false),
  changedBy: text("changed_by").notNull(),
  changedAt: integer("changed_at").notNull(),
});

/**
 * API keys (services/apiKeys.ts): a person's keys for the REST API, each read-only or read and write, for chosen pages
 * (api_key_pages) or every page they manage (all_pages). Only the SHA-256 of a key is kept; it's shown once. passkey_id
 * is the passkey of the sign-in that made it: pages that require passkeys are reached only while that passkey is saved.
 */
export const apiKeys = sqliteTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The key's last 4 characters, to tell keys apart. */
    hint: text("hint").notNull(),
    /** SHA-256 hex of the key. */
    hash: text("hash").notNull().unique(),
    access: text("access", { enum: ["read", "write"] }).notNull(),
    allPages: integer("all_pages", { mode: "boolean" }).notNull().default(false),
    passkeyId: text("passkey_id"),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
  },
  (t) => [index("api_keys_user_idx").on(t.userId)],
);

/** The pages a key made for chosen pages reaches. Deleting a page takes it off its keys; the keys stay. */
export const apiKeyPages = sqliteTable(
  "api_key_pages",
  {
    keyId: text("key_id")
      .notNull()
      .references(() => apiKeys.id, { onDelete: "cascade" }),
    pageId: text("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.keyId, t.pageId] }), index("api_key_pages_page_idx").on(t.pageId)],
);

/**
 * Idempotency-Key on REST API writes (services/idempotency.ts): one row per person and key (id is a hash of both), the
 * request it was used for (fingerprint: a hash of the method, path and body), and its answer once there is one. Kept
 * 24 hours.
 */
export const apiIdempotency = sqliteTable(
  "api_idempotency",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    /** The answer's status, or null while the request runs. */
    status: integer("status"),
    body: text("body"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("api_idempotency_created_idx").on(t.createdAt)],
);

/**
 * Webhook endpoints an app made through the REST API with an OAuth grant (services/connectedApps.ts): the app, as it
 * registered, and the person it acted for. Disconnecting the app in Settings → Connected apps removes them.
 */
export const webhookEndpointApps = sqliteTable(
  "webhook_endpoint_apps",
  {
    endpointId: text("endpoint_id")
      .primaryKey()
      .references(() => webhookEndpoints.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    /** The app's name as it registered, kept for when the app is gone. */
    clientName: text("client_name").notNull(),
    grantId: text("grant_id").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("webhook_endpoint_apps_user_client_idx").on(t.userId, t.clientId)],
);

/**
 * OAuth grants a person disconnected (Settings → Connected apps), kept until every token they could have issued has run
 * out (services/revokedGrants.ts). The provider deletes a grant's tokens, but its storage can take a while to agree
 * everywhere; this table refuses them at once, on /mcp and /api/v1.
 */
export const revokedGrants = sqliteTable(
  "revoked_grants",
  {
    grantId: text("grant_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    revokedAt: integer("revoked_at").notNull(),
  },
  (t) => [index("revoked_grants_at_idx").on(t.revokedAt)],
);

/**
 * A page's own domain (services/domains.ts): one per page, a custom hostname in the deployment's Cloudflare for SaaS
 * zone. `token` names the domain's own CNAME target (`<token>.<CUSTOM_DOMAINS_TARGET>`), so a record left from another
 * connection can't put this page on someone else's domain. Live only once Cloudflare says active and the CNAME points
 * at that target. A page that loses what covers its domain keeps it 30 days (grace_started_at, warned_at). Migration
 * 0018; before it, no page has a domain.
 */
export const pageDomains = sqliteTable(
  "page_domains",
  {
    pageId: text("page_id")
      .primaryKey()
      .references(() => pages.id, { onDelete: "cascade" }),
    /** Lowercase, punycode for international names: www.example.org. */
    hostname: text("hostname").notNull().unique(),
    /** 10 random base32 letters: the domain's CNAME target is `<token>.<CUSTOM_DOMAINS_TARGET>`. */
    token: text("token").notNull(),
    /** Cloudflare's id of the custom hostname, once it's made. */
    cfId: text("cf_id"),
    status: text("status", { enum: ["pending", "live"] }).notNull().default("pending"),
    /** What stops a pending domain going live, in a sentence for the editor. */
    problem: text("problem"),
    /** The DNS company its nameservers look like (shared/domains.ts DnsCompanyId), or null. */
    dnsCompany: text("dns_company"),
    /** Who connected it: told by email if it never goes live. */
    createdBy: text("created_by").notNull(),
    /** Milliseconds. */
    createdAt: integer("created_at").notNull(),
    checkedAt: integer("checked_at"),
    liveAt: integer("live_at"),
    /** When the page lost what covers a domain (Pro, Agency or a domain plan): it keeps working 30 days from here. */
    graceStartedAt: integer("grace_started_at"),
    /** When the "stops working in 7 days" email went. */
    warnedAt: integer("warned_at"),
    /**
     * When a live domain stopped working (a daily check found Cloudflare no longer serving it): it's pending again, and
     * let go 7 days later unless it works by then. Null for a domain that's working, or never went live.
     */
    failingSince: integer("failing_since"),
  },
  (t) => [index("page_domains_checked_idx").on(t.checkedAt), index("page_domains_cf_idx").on(t.cfId)],
);

/**
 * A page's domain plan: a yearly price that covers a custom domain on a page that has neither Pro nor Agency. Shaped
 * like pro_plans and kept in step with Stripe the same way, by platform billing (billing/stripe/domain.ts), the only
 * code that reads it besides a handover (services/members.ts). Migration 0018; before it, no page has one.
 */
export const domainPlans = sqliteTable(
  "domain_plans",
  {
    pageId: text("page_id")
      .primaryKey()
      .references(() => pages.id, { onDelete: "cascade" }),
    customerId: text("customer_id").notNull(),
    subscriptionId: text("subscription_id"),
    /** Stripe's subscription status: on by Pro's rule (active or trialing, period not over, 3 days' grace). */
    status: text("status").notNull(),
    /** Milliseconds. */
    currentPeriodEnd: integer("current_period_end"),
    cancelAtPeriodEnd: integer("cancel_at_period_end", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [index("domain_plans_subscription_idx").on(t.subscriptionId)],
);
