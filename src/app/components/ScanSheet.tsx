import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ContactDraft } from "../../shared/contacts";
import { api, ApiError, type ContactView } from "../api";
import { ContactForm, type ContactFields, fieldsOf, inputOf } from "./ContactForm";
import { useModalBehavior } from "./overlay";
import { Button, cx, UiIcon, useToast } from "./ui";

/** jsQR, loaded the first time Scan opens (its own small file), never with the rest of the editor. */
type Reader = (data: Uint8ClampedArray, width: number, height: number, opts?: { inversionAttempts?: "dontInvert" | "onlyInvert" | "attemptBoth" | "invertFirst" }) => { data: string } | null;
let reader: Promise<Reader> | null = null;
const loadReader = () => (reader ??= import("jsqr").then((m) => m.default as unknown as Reader));

/** Photos go up at most 1600 pixels on the long side, as JPEG: plenty to read a card, quick to send. */
const MAX_SIDE = 1600;
const QUALITY = 0.85;
/** QR codes are looked for in a smaller copy, which is quicker and finds them just as well. */
const QR_SIDE = 960;

/** A picture drawn onto a canvas, scaled so its long side is at most `max`. */
function drawScaled(source: CanvasImageSource, width: number, height: number, max: number): HTMLCanvasElement {
  const scale = Math.min(1, max / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function findCode(source: CanvasImageSource, width: number, height: number): Promise<string | null> {
  const small = drawScaled(source, width, height, QR_SIDE);
  const data = small.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, small.width, small.height);
  return (await loadReader())(data.data, data.width, data.height, { inversionAttempts: "attemptBoth" })?.data ?? null;
}

const toJpeg = (canvas: HTMLCanvasElement) =>
  new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't read that picture."))), "image/jpeg", QUALITY));

/** A picked photo, opened: the browser turns it the right way up. */
async function openPhoto(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; done: () => void }> {
  try {
    const bitmap = await createImageBitmap(file);
    return { source: bitmap, width: bitmap.width, height: bitmap.height, done: () => bitmap.close() };
  } catch {
    throw new Error("That picture can't be read here. Try a JPEG or PNG.");
  }
}

type Camera = "starting" | "live" | "blocked" | "none";
type Via = "code" | "photo";
type Step = { kind: "front" } | { kind: "back"; front: Blob } | { kind: "reading" } | { kind: "review"; draft: ContactDraft; via: Via };

/** "From blinq.me/jordanlee" (from https://blinq.me/jordanlee/), or what was scanned when there's no link. */
const sourceLine = (d: ContactDraft, via: Via) =>
  d.sourceDetail && /^https?:\/\//i.test(d.sourceDetail) ? `From ${d.sourceDetail.replace(/^https?:\/\//i, "").replace(/\/$/, "")}` : via === "code" ? "From a QR code" : "From a card photo";

/**
 * Scan, full screen: the back camera reads QR codes as it sees them, Take photo captures a paper card (or a code), and
 * From photos picks one. A photo with no code asks for the card's back, then both are read together. Nothing is saved
 * until the owner checks the result and taps Save. The camera stops when the sheet closes.
 */
export function ScanSheet({ onClose, onSaved }: { onClose: () => void; onSaved: (c: ContactView) => void }) {
  const toast = useToast();
  const box = useModalBehavior<HTMLDivElement>(true, onClose);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [camera, setCamera] = useState<Camera>("starting");
  const [step, setStep] = useState<Step>({ kind: "front" });
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<ContactFields | null>(null);
  const [swapBack, setSwapBack] = useState(true);
  const [saving, setSaving] = useState(false);

  const stopCamera = useCallback(() => {
    for (const t of stream.current?.getTracks() ?? []) t.stop();
    stream.current = null;
    if (video.current) video.current.srcObject = null;
  }, []);

  // The back camera, while there's something to point it at. Every track stops when the sheet closes.
  const wantsCamera = step.kind === "front" || step.kind === "back";
  useEffect(() => {
    if (!wantsCamera) return;
    let cancelled = false;
    if (!navigator.mediaDevices?.getUserMedia) {
      setCamera("none");
      return;
    }
    setCamera("starting");
    navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false }).then(
      (s) => {
        if (cancelled) {
          for (const t of s.getTracks()) t.stop();
          return;
        }
        stream.current = s;
        if (video.current) {
          video.current.srcObject = s;
          void video.current.play().catch(() => {});
        }
        setCamera("live");
      },
      (e: unknown) => !cancelled && setCamera((e as { name?: string })?.name === "NotFoundError" ? "none" : "blocked"),
    );
    // Start loading the code reader while the camera wakes up.
    void loadReader().catch(() => {});
    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [wantsCamera, stopCamera]);

  const read = useCallback(
    async (via: Via, run: () => Promise<ContactDraft>) => {
      stopCamera();
      setError(null);
      setStep({ kind: "reading" });
      try {
        const draft = await run();
        setFields(fieldsOf(draft));
        setSwapBack(true);
        setStep({ kind: "review", draft, via });
      } catch (e) {
        setError(e instanceof ApiError || e instanceof Error ? e.message : "That didn't work. Try again.");
        setStep({ kind: "front" });
      }
    },
    [stopCamera],
  );

  // Looks for a QR code in the live picture about five times a second.
  useEffect(() => {
    if (camera !== "live" || step.kind !== "front") return;
    let busy = false;
    const timer = setInterval(() => {
      const v = video.current;
      if (busy || !v || v.readyState < 2 || !v.videoWidth) return;
      busy = true;
      findCode(v, v.videoWidth, v.videoHeight)
        .then((code) => code && void read("code", () => api.scanCode(code)))
        .catch(() => {})
        .finally(() => (busy = false));
    }, 200);
    return () => clearInterval(timer);
  }, [camera, step.kind, read]);

  /** A card's photo (from the camera or the phone's photos): a code in it is read; otherwise the front, then the back. */
  const handlePhoto = async (source: CanvasImageSource, width: number, height: number) => {
    const code = await findCode(source, width, height).catch(() => null);
    if (code) return read("code", () => api.scanCode(code));
    const jpeg = await toJpeg(drawScaled(source, width, height, MAX_SIDE));
    if (step.kind === "back") {
      const front = step.front;
      return read("photo", () => api.scanPhotos(front, jpeg));
    }
    setError(null);
    setStep({ kind: "back", front: jpeg });
  };

  const takePhoto = async () => {
    const v = video.current;
    if (!v?.videoWidth) return;
    await handlePhoto(v, v.videoWidth, v.videoHeight);
  };

  const pickPhoto = async (file: File | undefined) => {
    if (!file) return;
    try {
      const photo = await openPhoto(file);
      try {
        await handlePhoto(photo.source, photo.width, photo.height);
      } finally {
        photo.done();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "That picture can't be read here.");
    }
  };

  const save = async () => {
    if (step.kind !== "review" || !fields) return;
    if (!fields.name.trim()) return setError("Add their name.");
    setSaving(true);
    setError(null);
    const { draft } = step;
    const sending = draft.offerSwapBack && swapBack;
    try {
      const saved = await api.addContact({ ...inputOf(fields), source: "scan", sourceDetail: draft.sourceDetail, swapBack: sending });
      toast(sending ? (saved.swappedBack ? `${saved.name} saved, and they have your card` : `${saved.name} saved. ${saved.swapBackNote ?? "Your card couldn't go to them right now."}`) : `${saved.name} saved`);
      onSaved(saved);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Couldn't save. Check your connection and try again.");
      setSaving(false);
    }
  };

  const live = camera === "live";
  const review = step.kind === "review" ? step : null;

  return createPortal(
    <div
      ref={box}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Scan"
      className="fixed inset-x-0 top-[var(--vv-top,0px)] z-50 flex h-[var(--vv-height,100dvh)] flex-col overflow-hidden bg-neutral-950 text-white outline-none"
    >
      <header className="flex h-14 shrink-0 items-center gap-2 px-3">
        <h2 className="min-w-0 flex-1 truncate pl-1 text-base font-bold">{review ? "Check and save" : step.kind === "back" ? "Add the back?" : "Scan"}</h2>
        <Button variant="secondary" onClick={onClose}>
          {review ? "Cancel" : "Close"}
        </Button>
      </header>

      {review && fields ? (
        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain rounded-t-3xl bg-white p-4 pb-[max(1rem,env(safe-area-inset-bottom))] text-neutral-950 sm:p-6">
          <div className="mx-auto grid max-w-lg gap-4">
            {review.draft.warning && <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">{review.draft.warning}</p>}
            {error && <p className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{error}</p>}
            <ContactForm value={fields} onChange={setFields} sourceLabel={sourceLine(review.draft, review.via)} />
            {review.draft.offerSwapBack && (
              <label className="flex items-start gap-3 rounded-2xl bg-neutral-50 p-3 ring-1 ring-black/5">
                <input type="checkbox" className="mt-1 size-4 shrink-0" checked={swapBack} onChange={(e) => setSwapBack(e.target.checked)} />
                <span className="text-sm">
                  <span className="block font-semibold">Also send them your card</span>
                  <span className="text-neutral-500">They get your name, email, phone and company, and a link to your page.</span>
                </span>
              </label>
            )}
            <Button size="lg" disabled={saving} onClick={() => void save()}>
              {saving ? "Saving…" : "Save contact"}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="relative min-h-0 flex-1 overflow-hidden">
            <video ref={video} playsInline muted autoPlay className={cx("absolute inset-0 size-full object-cover", !live && "invisible")} />
            {step.kind === "reading" ? (
              <p className="absolute inset-0 grid place-items-center px-6 text-center text-base font-semibold">Reading…</p>
            ) : !live ? (
              <p className="absolute inset-0 grid place-items-center px-6 text-center text-sm text-neutral-300">
                {camera === "starting" ? "Starting the camera…" : camera === "blocked" ? "Allow the camera in your browser settings, or use From photos." : "No camera here. Use From photos."}
              </p>
            ) : (
              // Where to hold the code or card.
              <div aria-hidden className="pointer-events-none absolute inset-x-8 top-1/2 aspect-[1.6] max-h-[60%] -translate-y-1/2 rounded-3xl ring-2 ring-white/80 [box-shadow:0_0_0_100vmax_rgb(0_0_0/.35)]" />
            )}
          </div>
          <div className="grid shrink-0 gap-3 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-4">
            {error && <p className="rounded-xl bg-red-500/15 p-3 text-sm text-red-100">{error}</p>}
            <p className="text-center text-sm text-neutral-300">
              {step.kind === "back" ? "No code on that one. If the card has details on the back, add a photo of it too." : "Point at a QR code, or take a photo of a paper card."}
            </p>
            <div className="flex flex-wrap justify-center gap-2">
              {live && step.kind !== "reading" && (
                <Button size="lg" className="bg-white text-neutral-950 hover:bg-neutral-200" onClick={() => void takePhoto()}>
                  <UiIcon name="camera" className="size-5" /> {step.kind === "back" ? "Take photo of the back" : "Take photo"}
                </Button>
              )}
              <Button size="lg" variant="secondary" disabled={step.kind === "reading"} onClick={() => picker.current?.click()}>
                <UiIcon name="image" className="size-5" /> From photos
              </Button>
              {step.kind === "back" && (
                <Button size="lg" variant="secondary" onClick={() => void read("photo", () => api.scanPhotos(step.front))}>
                  Skip
                </Button>
              )}
            </div>
            <input
              ref={picker}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                void pickPhoto(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}
