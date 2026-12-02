import { KIT_SECTION_NAMES } from "../../shared/kit";
import type { PageView } from "../services/pages";
import { pageUrl } from "./machine";
import { PdfDoc, textWidth } from "./pdf";
import { type KitNumbers, kitContact, kitStats } from "./profile";

const GRAY = "#6b7280";
const BOX = "#f4f4f5";
const LINK = "#1d4ed8";

/**
 * The media kit as a PDF: the page's colors in the header, then the same sections in the same order as
 * /<handle>/kit. Built by the Worker with no browser or library (see pdf.ts).
 */
export function kitPdf(page: PageView, origin: string, numbers: KitNumbers): Uint8Array {
  const doc = new PdfDoc();
  const kit = page.settings.kit;
  const name = page.displayName || page.handle;
  const kitUrl = `${pageUrl(page, origin)}/kit`;
  const M = 54;
  const W = doc.width - 2 * M;
  const bottom = doc.height - 64;
  const bg = page.theme.bg.colors[0] ?? "#111111";
  const fg = page.theme.text;

  const footer = () => {
    const label = kitUrl.replace(/^https?:\/\//, "");
    doc.text(label, M, doc.height - 30, 9, { color: GRAY });
    doc.link(M, doc.height - 40, textWidth(label, 9), 14, kitUrl);
    const made = "Made with stomp.to";
    doc.text(made, doc.width - M - textWidth(made, 9), doc.height - 30, 9, { color: GRAY });
  };

  // Header band in the page's colors.
  const headline = doc.wrap(kit.headline, 13, W);
  const band = 104 + headline.length * 18;
  doc.rect(0, 0, doc.width, band, bg);
  doc.text("MEDIA KIT", M, 42, 9, { bold: true, color: fg });
  doc.text(name, M, 76, 28, { bold: true, color: fg });
  let y = 98;
  for (const line of headline) {
    doc.text(line, M, y, 13, { color: fg });
    y += 18;
  }
  y = band + 34;

  const ensure = (h: number) => {
    if (y + h <= bottom) return;
    footer();
    doc.addPage();
    y = 56;
  };
  const heading = (title: string) => {
    ensure(48);
    doc.text(title.toUpperCase(), M, y, 10, { bold: true, color: GRAY });
    y += 16;
  };
  const paragraph = (text: string, size = 11) => {
    for (const line of doc.wrap(text, size, W)) {
      ensure(size + 6);
      doc.text(line, M, y + size, size);
      y += size + 5;
    }
  };

  const about = kit.about || page.bio;
  if (about) {
    paragraph(about, 12);
    y += 26;
  }

  const stats = kitStats(kit, numbers);
  const contact = kitContact(page, origin);
  for (const section of kit.order) {
    if (section === "stats" && stats.length) {
      heading(KIT_SECTION_NAMES.stats);
      const cols = 3;
      const gap = 12;
      const boxW = (W - gap * (cols - 1)) / cols;
      const boxH = 70;
      for (let i = 0; i < stats.length; i += cols) {
        ensure(boxH + gap);
        stats.slice(i, i + cols).forEach((s, j) => {
          const x = M + j * (boxW + gap);
          doc.rect(x, y, boxW, boxH, BOX);
          doc.text(s.value, x + 12, y + 32, 20, { bold: true });
          doc.wrap(s.label, 9, boxW - 24)
            .slice(0, 2)
            .forEach((line, k) => doc.text(line, x + 12, y + 48 + k * 11, 9, { color: GRAY }));
        });
        y += boxH + gap;
      }
      y += 14;
    }
    if (section === "partners" && kit.partners.length) {
      heading(KIT_SECTION_NAMES.partners);
      paragraph(kit.partners.join("  ·  "));
      y += 18;
    }
    if (section === "rates" && kit.rates.length) {
      heading(KIT_SECTION_NAMES.rates);
      for (const r of kit.rates) {
        const priceW = textWidth(r.price, 11, true);
        const lines = doc.wrap(r.item, 11, W - priceW - 24);
        const h = lines.length * 15 + 12;
        ensure(h);
        lines.forEach((line, k) => doc.text(line, M, y + 14 + k * 15, 11));
        doc.text(r.price, M + W - priceW, y + 14, 11, { bold: true });
        doc.rect(M, y + h - 2, W, 0.7, "#e5e7eb");
        y += h + 4;
      }
      y += 14;
    }
    if (section === "contact" && contact) {
      heading(KIT_SECTION_NAMES.contact);
      ensure(24);
      const label = contact.label;
      doc.text(label, M, y + 14, 12, { bold: true, color: LINK });
      doc.link(M, y, textWidth(label, 12, true), 18, contact.href);
      y += 36;
    }
  }
  footer();
  return doc.toBytes({ title: `${name} media kit` });
}
