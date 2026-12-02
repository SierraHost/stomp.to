/**
 * Contacts, the people a page's owner met (services/contacts.ts), as the editor and the server both need them: where
 * each came from, how that reads, and the field limits.
 */

export type ContactSource = "swap" | "scan" | "manual" | "message" | "mcp";

/** How each source reads in the editor, in exports and to the owner's AI. */
export const SOURCE_LABELS: Record<ContactSource, string> = {
  swap: "swapped",
  scan: "scanned",
  manual: "added by you",
  message: "from a message",
  mcp: "added by AI",
};

export const CONTACT_LIMITS = { name: 100, short: 100, note: 1000, sourceDetail: 500 } as const;

/**
 * What a scan read (services/scan.ts), for the owner to check before saving. sourceDetail is where it came from (the
 * scanned link); warning says what couldn't be read and why; offerSwapBack: the scanned page is a stomp.to page that
 * takes swaps, and the owner's page has a card to send back.
 */
export type ContactDraft = {
  name: string;
  email: string | null;
  phone: string | null;
  company: string | null;
  jobTitle: string | null;
  website: string | null;
  note: string | null;
  sourceDetail: string | null;
  warning: string | null;
  offerSwapBack: boolean;
};

export const EMPTY_DRAFT: ContactDraft = { name: "", email: null, phone: null, company: null, jobTitle: null, website: null, note: null, sourceDetail: null, warning: null, offerSwapBack: false };
