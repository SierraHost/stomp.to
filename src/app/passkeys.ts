/**
 * Passkeys in the browser, with @simplewebauthn/browser. Cancelling the system prompt isn't an error: those calls
 * resolve to null. Other failures throw an ApiError with words to show.
 */
import {
  browserSupportsWebAuthn,
  browserSupportsWebAuthnAutofill,
  bufferToBase64URLString,
  platformAuthenticatorIsAvailable,
  sendSignal,
  startAuthentication,
  startRegistration,
  WebAuthnAbortService,
  WebAuthnError,
} from "@simplewebauthn/browser";
import { api, ApiError, type PasskeyAccount } from "./api";

export const passkeysSupported = () => browserSupportsWebAuthn();
/** True when this device can make a passkey itself (Face ID, Touch ID, Windows Hello, Android screen lock). */
export const deviceCanMakePasskeys = () => platformAuthenticatorIsAvailable().catch(() => false);
export const passkeyAutofillSupported = () => browserSupportsWebAuthnAutofill().catch(() => false);

/**
 * Asked once while the editor loads, with a short limit, so the "sign in faster" offer is there from the first frame
 * or not at all, instead of popping in later and pushing the page down. The first answer stands.
 */
let canMakeHere: boolean | undefined;
export const knownDeviceCanMakePasskeys = () => canMakeHere === true;
export async function checkDeviceCanMakePasskeys(limitMs = 400): Promise<void> {
  if (canMakeHere !== undefined) return;
  const answer = passkeysSupported() ? await Promise.race([deviceCanMakePasskeys(), new Promise<boolean>((done) => setTimeout(() => done(false), limitMs))]) : false;
  canMakeHere ??= answer;
}
/** Stops a pending passkey prompt (the autofill one, when the person signs in another way). */
export const cancelPasskeyPrompt = () => WebAuthnAbortService.cancelCeremony();

/** The person closed the prompt, it timed out, or another prompt took its place. */
function cancelled(e: unknown) {
  if (e instanceof WebAuthnError) return e.code === "ERROR_CEREMONY_ABORTED" || (e.code === "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY" && (e.cause as Error | undefined)?.name === "NotAllowedError");
  return e instanceof Error && (e.name === "NotAllowedError" || e.name === "AbortError");
}

const failed = (e: unknown, fallback: string) => new ApiError(0, "passkey", e instanceof WebAuthnError && e.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED" ? "This device already has your passkey." : fallback);

/**
 * Signs in with a passkey and resolves to where to go next (the server set the cookie), or null if cancelled.
 * `autofill` waits for the person to pick a passkey from the email field's suggestions; `allow` asks for those only.
 */
export async function signInWithPasskey(opts: { next?: string; autofill?: boolean; allow?: string[] } = {}): Promise<string | null> {
  const { challengeId, options } = await api.passkeyOptions(opts.allow);
  let response;
  try {
    response = await startAuthentication({ optionsJSON: options, useBrowserAutofill: opts.autofill });
  } catch (e) {
    if (cancelled(e)) return null;
    throw failed(e, "That passkey didn't work. Try again, or sign in with your email.");
  }
  try {
    return (await api.passkeySignIn(challengeId, response, opts.next)).next;
  } catch (e) {
    // A passkey stomp.to no longer has: let the device's password manager know, so it stops offering it.
    if (e instanceof ApiError && e.code === "unknown_passkey") void sendSignal({ signalName: "unknownCredential", rpID: location.hostname, credentialID: response.id }).catch(() => {});
    throw e;
  }
}

/** Makes a passkey on this device for the signed-in person. Null if cancelled. */
export async function makePasskey(): Promise<(PasskeyAccount & { added: string }) | null> {
  const { challengeId, options } = await api.passkeyRegisterOptions();
  let response;
  try {
    response = await startRegistration({ optionsJSON: options });
  } catch (e) {
    if (cancelled(e)) return null;
    throw failed(e, "We couldn't make a passkey on this device. Try again.");
  }
  return api.addPasskey(challengeId, response);
}

/** Tells the device's password manager which of this person's passkeys still work, so removed ones disappear. */
export function signalPasskeys(userId: string, ids: string[]) {
  const userID = bufferToBase64URLString(new TextEncoder().encode(userId).buffer as ArrayBuffer);
  void sendSignal({ signalName: "allAcceptedCredentials", rpID: location.hostname, userID, allAcceptedCredentialIDs: ids }).catch(() => {});
}

/** The post-sign-in offer shows once per device, remembered here. Where storage is blocked it doesn't show, so it can't nag. */
const OFFER_KEY = "stomp.passkeyOffer";
export function passkeyOfferDone(): boolean {
  try {
    return localStorage.getItem(OFFER_KEY) === "done";
  } catch {
    return true;
  }
}
export function markPasskeyOfferDone() {
  try {
    localStorage.setItem(OFFER_KEY, "done");
  } catch {
    /* storage blocked: passkeyOfferDone already says done */
  }
}

/** Instagram's, TikTok's and Facebook's built-in browsers, where Google refuses to sign people in. */
export const inAppBrowser = (ua = navigator.userAgent) => /Instagram|FBAN|FBAV|FB_IAB|TikTok|musical_ly|BytedanceWebview|Line\/|Snapchat|Pinterest\//i.test(ua);
