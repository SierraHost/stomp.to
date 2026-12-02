import { useEffect, useRef, useState } from "react";
import { AI_PHOTO_DESCRIPTION_MAX, AI_PHOTO_STYLES, type AiPhotoStyle } from "../../shared/aiPhoto";
import { LIMITS } from "../../shared/schema";
import { api, ApiError, type Mutate, type PageView } from "../api";
import { squareImage, PHOTO_ACCEPT, photoForUpload } from "../image";
import { prepareVideo } from "../video";
import { useFlushOnClose } from "./saveOnClose";
import { Card, cx, inputClass, Segmented, UiIcon, useToast } from "./ui";

export function ProfileCard({ page, mutate }: { page: PageView; mutate: Mutate }) {
  const [name, setName] = useState(page.displayName);
  const [bio, setBio] = useState(page.bio);
  const fileRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  /** While a picked video is being shrunk on this device: how far along (0 to 1). */
  const [shrinking, setShrinking] = useState<number | null>(null);
  const [aiOpen, setAiOpen] = useState(false);
  const toast = useToast();
  const videoKey = page.theme.header?.videoKey;

  // Any video works: it's shrunk here first to a small, muted square of its first 10 seconds.
  const uploadVideo = async (file: File) => {
    setUploading(true);
    setShrinking(0);
    try {
      const { video, frame } = await prepareVideo(file, "profile", setShrinking);
      setShrinking(null);
      await mutate(() => api.uploadAvatarVideo(frame, video), "Video profile photo added");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Couldn't read that video.", "error");
    }
    setShrinking(null);
    setUploading(false);
  };

  useEffect(() => setName(page.displayName), [page.displayName]);
  useEffect(() => setBio(page.bio), [page.bio]);

  const save = (patch: { displayName?: string; bio?: string }) => {
    if ((patch.displayName ?? page.displayName) === page.displayName && (patch.bio ?? page.bio) === page.bio) return;
    void mutate(() => api.updateProfile(patch));
  };
  // Closing the header sheet saves a name or bio that hasn't lost focus yet.
  useFlushOnClose(name.trim() !== page.displayName || bio.trim() !== page.bio, () => mutate(() => api.updateProfile({ displayName: name.trim(), bio: bio.trim() })));

  return (
    <Card title="Profile">
      <div className="flex gap-4 sm:gap-5">
        <div className="shrink-0">
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="group relative grid size-20 place-items-center overflow-hidden rounded-full bg-neutral-100 ring-1 ring-black/5 sm:size-24"
            aria-label="Upload profile picture"
          >
            {page.avatarUrl && videoKey ? (
              <video src={`/media/${videoKey}`} poster={page.avatarUrl} muted loop playsInline autoPlay className="size-full object-cover" />
            ) : page.avatarUrl ? (
              <img src={page.avatarUrl} alt="" className="size-full object-cover" />
            ) : (
              <span className="text-3xl font-bold text-neutral-400">{(page.displayName || page.handle).slice(0, 1).toUpperCase()}</span>
            )}
            <span className={cx("absolute inset-0 grid place-items-center bg-black/45 text-white opacity-0 transition group-hover:opacity-100", uploading && "opacity-100")}>
              {uploading ? <span className="text-xs font-semibold">{shrinking !== null ? `Shrinking ${Math.round(shrinking * 100)}%` : "Uploading…"}</span> : <UiIcon name="camera" />}
            </span>
          </button>
          {page.avatarUrl && (
            <button type="button" className="mt-1.5 w-full text-center text-xs font-semibold text-neutral-400 hover:text-red-600" onClick={() => void mutate(api.removeAvatar)}>
              Remove
            </button>
          )}
          <input
            ref={videoRef}
            type="file"
            accept="video/*"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void uploadVideo(file);
            }}
          />
          <input
            ref={fileRef}
            type="file"
            accept={PHOTO_ACCEPT}
            className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              setUploading(true);
              await mutate(async () => api.uploadAvatar(await photoForUpload(file, (p) => squareImage(p))), "Profile picture updated");
              setUploading(false);
            }}
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <label className="block">
            <span className="sr-only">Display name</span>
            <input
              className={cx(inputClass, "font-semibold")}
              placeholder="Your name"
              maxLength={LIMITS.displayName}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => save({ displayName: name.trim() })}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
          </label>
          <label className="relative block">
            <span className="sr-only">Bio</span>
            <textarea
              className={cx(inputClass, "min-h-20 resize-none pb-6")}
              placeholder="A short bio: what you do, what you're working on."
              maxLength={LIMITS.bio}
              value={bio}
              onChange={(e) => setBio(e.target.value)}
              onBlur={() => save({ bio: bio.trim() })}
            />
            <span className="pointer-events-none absolute bottom-2 right-3 text-xs text-neutral-400">
              {bio.length}/{LIMITS.bio}
            </span>
          </label>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Profile photo">
        <button type="button" className={chip} onClick={() => fileRef.current?.click()}>
          {page.avatarUrl ? "New photo" : "Add a photo"}
        </button>
        <button type="button" className={chip} onClick={() => videoRef.current?.click()}>
          Short video
        </button>
        <button type="button" className={cx(chip, aiOpen && "bg-neutral-950 text-white hover:bg-neutral-800")} aria-expanded={aiOpen} onClick={() => setAiOpen(!aiOpen)}>
          Make one with AI
        </button>
      </div>
      {aiOpen && <AiPhotoPanel page={page} mutate={mutate} onUsed={() => setAiOpen(false)} />}
    </Card>
  );
}

