/**
 * A small PDF writer for one-page-or-so documents (the media kit): text in Helvetica, filled
 * rectangles and links. PDF's built-in fonts need no embedding, so files are tiny and need no library.
 * Text is WinAnsi: accented Latin letters and common punctuation work; other characters are dropped.
 */

// Advance widths (per 1000) for ASCII 32-126, from the standard Helvetica font metrics.
const HELVETICA = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const HELVETICA_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];

const WIN_ANSI: Record<string, number> = { "€": 0x80, "‚": 0x82, ƒ: 0x83, "„": 0x84, "…": 0x85, "†": 0x86, "‡": 0x87, ˆ: 0x88, "‰": 0x89, Š: 0x8a, "‹": 0x8b, Œ: 0x8c, Ž: 0x8e, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97, "˜": 0x98, "™": 0x99, š: 0x9a, "›": 0x9b, œ: 0x9c, ž: 0x9e, Ÿ: 0x9f };

/** Letters that don't break down into a base letter and an accent. */
const LOOKALIKE: Record<string, string> = { Ł: "L", ł: "l", Đ: "D", đ: "d", ı: "i", Ø: "O", ø: "o", Ħ: "H", ħ: "h" };

/** Text as WinAnsi codes: Latin-1 as is, a few extra symbols, accents stripped from the rest, others dropped. */
export function winAnsi(text: string): number[] {
  const out: number[] = [];
  for (const ch of text.replace(/\s+/g, " ")) {
    const code = ch.codePointAt(0)!;
    if (code >= 32 && code < 127) out.push(code);
    else if (code >= 160 && code <= 255) out.push(code);
    else if (WIN_ANSI[ch]) out.push(WIN_ANSI[ch]);
    else if (LOOKALIKE[ch]) out.push(LOOKALIKE[ch].charCodeAt(0));
    else {
      const plain = ch.normalize("NFKD").replace(/[̀-ͯ]/g, "");
      for (const p of plain) if (p.codePointAt(0)! >= 32 && p.codePointAt(0)! < 127) out.push(p.codePointAt(0)!);
    }
  }
  return out;
}

const widthOf = (codes: number[], size: number, bold: boolean) => (codes.reduce((w, c) => w + ((c >= 32 && c < 127 ? (bold ? HELVETICA_BOLD : HELVETICA)[c - 32] : 556) ?? 556), 0) * size) / 1000;
export const textWidth = (text: string, size: number, bold = false) => widthOf(winAnsi(text), size, bold);

const pdfString = (codes: number[]) =>
  "(" + codes.map((c) => (c === 0x28 || c === 0x29 || c === 0x5c ? `\\${String.fromCharCode(c)}` : c < 127 ? String.fromCharCode(c) : `\\${c.toString(8).padStart(3, "0")}`)).join("") + ")";

/** "#rrggbb" → "r g b" in 0–1 for PDF color operators. */
const rgb = (hex: string) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1]!, 16) : 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => (v / 255).toFixed(3)).join(" ");
};
const num = (n: number) => (Math.round(n * 100) / 100).toString();

type PdfPage = { ops: string[]; links: { x: number; y: number; w: number; h: number; url: string }[] };

/** Letter-size pages; coordinates are from the top-left, in points, and turned around when written. */
export class PdfDoc {
  readonly width = 612;
  readonly height = 792;
  private pages: PdfPage[] = [];
  constructor() {
    this.addPage();
  }
  get page() {
    return this.pages[this.pages.length - 1]!;
  }
  addPage() {
    this.pages.push({ ops: [], links: [] });
  }
  rect(x: number, top: number, w: number, h: number, color: string) {
    this.page.ops.push(`${rgb(color)} rg ${num(x)} ${num(this.height - top - h)} ${num(w)} ${num(h)} re f`);
  }
  text(text: string, x: number, baseline: number, size: number, opts: { bold?: boolean; color?: string } = {}) {
    const codes = winAnsi(text);
    if (!codes.length) return;
    this.page.ops.push(`BT ${rgb(opts.color ?? "#111111")} rg /${opts.bold ? "F2" : "F1"} ${num(size)} Tf ${num(x)} ${num(this.height - baseline)} Td ${pdfString(codes)} Tj ET`);
  }
  link(x: number, top: number, w: number, h: number, url: string) {
    this.page.links.push({ x, y: this.height - top - h, w, h, url });
  }
  /** Splits text into lines that fit `max` points wide. */
  wrap(text: string, size: number, max: number, bold = false): string[] {
    const lines: string[] = [];
    for (const para of text.split(/\n+/)) {
      let line = "";
      for (const word of para.split(/\s+/).filter(Boolean)) {
        const next = line ? `${line} ${word}` : word;
        if (textWidth(next, size, bold) <= max || !line) line = next;
        else {
          lines.push(line);
          line = word;
        }
      }
      if (line) lines.push(line);
    }
    return lines;
  }

  toBytes(info: { title: string }): Uint8Array {
    const objects: string[] = [];
    const add = (body: string) => objects.push(body) && objects.length;
    const catalog = add("");
    const pagesObj = add("");
    const f1 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    const f2 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    const kids: number[] = [];
    for (const p of this.pages) {
      const stream = p.ops.join("\n");
      const contents = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
      const annots = p.links.map((l) => add(`<< /Type /Annot /Subtype /Link /Rect [${num(l.x)} ${num(l.y)} ${num(l.x + l.w)} ${num(l.y + l.h)}] /Border [0 0 0] /A << /S /URI /URI ${pdfString(winAnsi(l.url))} >> >>`));
      kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${this.width} ${this.height}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${contents} 0 R${annots.length ? ` /Annots [${annots.map((a) => `${a} 0 R`).join(" ")}]` : ""} >>`));
    }
    objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
    objects[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
    const infoObj = add(`<< /Title ${pdfString(winAnsi(info.title))} /Producer (stomp.to) >>`);
    let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
    const offsets: number[] = [];
    objects.forEach((body, i) => {
      offsets.push(out.length);
      out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    });
    const xref = out.length;
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /Info ${infoObj} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Uint8Array.from(out, (c) => c.charCodeAt(0) & 0xff);
  }
}
