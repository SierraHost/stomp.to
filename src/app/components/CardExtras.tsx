import qrcode from "qrcode-generator";
import { useEffect, useMemo, useRef, useState } from "react";
import { phoneLabel, savedPhotoUrl } from "../../shared/contact";
import type { PageView } from "../api";
import { Button, cx, Toggle, UiIcon } from "./ui";

/**
 * "Use your card everywhere": an email signature and a video-call background, made from the page (its contact card
 * when it has one, its name otherwise) right here in the browser. Nothing is stored.
 */

type Card = Extract<PageView["blocks"][number], { type: "contact" }>;

/** What both use: the card's details, or the page's name and link. */
function cardOf(page: PageView) {
  const card = page.blocks.find((b): b is Card => b.type === "contact");
  const c = card?.card;
  const url = `${location.origin}/${page.handle}`;
  // The photo saved with the contact, always a JPEG (Outlook doesn't show WebP); without a card there's no photo.
  const photo = card ? savedPhotoUrl(card, page.avatarUrl) : null;
  return {
    name: c?.name || page.displayName || page.handle,
    role: c ? [c.jobTitle, c.company].filter(Boolean).join(" · ") : "",
    phone: c?.phone ?? null,
    email: c?.email ?? null,
    // The page's own link shows on its own line, so a card that links the page doesn't show it twice.
    website: c?.website && c.website.replace(/\/$/, "") !== url ? c.website : null,
    photo: photo ? new URL(photo, location.origin).href : null,
    url,
    label: url.replace(/^https?:\/\//, ""),
  };
}

const bare = (url: string) => url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Relative luminance of "#rrggbb", for colors that read on white or on the theme's background. */
function luminance(hex: string): number {
  const v = /^#[0-9a-f]{6}$/i.test(hex) ? hex.slice(1) : "111111";
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

/** The signature as HTML for mail apps: a table with inline styles, images by absolute link (no SVG, no WebP). */
function signatureHtml(page: PageView, withQr: boolean): { html: string; text: string } {
  const c = cardOf(page);
  const accent = contrast(page.theme.button.color, "#ffffff") >= 4.5 ? page.theme.button.color : "#111111";
  const link = (href: string, label: string, color = "#222222") => `<a href="${esc(href)}" style="color:${color};text-decoration:none">${esc(label)}</a>`;
  const lines = [
    c.phone && link(`tel:${c.phone}`, phoneLabel(c.phone)),
    c.email && link(`mailto:${c.email}`, c.email),
    c.website && link(c.website, bare(c.website)),
    `<a href="${esc(c.url)}" style="color:${accent};font-weight:bold;text-decoration:none">${esc(c.label)}</a>`,
  ].filter(Boolean);
  const photo = c.photo
    ? `<td width="78" style="width:78px;min-width:78px;padding:0;vertical-align:top"><img src="${esc(c.photo)}" width="64" height="64" alt="" style="display:block;width:64px;min-width:64px;height:64px;border-radius:32px;border:0;object-fit:cover"></td>`
    : "";
  const qr = withQr
    ? `<td width="92" style="width:92px;min-width:92px;padding:0 0 0 16px;vertical-align:top"><a href="${esc(c.url)}"><img src="${esc(`${c.url}/qr.gif`)}" width="76" height="76" alt="QR code for ${esc(c.label)}" style="display:block;width:76px;min-width:76px;height:76px;border:0"></a></td>`
    : "";
  const html =
    `<table cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.45;color:#222222"><tr>` +
    photo +
    `<td style="vertical-align:top"><div style="font-size:16px;font-weight:bold;color:#111111">${esc(c.name)}</div>` +
    (c.role ? `<div style="color:#555555">${esc(c.role)}</div>` : "") +
    `<div style="padding-top:6px">${lines.join("<br>")}</div></td>` +
    qr +
    `</tr></table>`;
  const text = [c.name, c.role, c.phone && phoneLabel(c.phone), c.email, c.website && bare(c.website), c.label].filter(Boolean).join("\n");
  return { html, text };
}

/** Email signature: a preview, Copy signature (rich HTML, with plain text for apps that want it) and how to paste it. */
export function EmailSignature({ page }: { page: PageView }) {
  const [withQr, setWithQr] = useState(false);
  const [copied, setCopied] = useState<"copied" | "selected" | null>(null);
  const preview = useRef<HTMLDivElement>(null);
  const { html, text } = useMemo(() => signatureHtml(page, withQr), [page, withQr]);
  useEffect(() => setCopied(null), [html]);

  async function copy() {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([html], { type: "text/html" }), "text/plain": new Blob([text], { type: "text/plain" }) })]);
      setCopied("copied");
    } catch {
      // Browsers without rich copy: select the preview, so a copy keeps its formatting.
      const node = preview.current;
      if (!node) return;
      getSelection()?.selectAllChildren(node);
      setCopied(document.execCommand?.("copy") ? "copied" : "selected");
    }
  }

  return (
    <div className="grid gap-3">
      <div ref={preview} className="overflow-x-auto rounded-xl bg-white p-4 ring-1 ring-black/10" dangerouslySetInnerHTML={{ __html: html }} />
      <div className="flex min-h-11 items-center justify-between gap-3">
        <span className="text-sm font-semibold">Add my QR code</span>
        <Toggle checked={withQr} label="Add my QR code" onChange={setWithQr} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => void copy()}>
          <UiIcon name={copied === "copied" ? "check" : "copy"} className="size-4" /> {copied === "copied" ? "Copied" : "Copy signature"}
        </Button>
        {copied === "selected" && <span className="text-sm text-neutral-600">Selected. Press Ctrl+C (⌘C on a Mac) to copy it.</span>}
      </div>
      <details className="text-sm text-neutral-600">
        <summary className="cursor-pointer font-semibold text-neutral-800">How to add it</summary>
        <ul className="mt-2 grid gap-1.5 pl-1">
          <li>
            <b>Gmail:</b> Settings → See all settings → Signature → Create new. Paste, then Save changes at the bottom.
          </li>
          <li>
            <b>Outlook:</b> Settings → Mail → Compose and reply → Email signature. Paste and Save.
          </li>
          <li>
            <b>Apple Mail:</b> Mail → Settings → Signatures → +. Paste, and turn off “Always match my default message font”.
          </li>
        </ul>
      </details>
    </div>
  );
}

