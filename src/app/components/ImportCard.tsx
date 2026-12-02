import { useState } from "react";
import { api, ApiError, type PageView } from "../api";
import { Button, Card, inputClass, useToast } from "./ui";

export function ImportCard({ onImported, onDismiss, initial = "" }: { onImported: (page: PageView) => void; onDismiss?: () => void; initial?: string }) {
  const [source, setSource] = useState(initial);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  async function run(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const { page, imported } = await api.importLinktree(source, false);
      onImported(page);
      toast([`Imported ${imported.blocks} ${imported.blocks === 1 ? "item" : "items"} and ${imported.socials} social ${imported.socials === 1 ? "icon" : "icons"}.`, ...imported.notes].join(" "));
      onDismiss?.();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Import failed.", "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="bg-[linear-gradient(135deg,#f1ffd4,#ffffff_60%)]" title="Moving from Linktree?" description="Paste your Linktree link and we'll copy your links, icons, name, bio and photo. Big pages can take up to a minute." action={onDismiss && <Button variant="ghost" size="sm" onClick={onDismiss}>Not now</Button>}>
      <form onSubmit={run} className="flex gap-2">
        <input className={inputClass} placeholder="linktr.ee/yourname" value={source} onChange={(e) => setSource(e.target.value)} autoCapitalize="none" spellCheck={false} aria-label="Your Linktree link" required />
        <Button type="submit" disabled={busy}>
          {busy ? "Importing…" : "Import"}
        </Button>
      </form>
    </Card>
  );
}
