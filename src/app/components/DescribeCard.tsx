import { useState } from "react";
import { api, ApiError, type PageView } from "../api";
import { Button, Card, cx, inputClass, UiIcon, useToast } from "./ui";

const EXAMPLE = "I'm Maya, a ceramic artist. Shop at maya.shop, YouTube @mayamakes, Instagram @maya.makes, newsletter at maya.substack.com. Warm, sunset colors.";

/** "Describe your page" → Workers AI drafts it → added to the page. Only links named in the description are kept. */
export function DescribeCard({ onBuilt, onDismiss }: { onBuilt: (page: PageView) => void; onDismiss?: () => void }) {
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  async function run(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const { page, added, skipped } = await api.aiDraft(description);
      onBuilt(page);
      const parts = [`Added ${added.blocks} ${added.blocks === 1 ? "block" : "blocks"} and ${added.socials} social ${added.socials === 1 ? "icon" : "icons"}`];
      if (skipped.length) parts.push(`skipped ${skipped.length} link${skipped.length === 1 ? "" : "s"} that weren't in your description`);
      toast(parts.join("; "));
      onDismiss?.();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Couldn't build that. Check your connection.", "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      className="bg-[linear-gradient(135deg,#efedff,#ffffff_60%)]"
      title="Describe your page"
      description="Say who you are and where people can find you. AI drafts the page; you can change anything after."
      action={
        onDismiss && (
          <Button variant="ghost" size="sm" onClick={onDismiss}>
            Not now
          </Button>
        )
      }
    >
      <form onSubmit={run} className="flex flex-col gap-3">
        <textarea
          className={cx(inputClass, "min-h-28 resize-y")}
          placeholder={EXAMPLE}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={1000}
          aria-label="Describe your page"
          required
          minLength={10}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-neutral-500">We only add links, handles and sites you mention. New items go at the bottom.</p>
          <Button type="submit" disabled={busy}>
            <UiIcon name="sparkles" className="size-4" />
            {busy ? "Building…" : "Build my page"}
          </Button>
        </div>
      </form>
    </Card>
  );
}
