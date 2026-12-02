import { useEffect, useState } from "react";
import { givingOptions } from "../../shared/church";
import { phoneLabel } from "../../shared/contact";
import { DIAL_CODES, phoneProblem, toE164 } from "../../shared/phone";
import { LIMITS } from "../../shared/schema";
import { api, ApiError, type Mutate } from "../api";
import { AnimationRow, type Block, ContactLookPanel, ContactPhotoRow, CoverPanel, FaqPanel, FeedPanel, GalleryPanel, GivingPanel, LockPanel, LookPanel, PersonalizePanel, MusicLinksPanel, PostsLayoutPicker, PostsPanel, ReleasePanel, SchedulePanel, SpotlightRow, TimesPanel } from "./blockPanels";
import { Sheet } from "./overlay";
import { ShopPicker } from "./ShopPicker";
import { useFlushOnClose } from "./saveOnClose";
import { Button, inputClass, Segmented, Toggle, UiIcon } from "./ui";

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="border-t border-black/5 py-5 first:border-t-0 first:pt-0">
      <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-neutral-500">{title}</h3>
      {children}
    </section>
  );
}

const TITLE_LABEL: Record<Block["type"], string> = {
  link: "Title",
  header: "Header text",
  music: "Song or album title",
  embed: "",
  posts: "Title (optional)",
  faq: "Title (optional)",
  gallery: "Title (optional)",
  app: "Name",
  feed: "Title (optional)",
  book: "Title",
  contact: "Name",
  shop: "Title (optional)",
  product: "Title",
};

const SHEET_TITLE: Record<Block["type"], string> = {
  link: "Edit link",
  header: "Edit header",
  music: "Edit music",
  embed: "Edit video or post",
  posts: "Edit post row",
  faq: "Edit FAQ",
  gallery: "Edit gallery",
  app: "Edit app",
  feed: "Edit feed",
  book: "Edit book",
  contact: "Edit contact card",
  shop: "Edit shop products",
  product: "Edit product",
};

/** A text field that saves when it loses focus, and when its sheet closes. */
function SavedField({ label, value, required, onSave, inputMode, placeholder }: { label: string; value: string; required?: boolean; onSave: (v: string) => Promise<boolean>; inputMode?: "url" | "email" | "tel"; placeholder?: string }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const dirty = draft.trim() !== value && (!required || draft.trim() !== "");
  const save = async () => {
    if (!dirty) {
      setDraft(value);
      return true;
    }
    const ok = await onSave(draft.trim());
    if (!ok) setDraft(value);
    return ok;
  };
  useFlushOnClose(dirty, save);
  return (
    <label className="grid gap-1 text-xs font-semibold text-neutral-600">
      {label}
      <input
        className={inputClass}
        value={draft}
        maxLength={inputMode === "url" ? 2048 : LIMITS.title}
        placeholder={placeholder}
        inputMode={inputMode}
        type={inputMode === "email" ? "email" : inputMode === "tel" ? "tel" : undefined}
        autoCapitalize={inputMode ? "none" : undefined}
        spellCheck={inputMode ? false : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => void save()}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
      />
    </label>
  );
}

/** Everything about one block, grouped: content, look, when, and hide or delete. */
/**
 * A contact card's details. Each field saves on its own; the server keeps something on the card (a phone
 * number, email, website, address or weekly times) and says so if an edit would remove the last one.
 */
function ContactPanel({ block, avatarUrl, update, mutate }: { block: Extract<Block, { type: "contact" }>; avatarUrl: string | null; update: (patch: Parameters<typeof api.updateBlock>[1]) => Promise<boolean>; mutate: Mutate }) {
  const c = block.card;
  const [dial, setDial] = useState<string>(c.phone && !c.phone.startsWith("+1") ? (DIAL_CODES.find(([, code]) => c.phone!.startsWith(code))?.[1] ?? "+1") : "+1");
  return (
    <>
      <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">Anyone who opens your page can save these details.</p>
      <div className="grid grid-cols-[6.5rem_1fr] items-end gap-2">
        <label className="grid gap-1 text-xs font-semibold text-neutral-600">
          Country
          <select className={inputClass} value={dial} onChange={(e) => setDial(e.target.value)} aria-label="Country code">
            {DIAL_CODES.map(([cc, code]) => (
              <option key={cc} value={code}>
                {cc} {code}
              </option>
            ))}
          </select>
        </label>
        <SavedField label="Phone" value={c.phone ? phoneLabel(c.phone) : ""} inputMode="tel" placeholder="(503) 555-0123" onSave={(v) => (v && !toE164(dial, v) ? mutate(async () => Promise.reject(new ApiError(400, "invalid_input", phoneProblem(v)))) : update({ phone: v || null, dialCode: dial }))} />
      </div>
      <SavedField label="Email" value={c.email ?? ""} inputMode="email" placeholder="you@example.com" onSave={(v) => update({ email: v || null })} />
      <SavedField label="Company (optional)" value={c.company} onSave={(v) => update({ company: v })} />
      <SavedField label="Job title (optional)" value={c.jobTitle} onSave={(v) => update({ jobTitle: v })} />
      <SavedField label="Website" value={c.website ?? ""} inputMode="url" placeholder="yourwebsite.com" onSave={(v) => update({ website: v || null })} />
      <SavedField label="City or address (optional)" value={c.address} onSave={(v) => update({ address: v })} />
      <ContactPhotoRow block={block} avatarUrl={avatarUrl} mutate={mutate} />
      <p className="text-sm text-neutral-500">Visitors tap Save contact and their phone offers to add you. In Instagram and TikTok, they get your details to call, text, email or copy.</p>
    </>
  );
}

