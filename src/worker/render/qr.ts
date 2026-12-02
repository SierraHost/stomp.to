import qrcode from "qrcode-generator";

/**
 * A QR code as a small SVG: black squares on white with a quiet zone, for the share sheet on public pages
 * (/<handle>/qr.svg). The editor's ShareCard draws its own, with the owner's colors and logo.
 */
export function qrSvg(text: string): string {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const margin = 2;
  const size = n + margin * 2;
  let path = "";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) path += `M${c + margin} ${r + margin}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

/**
 * The same QR code as a GIF, for email signatures: mail apps don't show SVG (/<handle>/qr.gif). Eight pixels a square
 * with a four-square quiet zone, sharp at the sizes signatures show it.
 */
export function qrGif(text: string): Uint8Array {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const url = qr.createDataURL(8, 32);
  const bin = atob(url.slice(url.indexOf(",") + 1));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}