const W = 1920;
const H = 1080;
/** The right third, where the details go (the person covers the middle). */
const COL = { x: 1280, w: 560 };

/** Wraps text into lines that fit `max` pixels, at most `limit` lines (the last one ends with "…" if cut). */
function wrap(ctx: CanvasRenderingContext2D, text: string, max: number, limit: number): string[] {
  // Lines break at spaces, and after a hyphen in a long name ("Konstantinopoulou-" / "Whitfield").
  const pieces = text.trim().match(/[^\s-]+-?|-|\s+/g) ?? [];
  const lines: string[] = [];
  let line = "";
  for (const piece of pieces) {
    const next = line + piece;
    if (ctx.measureText(next.trimEnd()).width <= max || !line.trim()) line = next;
    else {
      lines.push(line.trimEnd());
      line = piece.trim() ? piece : "";
    }
  }
  if (line.trim()) lines.push(line.trimEnd());
  const kept = lines.slice(0, limit);
  if (lines.length > limit) kept[limit - 1] = `${kept[limit - 1]}…`;
  // A single word wider than the column (a long name) is cut to fit.
  return kept.map((l) => {
    let s = l;
    while (s.length > 1 && ctx.measureText(s).width > max) s = `${s.slice(0, -2)}…`;
    return s;
  });
}

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

