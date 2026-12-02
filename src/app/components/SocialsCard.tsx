import { useMemo, useState } from "react";
import { detectPlatform, platformById } from "../../shared/platforms";
import { normalizeUrl } from "../../shared/urls";
import { api, type Mutate, type PageView } from "../api";
import { useFlushOnClose } from "./saveOnClose";
import { SortableList } from "./Sortable";
import { Button, Card, cx, inputClass, PlatformIcon, UiIcon } from "./ui";


export function SocialsCard({ page, mutate, reorder }: { page: PageView; mutate: Mutate; reorder: (ids: string[]) => void }) {
  const [url, setUrl] = useState("");
  const detected = useMemo(() => {
    const normalized = normalizeUrl(url);
    return normalized ? detectPlatform(normalized) : null;
  }, [url]);

  async function save() {
    const ok = await mutate(() => api.addSocial(url), detected ? `${detected.name} added` : undefined);
    if (ok) setUrl("");
    return ok;
  }
  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (url.trim()) await save();
  }
  // Closing the header sheet adds a recognized profile link that was typed but not added yet.
  useFlushOnClose(!!detected, save);

  return (
    <Card title="Social icons" description="Paste a profile link. We'll recognize Instagram, TikTok, YouTube, X and 40 more.">
      <form onSubmit={add} className="flex gap-2">
        <div className="relative flex-1">
          <span className={cx("pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 transition", detected ? "text-neutral-900" : "text-neutral-400")}>
            {detected ? <PlatformIcon icon={detected.icon} className="size-[18px]" /> : <UiIcon name="link" className="size-[18px]" />}
          </span>
          <input
            className={cx(inputClass, "pl-10")}
            placeholder="instagram.com/yourname"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            inputMode="url"
            autoCapitalize="none"
            spellCheck={false}
            aria-label="Social profile link"
          />
        </div>
        <Button type="submit" disabled={!detected}>
          Add
        </Button>
      </form>
      {page.socials.length > 0 && (
        <div className="mt-4">
          <SortableList
            items={page.socials}
            onReorder={reorder}
            render={(s, handle) => {
              const platform = platformById(s.platform);
              return (
                <div className="flex items-center gap-2 rounded-2xl bg-neutral-50 p-1.5 pr-2 ring-1 ring-black/5">
                  {handle}
                  <span className="grid size-9 shrink-0 place-items-center rounded-xl text-white" style={{ background: platform.color }}>
                    <PlatformIcon icon={platform.icon} className="size-[18px]" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold">{platform.name}</div>
                    <div className="truncate text-xs text-neutral-500">{s.url.replace(/^https?:\/\/(www\.)?/, "")}</div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Remove ${platform.name}`}
                    className="grid size-8 place-items-center rounded-lg text-neutral-400 hover:bg-red-50 hover:text-red-600"
                    onClick={() => void mutate(() => api.removeSocial(s.id))}
                  >
                    <UiIcon name="x" className="size-4" />
                  </button>
                </div>
              );
            }}
          />
        </div>
      )}
    </Card>
  );
}
