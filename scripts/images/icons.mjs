// Renders stomp.to's raster icons from public/favicon.svg with the locally installed Google Chrome and ffmpeg:
//   public/favicon.ico   16, 32 and 48 px, with favicon.svg's rounded corners (PNG images in an ICO file)
//   public/icon-48.png   48 px, a full square (the MCP servers' smallest icon)
//   public/icon-192.png  192 px, a full square (Android and Google Search round or crop it themselves)
//   public/icon-512.png  512 px, a full square (the web manifest, the MCP servers' icons, ChatGPT's connector logo)
// public/site.webmanifest lists the PNGs; it's written by hand. No npm packages: Chrome draws every size once, side by
// side on one transparent sheet, ffmpeg cuts them apart, and Node writes the ICO.
// Usage, from the repo root: node scripts/images/icons.mjs
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const rounded = readFileSync("public/favicon.svg", "utf8");
// The same mark on a full square: app platforms (and iOS, see icon.html) round the corners themselves.
const square = rounded.replace(' rx="16"', "");
if (square === rounded) throw new Error('public/favicon.svg no longer has rx="16" on its square; update scripts/images/icons.mjs');

/** Every image, left to right on the sheet: the ICO's three sizes, then the PNG files. */
const ICONS = [
  { svg: rounded, size: 16, ico: true },
  { svg: rounded, size: 32, ico: true },
  { svg: rounded, size: 48, ico: true },
  { svg: square, size: 48, out: "public/icon-48.png" },
  { svg: square, size: 192, out: "public/icon-192.png" },
  { svg: square, size: 512, out: "public/icon-512.png" },
];
let x = 0;
for (const icon of ICONS) [icon.x, x] = [x, x + icon.size];
const [width, height] = [x, Math.max(...ICONS.map((i) => i.size))];

const dir = mkdtempSync(join(tmpdir(), "stomp-icons-"));

/** A PNG's width and height, from its IHDR chunk. */
const dimensions = (png) => [png.readUInt32BE(16), png.readUInt32BE(20)];

/** One sheet with every icon at its exact pixel size, transparent wherever the SVG leaves it so. */
function renderSheet() {
  const html = join(dir, "sheet.html");
  const png = join(dir, "sheet.png");
  const placed = ICONS.map((i) => i.svg.replace("<svg ", `<svg style="left:${i.x}px;width:${i.size}px;height:${i.size}px" `)).join("");
  writeFileSync(html, `<!doctype html><style>html,body{margin:0;background:transparent}svg{position:absolute;top:0;display:block}</style>${placed}`);
  const args = ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", "--default-background-color=00000000", `--window-size=${width},${height}`, `--screenshot=${png}`, `file://${html}`];
  try {
    execFileSync(CHROME, args, { stdio: "ignore", timeout: 120_000 });
  } catch (error) {
    // Headless Chrome sometimes fails to shut down cleanly after writing the screenshot; the file is what counts.
    if (!existsSync(png)) throw error;
  }
  const sheet = readFileSync(png);
  const [w, h] = dimensions(sheet);
  if (w !== width || h !== height) throw new Error(`Chrome rendered a ${w}x${h} sheet, not ${width}x${height}`);
  return png;
}

/** Cuts one icon out of the sheet: RGBA for the rounded ones, plain RGB for the full squares. */
function cut(sheet, { x, size, ico }) {
  const png = join(dir, `${x}.png`);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", sheet, "-vf", `crop=${size}:${size}:${x}:0`, "-pix_fmt", ico ? "rgba" : "rgb24", png]);
  const data = readFileSync(png);
  const [w, h] = dimensions(data);
  if (w !== size || h !== size) throw new Error(`ffmpeg cut ${w}x${h}, not ${size}x${size}`);
  return data;
}

/** An ICO file holding PNG images (Windows Vista and later, every current browser, and Google's crawler read these). */
function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(0, 0); // reserved
  head.writeUInt16LE(1, 2); // 1: icon
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, data }, i) => {
    const at = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, at); // width (0 means 256)
    head.writeUInt8(size >= 256 ? 0 : size, at + 1); // height
    head.writeUInt8(0, at + 2); // no palette
    head.writeUInt8(0, at + 3); // reserved
    head.writeUInt16LE(1, at + 4); // colour planes
    head.writeUInt16LE(32, at + 6); // bits per pixel
    head.writeUInt32LE(data.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...images.map((im) => im.data)]);
}

try {
  const sheet = renderSheet();
  const cuts = ICONS.map((icon) => ({ ...icon, data: cut(sheet, icon) }));
  writeFileSync("public/favicon.ico", ico(cuts.filter((c) => c.ico)));
  for (const c of cuts.filter((c) => c.out)) writeFileSync(c.out, c.data);
  console.log("Rendered public/favicon.ico and public/icon-48.png, icon-192.png and icon-512.png");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