export function BlockSheet({ block, avatarUrl = null, mutate, onDone, onDeleted }: { block: Block; avatarUrl?: string | null; mutate: Mutate; onDone: () => void; onDeleted: () => void }) {
  const update = (patch: Parameters<typeof api.updateBlock>[1]) => mutate(() => api.updateBlock(block.id, patch));
  const sheetTitle = SHEET_TITLE[block.type];

  return (
    <Sheet title={sheetTitle} onDone={onDone}>
      <Group title="Content">
        <div className="grid gap-3">
          {block.type !== "embed" && (
            <SavedField
              label={TITLE_LABEL[block.type]}
              value={block.type === "header" ? block.text : block.type === "contact" ? block.card.name : block.title}
              required={block.type === "link" || block.type === "header" || block.type === "music" || block.type === "app" || block.type === "book" || block.type === "contact"}
              placeholder={block.type === "shop" ? block.name : block.type === "posts" ? "e.g. Latest on Instagram" : block.type === "faq" ? "e.g. FAQ" : block.type === "gallery" ? "e.g. From the studio" : block.type === "feed" ? block.name || "e.g. From the blog" : undefined}
              onSave={(v) => update(block.type === "header" ? { text: v } : block.type === "link" || block.type === "music" || block.type === "app" || block.type === "book" || block.type === "contact" ? { title: v } : { rowTitle: v })}
            />
          )}
          {(block.type === "link" || block.type === "embed") && <SavedField label={block.type === "link" ? "Link" : "Video or post link"} value={block.url} required inputMode="url" onSave={(url) => update({ url })} />}
          {block.type === "music" && (
            <>
              <SavedField label="Artist" value={block.artist} required onSave={(v) => update({ artist: v })} />
              <CoverPanel block={block} mutate={mutate} />
              <MusicLinksPanel block={block} mutate={mutate} />
            </>
          )}
          {block.type === "app" && (
            <>
              <SavedField label="App Store link" value={block.appStore ?? ""} inputMode="url" placeholder="apps.apple.com/…" onSave={(v) => update({ appStore: v || null })} />
              <SavedField label="Google Play link" value={block.googlePlay ?? ""} inputMode="url" placeholder="play.google.com/store/apps/…" onSave={(v) => update({ googlePlay: v || null })} />
              <p className="text-sm text-neutral-500">Phones open their own store. Computers show both links.</p>
            </>
          )}
          {block.type === "posts" && <PostsLayoutPicker block={block} mutate={mutate} />}
          {block.type === "posts" && <PostsPanel block={block} mutate={mutate} />}
          {block.type === "faq" && <FaqPanel block={block} mutate={mutate} />}
          {block.type === "feed" && <FeedPanel block={block} mutate={mutate} />}
          {block.type === "gallery" && <GalleryPanel block={block} mutate={mutate} />}
          {block.type === "shop" && (
            <>
              {block.failing && <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">{block.name} hasn't answered for a while. Your page keeps showing the last products it had.</p>}
              <Segmented
                label="Layout"
                value={block.layout}
                options={[
                  { value: "grid", label: "Grid" },
                  { value: "carousel", label: "Carousel" },
                ]}
                onChange={(postsLayout) => void update({ postsLayout })}
              />
              <ShopPicker initialUrl={block.store} initialPicks={block.picks} lockStore submitLabel="Save products" onSubmit={async (_url, picks) => void (await update({ shopPicks: picks }))} />
              <p className="text-sm text-neutral-500">Prices, sale prices and stock update every hour. A tap opens the product on your store.</p>
            </>
          )}
          {block.type === "contact" && <ContactPanel block={block} avatarUrl={avatarUrl} update={update} mutate={mutate} />}
        </div>
      </Group>

      {block.type === "link" && givingOptions(block.url) && (
        <Group title="Gift options">
          <GivingPanel block={block} mutate={mutate} />
        </Group>
      )}

      {(block.type === "link" || block.type === "music") && (
        <Group title="Look">
          <div className="grid gap-4">
            {block.type === "link" && <LookPanel block={block} mutate={mutate} />}
            <SpotlightRow block={block} mutate={mutate} />
            <AnimationRow block={block} mutate={mutate} />
          </div>
        </Group>
      )}

      {block.type === "contact" && (
        <Group title="Look">
          <ContactLookPanel block={block} mutate={mutate} />
        </Group>
      )}

      {block.type === "contact" && (
        <Group title="Weekly times">
          <TimesPanel block={block} mutate={mutate} />
        </Group>
      )}

      {block.type === "music" && (
        <Group title="Release">
          <ReleasePanel block={block} mutate={mutate} />
        </Group>
      )}

      <Group title="When">
        <SchedulePanel block={block} mutate={mutate} />
      </Group>

      {block.type === "link" && (
        <Group title="Personalize">
          <PersonalizePanel block={block} mutate={mutate} />
        </Group>
      )}

      {block.type === "link" && (
        <Group title="Who can open it">
          <LockPanel block={block} mutate={mutate} />
        </Group>
      )}

      <Group title="On your page">
        <div className="grid gap-3">
          <div className="flex min-h-12 items-center justify-between gap-3">
            <div>
              <div className="text-[15px] font-semibold">{block.visible ? "Showing" : "Hidden"}</div>
              <div className="text-sm text-neutral-500">{block.visible ? "Visitors see it." : "Only you see it here."}</div>
            </div>
            <Toggle checked={block.visible} label={block.visible ? "Hide from page" : "Show on page"} onChange={(visible) => void update({ visible })} />
          </div>
          <Button
            variant="danger"
            className="justify-self-start"
            onClick={() => {
              onDeleted();
              void mutate(() => api.removeBlock(block.id), "Deleted");
            }}
          >
            <UiIcon name="trash" className="size-4" /> Delete
          </Button>
        </div>
      </Group>
    </Sheet>
  );
}