const chip = "h-9 rounded-full bg-neutral-100 px-3.5 text-sm font-semibold text-neutral-800 transition hover:bg-neutral-200";

/**
 * Restyle your photo, or describe a new one. Each result is checked (PG-13) and shown here; it becomes your
 * profile photo only when you tap it.
 */
function AiPhotoPanel({ page, mutate, onUsed }: { page: PageView; mutate: Mutate; onUsed: () => void }) {
  const hasPhoto = !!page.avatarUrl;
  const [mode, setMode] = useState<"restyle" | "describe">(hasPhoto ? "restyle" : "describe");
  const [style, setStyle] = useState<AiPhotoStyle>("illustration");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ key: string; url: string }[]>([]);
  const [left, setLeft] = useState<number | null>(null);
  const toast = useToast();

  useEffect(() => {
    api.aiPhotosLeft().then((r) => setLeft(r.left), () => {});
  }, []);
  useEffect(() => {
    if (!hasPhoto) setMode("describe");
  }, [hasPhoto]);

  const restyling = mode === "restyle" && hasPhoto;
  const ready = !busy && left !== 0 && (restyling || description.trim().length >= 3);

  const make = async () => {
    setBusy(true);
    try {
      const r = await api.makeAiPhoto({ style, ...(!restyling && { description: description.trim() }) });
      setMade((m) => [{ key: r.key, url: r.url }, ...m].slice(0, 6));
      setLeft(r.left);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "The AI couldn't make a photo just now. Try again.", "error");
    }
    setBusy(false);
  };

  return (
    <div className="mt-3 grid gap-3 rounded-2xl bg-neutral-50 p-4 ring-1 ring-black/5">
      {hasPhoto && (
        <Segmented
          label="What to make"
          value={mode}
          onChange={setMode}
          options={[
            { value: "restyle", label: "Restyle my photo" },
            { value: "describe", label: "Describe a new one" },
          ]}
        />
      )}
      {!restyling && (
        <label className="block">
          <span className="text-xs font-semibold text-neutral-500">Describe your picture</span>
          <textarea
            className={cx(inputClass, "mt-1 min-h-16 resize-none")}
            placeholder="For example: a golden retriever in sunglasses at the beach"
            maxLength={AI_PHOTO_DESCRIPTION_MAX}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
      )}
      <div>
        <div className="text-xs font-semibold text-neutral-500">Style</div>
        <div className="mt-1.5 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Style">
          {AI_PHOTO_STYLES.map((s) => (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={style === s.id}
              onClick={() => setStyle(s.id)}
              className={cx("h-8 rounded-full px-3 text-sm font-semibold ring-1 transition", style === s.id ? "bg-neutral-950 text-white ring-neutral-950" : "bg-white text-neutral-700 ring-black/10 hover:ring-black/25")}
            >
              {s.name}
            </button>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" disabled={!ready} onClick={() => void make()} className="h-10 rounded-full bg-neutral-950 px-5 text-sm font-semibold text-white disabled:opacity-40">
          {busy ? "Making your photo…" : restyling ? "Restyle my photo" : "Make my photo"}
        </button>
        {left !== null && <span className="text-xs text-neutral-500">{left === 0 ? "That's all for today. Try again tomorrow." : `${left} left today`}</span>}
      </div>
      {(busy || made.length > 0) && (
        <div>
          <div className="grid grid-cols-3 gap-2">
            {busy && <div className="aspect-square animate-pulse rounded-xl bg-neutral-200" aria-label="Making your photo" />}
            {made.map((m) => (
              <button
                key={m.key}
                type="button"
                aria-label="Use this photo"
                className="group relative aspect-square overflow-hidden rounded-xl ring-1 ring-black/10 hover:ring-2 hover:ring-neutral-950"
                onClick={async () => {
                  if (await mutate(() => api.useAvatar(m.key), "Profile photo updated")) onUsed();
                }}
              >
                <img src={m.url} alt="" className="size-full object-cover" />
                <span className="absolute inset-x-1.5 bottom-1.5 rounded-full bg-white/90 py-0.5 text-center text-xs font-semibold opacity-0 transition group-hover:opacity-100 max-lg:opacity-100">Use this</span>
              </button>
            ))}
          </div>
          {made.length > 0 && <p className="mt-2 text-xs text-neutral-500">Tap a photo to use it. Every AI photo is checked to keep pages PG-13.</p>}
        </div>
      )}
    </div>
  );
}
