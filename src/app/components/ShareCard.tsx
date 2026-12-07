import qrcode from "qrcode-generator";
import { useEffect, useMemo, useState } from "react";
import type { PageView } from "../api";
import { CardEverywhere } from "./CardExtras";
import { Button, Card, CopyButton, cx, Segmented, Toggle, UiIcon } from "./ui";

/**
 * The QR code as SVG. With a logo, the code uses the highest error correction and the middle is
 * covered by a white tile holding the image, so phones still read it.
 */
function qrSvg(text: string, dark: string, logo: string | null): { svg: string; size: number } {
  const qr = qrcode(0, logo ? "H" : "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const margin = 2;
  const size = n + margin * 2;
  let path = "";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) path += `M${c + margin} ${r + margin}h1v1h-1z`;
  const tile = Math.round(n * 0.24);
  const at = (size - tile) / 2;
  const middle = logo
    ? `<rect x="${at - 0.6}" y="${at - 0.6}" width="${tile + 1.2}" height="${tile + 1.2}" rx="${tile / 4}" fill="#ffffff"/>` +
      `<clipPath id="l"><rect x="${at}" y="${at}" width="${tile}" height="${tile}" rx="${tile / 5}"/></clipPath>` +
      `<image href="${logo}" x="${at}" y="${at}" width="${tile}" height="${tile}" preserveAspectRatio="xMidYMid slice" clip-path="url(#l)"/>`
    : "";
  return {
    size,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${path}" fill="${dark}"/>${middle}</svg>`,
  };
}

/** Relative luminance, for keeping QR colors dark enough to scan on white. */
function luminance(hex: string): number {
  const v = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
const scansOnWhite = (hex: string) => /^#[0-9a-f]{6}$/i.test(hex) && 1.05 / (luminance(hex) + 0.05) >= 4.5;

const QR_COLORS = ["#0a0a0a", "#1e3a8a", "#6d28d9", "#be123c", "#047857"];

/** Reads an image from our own server into a data URL, so the downloaded SVG carries it. */
async function asDataUrl(src: string): Promise<string | null> {
  try {
    const blob = await (await fetch(src)).blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

function download(name: string, href: string) {
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  a.click();
}

export function ShareCard({ page }: { page: PageView }) {
  return (
    <Card title="Share" description="Put this link in your bio everywhere. Print the QR code on merch, flyers and business cards.">
      <ShareContent page={page} />
    </Card>
  );
}

/** The link, copy button and QR code downloads, without a card around them. */
export function ShareContent({ page }: { page: PageView }) {
  // The link to share is the page's own domain when it has one; QR codes keep the site's address, so printed codes
  // still work if the domain ever stops.
  const home = `${location.origin}/${page.handle}`;
  const url = page.domain ? `https://${page.domain}` : home;
  const themeColor = page.theme.button.color;
  const colors = scansOnWhite(themeColor) && !QR_COLORS.includes(themeColor.toLowerCase()) ? [themeColor, ...QR_COLORS] : QR_COLORS;
  const [color, setColor] = useState(colors[0]!);
  const [withPhoto, setWithPhoto] = useState(!!page.avatarUrl);
  const [photo, setPhoto] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    if (page.avatarUrl) void asDataUrl(page.avatarUrl).then((d) => current && setPhoto(d));
    else setPhoto(null);
    return () => {
      current = false;
    };
  }, [page.avatarUrl]);
  // With a contact card, the QR code can save the contact instead: the phone's camera opens the contact file.
  const hasContact = page.blocks.some((b) => b.type === "contact" && b.visible);
  const [qrFor, setQrFor] = useState<"page" | "contact">("page");
  const forContact = hasContact && qrFor === "contact";
  // The page code points at ?src=qr, so scans show in Stats; the address bar drops the marker after counting.
  const qrText = forContact ? `${home}/contact.vcf?src=qr` : `${home}?src=qr`;
  const fileName = forContact ? `stomp-${page.handle}-contact-qr` : `stomp-${page.handle}-qr`;
  const { svg, size } = useMemo(() => qrSvg(qrText, color, withPhoto ? photo : null), [qrText, color, withPhoto, photo]);
  const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

  async function downloadPng() {
    const img = new Image();
    img.src = svgUrl;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size * 24;
    const ctx = canvas.getContext("2d")!;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    download(`${fileName}.png`, canvas.toDataURL("image/png"));
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col items-center gap-5 sm:flex-row sm:items-start">
        <img src={svgUrl} alt={forContact ? "QR code that saves your contact card" : `QR code for ${home}`} className="size-36 shrink-0 rounded-2xl ring-1 ring-black/5" />
        <div className="flex w-full min-w-0 flex-col gap-3">
          {hasContact && (
            <Segmented
              label="What the QR code opens"
              value={qrFor}
              options={[
                { value: "page", label: "Page QR code" },
                { value: "contact", label: "Contact QR code" },
              ]}
              onChange={setQrFor}
            />
          )}
          {forContact && <p className="text-sm text-neutral-500">Scanning it with a phone camera saves your contact card. Good for business cards and booths.</p>}
          <div className="flex items-center gap-2 rounded-xl bg-neutral-100 py-1.5 pl-3.5 pr-1.5">
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">{url.replace(/^https?:\/\//, "")}</span>
            <CopyButton text={url} />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" onClick={() => void downloadPng()}>
              <UiIcon name="download" className="size-4" /> QR as PNG
            </Button>
            <Button variant="secondary" size="sm" onClick={() => download(`${fileName}.svg`, svgUrl)}>
              <UiIcon name="download" className="size-4" /> QR as SVG
            </Button>
            <a href={url} target="_blank" rel="noreferrer" className="inline-flex h-8 items-center gap-2 rounded-full px-3 text-sm font-semibold text-neutral-600 hover:bg-neutral-100">
              <UiIcon name="external" className="size-4" /> Open page
            </a>
          </div>
        </div>
      </div>
      <CardEverywhere page={page} />
    </div>
  );
}
