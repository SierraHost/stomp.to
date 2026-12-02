export type ErrorCode =
  | "invalid_input"
  | "handle_invalid"
  | "handle_taken"
  | "no_page"
  | "not_found"
  | "invalid_order"
  | "limit_reached"
  | "rate_limited"
  | "invalid_token"
  | "unauthorized"
  | "too_large"
  | "unsupported_source"
  | "import_failed"
  | "music_not_found"
  | "app_not_found"
  | "not_ready"
  | "ai_unavailable"
  | "ai_failed"
  | "content_blocked"
  | "stopped"
  /** Someone else changed the same thing at the same moment, twice in a row. */
  | "conflict"
  /** The Turnstile check turned the request down (services/turnstile.ts). */
  | "not_human"
  /** The page requires passkeys and this session (or AI app) wasn't signed in with one. */
  | "passkey_required"
  /** A passkey sign-in with a passkey stomp.to doesn't have (removed, or made elsewhere): the browser can forget it. */
  | "unknown_passkey";

const STATUS: Record<ErrorCode, 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 502 | 503> = {
  invalid_input: 400,
  handle_invalid: 400,
  handle_taken: 409,
  no_page: 404,
  not_found: 404,
  invalid_order: 400,
  limit_reached: 422,
  rate_limited: 429,
  invalid_token: 401,
  unauthorized: 401,
  too_large: 413,
  unsupported_source: 400,
  import_failed: 502,
  music_not_found: 422,
  app_not_found: 422,
  not_ready: 503,
  ai_unavailable: 503,
  ai_failed: 502,
  content_blocked: 422,
  stopped: 500,
  conflict: 409,
  not_human: 403,
  passkey_required: 403,
  unknown_passkey: 400,
};

const DEFAULT_MESSAGE: Record<ErrorCode, string> = {
  invalid_input: "Some of that input isn't valid.",
  handle_invalid: "That handle isn't valid.",
  handle_taken: "That handle is already taken.",
  no_page: "Claim a handle first to create your page.",
  not_found: "Not found.",
  invalid_order: "The new order must list every item exactly once.",
  limit_reached: "You've reached the limit for this page.",
  rate_limited: "Too many attempts. Try again later.",
  invalid_token: "That link is invalid or has expired.",
  unauthorized: "Sign in first.",
  too_large: "That file is too large.",
  unsupported_source: "That source isn't supported.",
  import_failed: "We couldn't import that page.",
  music_not_found: "We couldn't find that song or album.",
  app_not_found: "We couldn't read that app.",
  not_ready: "This setting is almost ready. Try again in a little while.",
  ai_unavailable: "AI drafts aren't available right now. Add links by hand, or try again later.",
  ai_failed: "The AI couldn't draft that. Try describing it differently.",
  content_blocked: "That breaks our Community Guidelines.",
  stopped: "Something went wrong partway through. Check your page before trying again.",
  conflict: "That just changed. Try again.",
  not_human: "We couldn't check that you're a person. Please try again.",
  passkey_required: "This page requires a passkey. Sign in with a passkey to manage it.",
  unknown_passkey: "That passkey isn't saved on stomp.to.",
};

export class ServiceError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message?: string) {
    super(message ?? DEFAULT_MESSAGE[code]);
    this.code = code;
  }
  get status() {
    return STATUS[this.code];
  }
}