/** Draws the background: the theme's color, and on the right third the name, role, QR code and link. */
function drawBackground(canvas: HTMLCanvasElement, page: PageView) {
  const c = cardOf(page);
  const ctx = canvas.getContext("2d")!;
  const bg = page.theme.bg.colors[0] ?? "#ffffff";
  const ink = contrast(bg, page.theme.text) >= 4.5 ? page.theme.text : contrast(bg, "#111111") >= contrast(bg, "#ffffff") ? "#111111" : "#ffffff";
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  ctx.textBaseline = "top";
  // A long name gets smaller before it's cut: two lines at 64 or 56 pixels, else three at 48 (wrap cuts the rest).
  let size = 64;
  let name: string[] = [];
  for (const [px, most] of [[64, 2], [56, 2], [48, 3]] as const) {
    size = px;
    ctx.font = `700 ${px}px ${FONT}`;
    name = wrap(ctx, c.name, COL.w, most);
    if (wrap(ctx, c.name, COL.w, 9).length <= most) break;
  }
  const lineH = Math.round(size * 1.19);
  ctx.font = `500 36px ${FONT}`;
  const role = c.role ? wrap(ctx, c.role, COL.w, 2) : [];
  const QR = 280;
  const height = name.length * lineH + (role.length ? 14 + role.length * 46 : 0) + 44 + QR + 28 + 40;
  let y = Math.max(60, (H - height) / 2);

  ctx.fillStyle = ink;
  ctx.font = `700 ${size}px ${FONT}`;
  for (const l of name) (ctx.fillText(l, COL.x, y), (y += lineH));
  if (role.length) {
    y += 14;
    ctx.globalAlpha = 0.82;
    ctx.font = `500 36px ${FONT}`;
    for (const l of role) (ctx.fillText(l, COL.x, y), (y += 46));
    ctx.globalAlpha = 1;
  }
  y += 44;

  // The page's QR code (the one Share shows, so scans count in Stats), drawn square by square on a white tile.
  const qr = qrcode(0, "M");
  qr.addData(`${c.url}?src=qr`);
  qr.make();
  const n = qr.getModuleCount();
  const pad = 20;
  const cell = Math.floor((QR - pad * 2) / n);
  const tile = cell * n + pad * 2;
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.roundRect(COL.x, y, tile, tile, 24);
  ctx.fill();
  ctx.fillStyle = "#000000";
  for (let r = 0; r < n; r++) for (let col = 0; col < n; col++) if (qr.isDark(r, col)) ctx.fillRect(COL.x + pad + col * cell, y + pad + r * cell, cell, cell);
  y += tile + 28;

  ctx.fillStyle = ink;
  ctx.font = `600 34px ${FONT}`;
  ctx.fillText(wrap(ctx, c.label, COL.w, 1)[0] ?? c.label, COL.x, y);
}

/** Video-call background: a 1920×1080 PNG drawn here from the page, with a preview and a download. */
export function CallBackground({ page }: { page: PageView }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (canvas.current) drawBackground(canvas.current, page);
  }, [page]);

  function download() {
    canvas.current?.toBlob((blob) => {
      if (!blob) return;
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href;
      a.download = `stomp-${page.handle}-background.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
    }, "image/png");
  }

  return (
    <div className="grid gap-3">
      <canvas ref={canvas} width={W} height={H} className="aspect-video h-auto w-full rounded-xl ring-1 ring-black/10" aria-label="Preview of your video-call background" />
      <p className="text-sm text-neutral-500">For Zoom, Google Meet and Teams. Your name, QR code and link sit to the side, where you're not. It looks backwards to you in the preview. Everyone else sees it the right way.</p>
      <Button size="sm" variant="secondary" className="justify-self-start" onClick={download}>
        <UiIcon name="download" className="size-4" /> Download background
      </Button>
    </div>
  );
}

/** "Use your card everywhere", under Share: each tool opens in place. */
export function CardEverywhere({ page }: { page: PageView }) {
  const [open, setOpen] = useState<"signature" | "background" | null>(null);
  const row = (id: "signature" | "background", title: string, detail: string) => (
    <button
      type="button"
      aria-expanded={open === id}
      onClick={() => setOpen(open === id ? null : id)}
      className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left ring-1 ring-black/10 hover:ring-black/25"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold">{title}</span>
        <span className="block text-xs text-neutral-500">{detail}</span>
      </span>
      <UiIcon name="chevronRight" className={cx("size-4 shrink-0 text-neutral-500", open === id && "rotate-90")} />
    </button>
  );
  return (
    <section className="grid w-full min-w-0 gap-2">
      <h3 className="text-xs font-bold uppercase tracking-wider text-neutral-500">Use your card everywhere</h3>
      {row("signature", "Email signature", "Your card at the bottom of every email.")}
      {open === "signature" && <EmailSignature page={page} />}
      {row("background", "Video-call background", "Your name and QR code behind you on calls.")}
      {open === "background" && <CallBackground page={page} />}
    </section>
  );
}
