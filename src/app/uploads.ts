import { useSyncExternalStore } from "react";
import { ApiError, type PageView, uploadProductFile } from "./api";

/**
 * Product file uploads in progress, or that failed, by product. They live outside any one screen, so an upload started
 * in Add → Sell keeps going when the product's sheet opens, and a failed one waits there with Try again.
 */
export type Upload = { id: string; blockId: string; file: File; type: string; replace: string | null; started: boolean; progress: number; error: string | null };
/** What happens with the answer: the page it returns, or a clash with another change (409). */
export type UploadHooks = { deliver: (page: PageView) => unknown; conflict: () => unknown };

let uploads: Upload[] = [];
const hooks = new Map<string, UploadHooks>();
const listeners = new Set<() => void>();
/** One upload at a time per product: every file write is compare-and-swap, so parallel ones would clash. */
const queues = new Map<string, Promise<unknown>>();

const set = (next: Upload[]) => {
  uploads = next;
  for (const l of listeners) l();
};
const patch = (id: string, change: Partial<Upload>) => set(uploads.map((u) => (u.id === id ? { ...u, ...change } : u)));
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The product's uploads, newest last. */
export function useUploads(blockId: string): Upload[] {
  const all = useSyncExternalStore(subscribe, () => uploads);
  return all.filter((u) => u.blockId === blockId);
}

async function run(id: string): Promise<boolean> {
  const u = uploads.find((x) => x.id === id);
  if (!u) return false;
  patch(id, { started: true, progress: 0, error: null });
  try {
    const page = await uploadProductFile(u.blockId, u.file, u.type, { replace: u.replace ?? undefined, onProgress: (progress) => patch(id, { progress }) });
    const h = hooks.get(id);
    set(uploads.filter((x) => x.id !== id));
    hooks.delete(id);
    await h?.deliver(page);
    return true;
  } catch (e) {
    patch(id, { error: e instanceof ApiError ? e.message : "The upload didn't finish. Try again." });
    if (e instanceof ApiError && e.code === "conflict") await hooks.get(id)?.conflict();
    return false;
  }
}

/** Uploads a file to a product (or, with `replace`, a new version of one). Resolves true once it's on the product. */
export function startUpload(u: { blockId: string; file: File; type: string; replace?: string }, h: UploadHooks): Promise<boolean> {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  hooks.set(id, h);
  set([...uploads, { id, blockId: u.blockId, file: u.file, type: u.type, replace: u.replace ?? null, started: false, progress: 0, error: null }]);
  return queued(u.blockId, id);
}

function queued(blockId: string, id: string): Promise<boolean> {
  const next = (queues.get(blockId) ?? Promise.resolve()).then(() => run(id));
  queues.set(blockId, next);
  return next;
}

/** Tries a failed upload again, answering to whoever is showing it now. */
export function retryUpload(id: string, h: UploadHooks): Promise<boolean> {
  const u = uploads.find((x) => x.id === id);
  if (!u) return Promise.resolve(false);
  hooks.set(id, h);
  patch(id, { started: false, error: null });
  return queued(u.blockId, id);
}

export function dismissUpload(id: string) {
  hooks.delete(id);
  set(uploads.filter((u) => u.id !== id));
}
