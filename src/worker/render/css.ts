import { FONT_LIST, fontFaceCss } from "../../shared/fonts";
import { headingFont, type Theme } from "../../shared/themes";
import { mediaUrl } from "../services/mediaBase";

/** Each font's CSS stack (web fonts first, then system fallbacks). */
export const FONT_STACKS = Object.fromEntries(FONT_LIST.map((f) => [f.id, f.stack])) as Record<Theme["font"], string>;

const HARD_SHADOW = "#0a0a0a";
export const BUTTON_RADIUS: Record<Theme["button"]["shape"], string> = { square: "6px", rounded: "16px", pill: "999px" };
const RADIUS = BUTTON_RADIUS;

/** WCAG relative luminance of a "#rrggbb" color. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

/**
 * Text color for something filled with the button color (the subscribe button, the photo initial). Outline
 * themes give buttons the same color for both, so the owner's text color is kept only when it reads well
 * (3:1, the WCAG minimum for large and bold text); otherwise near-black or white, whichever reads better.
 */
export function readableOn(fill: string, text: string): string {
  if (contrast(fill, text) >= 3) return text;
  return contrast(fill, "#0a0a0a") >= contrast(fill, "#ffffff") ? "#0a0a0a" : "#ffffff";
}

/** How a button looks in each style. Shared by public pages and the editor's previews so they match. */
export function buttonLook(b: Theme["button"]): { background: string; border: string; boxShadow: string; blur: boolean } {
  return {
    background: b.style === "outline" ? "transparent" : b.style === "soft" ? `color-mix(in srgb, ${b.color} 82%, transparent)` : b.color,
    // "shadow" is Linktree's hard-shadow look: a solid button with a dark outline and an offset shadow.
    border: b.style === "outline" ? `2px solid ${b.color}` : b.style === "shadow" ? `2px solid ${HARD_SHADOW}` : "2px solid transparent",
    boxShadow: b.style === "soft" ? "0 1px 2px rgb(0 0 0 / .06), 0 8px 24px rgb(0 0 0 / .10)" : b.style === "shadow" ? `4px 4px 0 ${HARD_SHADOW}` : "none",
    blur: b.style === "soft",
  };
}

export function background(theme: Theme): string {
  const [first = "#ffffff"] = theme.bg.colors;
  const d = theme.backdrop;
  // Previews show a photo or video background as its photo or still frame, darkened as on the page.
  if (d) return `linear-gradient(rgb(0 0 0 / ${d.dim / 100}), rgb(0 0 0 / ${d.dim / 100})), url(${mediaUrl(d.imageKey)}) ${d.focusX}% ${d.focusY}% / cover, ${first}`;
  return theme.bg.kind === "gradient" ? `linear-gradient(160deg, ${theme.bg.colors.join(", ")})` : first;
}

/**
 * How tall the layer behind the page is: the screen's height with the browser's toolbars hidden (100vh where lvh is
 * unknown). It never changes while someone scrolls, so on phones (iPhone Safari's toolbar grows and shrinks) the
 * background doesn't stretch, re-crop or jump. With the toolbars showing, its bottom just sits under them.
 */
const STEADY_HEIGHT = "height:100vh;height:100lvh";

/** The fixed layer behind a page with a photo or video background: blur, darkening and focal point. */
function backdropCss(theme: Theme): string {
  const d = theme.backdrop;
  if (!d) return "";
  const bleed = d.blur * 2;
  return `.backdrop{position:fixed;top:0;left:0;right:0;${STEADY_HEIGHT};z-index:-1;overflow:hidden;background:${theme.bg.colors[0] ?? "#000000"}}
.backdrop img,.backdrop video{position:absolute;top:-${bleed}px;left:-${bleed}px;width:calc(100% + ${bleed * 2}px);height:calc(100% + ${bleed * 2}px);object-fit:cover;object-position:${d.focusX}% ${d.focusY}%;${d.blur ? `filter:blur(${d.blur}px);` : ""}}
.backdrop::after{content:"";position:absolute;inset:0;background:rgb(0 0 0 / ${d.dim / 100})}`;
}

/**
 * A gradient background, painted on a fixed layer the size of the screen (see STEADY_HEIGHT) rather than on the page:
 * phone browsers ignore background-attachment: fixed and stretch a page background as the page and toolbar change.
 * Solid colors and photo backgrounds need no layer.
 */
function gradientCss(theme: Theme): string {
  if (theme.backdrop || theme.bg.kind !== "gradient") return "";
  return `body::before{content:"";position:fixed;top:0;left:0;right:0;${STEADY_HEIGHT};z-index:-1;pointer-events:none;background:${background(theme)}}`;
}

/**
 * Page CSS. Every interpolated value is a validated hex color or a fixed keyword from the Theme type. The page's
 * first color fills the whole canvas (so pulling past the top or bottom on a phone shows it too); a gradient or
 * photo sits over it on its own fixed layer.
 */
export function profileCss(theme: Theme): string {
  const b = theme.button;
  const solidText = readableOn(b.color, b.text);
  const look = buttonLook(b);
  const buttonBg = look.background;
  const buttonBorder = look.border;
  const buttonShadow = look.boxShadow;
  return `
${fontFaceCss([theme.font, headingFont(theme)])}
${backdropCss(theme)}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%;background:${theme.bg.colors[0] ?? (theme.backdrop ? "#000000" : "#ffffff")}}
body{margin:0;color:${theme.text};font-family:${FONT_STACKS[theme.font]};line-height:1.45;-webkit-font-smoothing:antialiased}
${gradientCss(theme)}
a{color:inherit}
main{max-width:600px;margin:0 auto;padding:56px 20px 32px;display:flex;flex-direction:column;align-items:center}
.avatar{width:104px;height:104px;border-radius:50%;object-fit:cover;display:block;box-shadow:0 0 0 4px color-mix(in srgb, ${theme.text} 10%, transparent)}
.avatar.initial{display:grid;place-items:center;background:${b.color};color:${solidText};font-size:44px;font-weight:700}
.avatar.shape-rounded{border-radius:28%}.avatar.shape-arch{border-radius:999px 999px 20px 20px}
.hero-img{display:block;width:100%;height:auto;aspect-ratio:4/3;object-fit:cover;border-radius:24px;margin-top:-24px;box-shadow:0 12px 40px rgb(0 0 0 / .18)}
.cover{display:block;width:100%;height:auto;aspect-ratio:3/1;object-fit:cover;border-radius:20px;margin-top:-24px}
.over-cover{margin-top:-56px}.over-cover .avatar{box-shadow:0 0 0 5px ${theme.bg.colors[0]}}
h1.has-logo{width:100%;margin-top:18px;line-height:0}.logo{display:block;margin:0 auto;max-width:min(280px,80%);max-height:96px;width:auto;height:auto;object-fit:contain}
h1,.section{font-family:${FONT_STACKS[headingFont(theme)]}}
h1{font-size:22px;font-weight:750;margin:16px 0 0;text-align:center;letter-spacing:-.01em;overflow-wrap:anywhere}
.vcheck{--vcheck-ink:${theme.bg.colors[0] ?? "#ffffff"};display:inline-grid;place-items:center;vertical-align:-3px;margin-left:6px;padding:2px;border:0;background:none;color:${theme.text};cursor:pointer;border-radius:999px}
h1.has-logo .vcheck{margin:8px auto 0;line-height:1}
.vcheck:focus-visible{outline:3px solid ${theme.text};outline-offset:2px}
.vnote{max-width:320px;margin:auto;padding:16px 18px;border:0;border-radius:16px;background:#fff;color:#111;box-shadow:0 20px 60px rgba(0,0,0,.35);font-size:14px;line-height:1.45;text-align:left}
.vnote::backdrop{background:rgba(0,0,0,.35)}
.vnote b{font-size:15px}.vnote p{margin:6px 0 0}.vnote a{color:inherit;font-weight:650}
.contact-sheet{width:calc(100% - 32px)}
.contact-sheet .contact-photo{display:block;width:64px;height:64px;border-radius:50%;object-fit:cover;margin:0 0 10px}
.contact-sheet ul{list-style:none;margin:12px 0 0;padding:0;display:grid;gap:8px}
.contact-sheet li{display:flex;align-items:center;gap:10px;min-height:44px;border-top:1px solid #eee;padding-top:8px;overflow-wrap:anywhere}
.contact-sheet li>:first-child{flex:1}
.contact-sheet li a,.contact-sheet li button,.contact-sheet form button{min-height:44px;display:inline-flex;align-items:center}
.contact-sheet button{font:inherit;font-weight:650;border:0;background:none;color:#2563eb;padding:0 4px;cursor:pointer}
.contact-sheet .contact-tip{color:#555;font-size:13px;margin-top:12px}
.contact-sheet form{text-align:right;margin-top:4px}
.bio{margin:6px 0 0;text-align:center;opacity:.82;max-width:420px;white-space:pre-line;overflow-wrap:anywhere}
.socials{display:flex;flex-wrap:wrap;justify-content:center;gap:6px;margin:18px 0 0;padding:0;list-style:none}
.socials a{display:grid;place-items:center;width:44px;height:44px;border-radius:50%;transition:transform .15s ease,background .15s ease}
.socials a:hover{transform:translateY(-2px);background:color-mix(in srgb, ${theme.text} 10%, transparent)}
.socials svg{width:26px;height:26px}
.blocks{width:100%;display:flex;flex-direction:column;gap:14px;margin:28px 0 0;padding:0;list-style:none}
.link{position:relative;display:flex;align-items:center;justify-content:center;min-height:60px;padding:14px 52px;border-radius:${RADIUS[b.shape]};background:${buttonBg};border:${buttonBorder};box-shadow:${buttonShadow};color:${b.text};text-decoration:none;font-weight:650;text-align:center;overflow-wrap:anywhere;-webkit-backdrop-filter:${b.style === "soft" ? "blur(12px)" : "none"};backdrop-filter:${b.style === "soft" ? "blur(12px)" : "none"};transition:transform .15s ease,box-shadow .15s ease}
.link span,h1,.bio,.section{text-wrap:balance}
.link:hover{transform:translateY(-2px) scale(1.01)}${b.style === "shadow" ? `\n.link:hover{transform:translate(-2px,-2px);box-shadow:6px 6px 0 ${HARD_SHADOW}}.link:active{transform:translate(2px,2px);box-shadow:2px 2px 0 ${HARD_SHADOW}}` : ""}
.link:active{transform:scale(.99)}
.link:focus-visible,.socials a:focus-visible,.badge:focus-visible{outline:3px solid ${theme.text};outline-offset:3px}
.link .icon{position:absolute;left:18px;top:50%;width:24px;height:24px;transform:translateY(-50%)}
.link .thumb{position:absolute;left:8px;top:50%;width:44px;height:44px;transform:translateY(-50%);object-fit:cover;border-radius:${b.shape === "pill" ? "50%" : b.shape === "square" ? "4px" : "10px"};background:color-mix(in srgb, ${b.text} 12%, transparent)}
.link.has-thumb{padding:14px 64px}
.link.card{flex-direction:column;align-items:stretch;gap:12px;padding:10px 10px 14px;border-radius:${b.shape === "square" ? "6px" : "24px"}}
.link.card .cardimg{display:block;width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:${b.shape === "square" ? "4px" : "16px"};background:color-mix(in srgb, ${b.text} 12%, transparent)}
.link.card span{padding:0 8px}
.lrail .rail{display:flex;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;padding:4px 2px 10px;margin:-4px -2px 0;scrollbar-width:thin;-webkit-overflow-scrolling:touch}
.link.tile{flex:0 0 min(46%,220px);scroll-snap-align:start;flex-direction:column;align-items:stretch;justify-content:flex-start;gap:10px;min-height:0;padding:8px 8px 12px;border-radius:${b.shape === "square" ? "6px" : "20px"};font-size:15px}
.link.tile:hover{transform:translateY(-2px)}
.link.tile .tileimg{display:block;width:100%;height:auto;aspect-ratio:1;object-fit:cover;border-radius:${b.shape === "square" ? "4px" : "14px"};background:color-mix(in srgb, ${b.text} 12%, transparent)}
.link.tile span{padding:0 4px}
.app .stores{display:none;margin:6px 0 0;text-align:center;font-size:14px;font-weight:600}.app .stores a{color:inherit}
@media (hover:hover) and (pointer:fine){.app .stores{display:block}}
.lockd summary{list-style:none;cursor:pointer}.lockd summary::-webkit-details-marker{display:none}
.lockd .unlock{margin-top:8px}.unlock-err{margin:6px 4px 0;font-size:14px;font-weight:600}
.anim-pulse,.anim-wobble,.anim-bounce{animation:5s ease-in-out infinite}
.anim-pulse{animation-name:a-pulse}.anim-wobble{animation-name:a-wobble}.anim-bounce{animation-name:a-bounce}
.anim-glow::before{content:"";position:absolute;inset:-5px;border-radius:inherit;box-shadow:0 0 22px 6px ${b.color};opacity:0;animation:a-glow 4.5s ease-in-out infinite;pointer-events:none;z-index:-1}
.anim-pulse:hover,.anim-wobble:hover,.anim-bounce:hover,.anim-glow:hover::before{animation-play-state:paused}
.music.anim-glow{position:relative}.music.anim-glow::before{border-radius:${b.shape === "pill" ? "28px" : RADIUS[b.shape]}}
@keyframes a-pulse{0%,16%,100%{transform:scale(1)}6%{transform:scale(1.045)}11%{transform:scale(.99)}}
@keyframes a-wobble{0%,16%,100%{transform:rotate(0)}3%{transform:rotate(-2deg)}6%{transform:rotate(1.8deg)}9%{transform:rotate(-1.2deg)}12%{transform:rotate(.6deg)}}
@keyframes a-bounce{0%,18%,100%{transform:translateY(0)}5%{transform:translateY(-8px)}9%{transform:translateY(0)}12%{transform:translateY(-3px)}15%{transform:translateY(0)}}
@keyframes a-glow{0%,40%,100%{opacity:0}18%{opacity:.75}}
.section{margin:14px 0 -2px;font-size:15px;font-weight:700;text-align:center;opacity:.9;overflow-wrap:anywhere}
.embed{border-radius:${b.shape === "square" ? "6px" : "16px"};overflow:hidden;background:rgb(0 0 0 / .08)}
.embed iframe{display:block;width:100%;border:0}
.embed.youtube iframe{aspect-ratio:16/9;height:auto}
.yt{position:relative;display:block;aspect-ratio:16/9;background:#000;overflow:hidden}
.yt img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transition:transform .3s ease}
.yt .play{position:absolute;left:50%;top:50%;width:68px;height:48px;transform:translate(-50%,-50%);filter:drop-shadow(0 2px 8px rgb(0 0 0/.35));transition:transform .15s ease}
.yt:hover img{transform:scale(1.03)}.yt:hover .play{transform:translate(-50%,-50%) scale(1.08)}
.yt:focus-visible{outline:3px solid ${theme.text};outline-offset:3px}
.embed.tiktok{align-self:center;width:min(100%,340px)}
.embed.tiktok iframe{aspect-ratio:9/16;height:auto}
.embed.instagram{background:#fff}
.link.spotlight,.music.spotlight details,.music.spotlight .one{box-shadow:0 0 0 3px color-mix(in srgb, ${theme.text} 30%, transparent),0 12px 32px color-mix(in srgb, ${b.color} 45%, transparent)}
.link.spotlight{min-height:72px;font-size:17px;overflow:hidden}
.link.spotlight::after{content:"";position:absolute;inset:0;border-radius:inherit;background:linear-gradient(110deg,transparent 35%,rgb(255 255 255 / .3) 50%,transparent 65%);background-size:250% 100%;animation:shine 3.4s ease-in-out infinite;pointer-events:none}
@keyframes shine{0%{background-position:120% 0}55%,100%{background-position:-120% 0}}
.music details,.music .one{display:block;border-radius:${b.shape === "pill" ? "28px" : RADIUS[b.shape]};background:${buttonBg};border:${buttonBorder};box-shadow:${buttonShadow};color:${b.text};overflow:hidden;-webkit-backdrop-filter:${b.style === "soft" ? "blur(12px)" : "none"};backdrop-filter:${b.style === "soft" ? "blur(12px)" : "none"}}
.music summary,.music .one{display:flex;align-items:center;gap:12px;min-height:68px;padding:8px 12px 8px 8px;cursor:pointer;list-style:none;text-decoration:none;font-weight:650;transition:transform .15s ease}
.music summary::-webkit-details-marker{display:none}
.music .one:hover,.music summary:hover{transform:translateY(-1px)}
.music summary:focus-visible,.music .one:focus-visible,.music .services a:focus-visible{outline:3px solid ${theme.text};outline-offset:3px}
.music .cover{width:52px;height:52px;flex:none;display:grid;place-items:center;object-fit:cover;border-radius:${b.shape === "square" ? "4px" : "12px"};background:color-mix(in srgb, ${b.text} 18%, transparent);font-size:22px}
.music .what{flex:1;min-width:0;display:flex;flex-direction:column;text-align:left;line-height:1.25}
.music .what b,.music .what small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.music .what small{font-size:13px;font-weight:550;opacity:.75;margin-top:2px}
.music .listen{flex:none;font-size:13px;font-weight:700;padding:7px 12px;border-radius:999px;background:color-mix(in srgb, ${b.text} 16%, transparent)}
.music .services{display:flex;flex-direction:column;gap:4px;padding:2px 8px 8px}
.music .services a{display:flex;align-items:center;gap:12px;min-height:46px;padding:8px 12px;border-radius:12px;text-decoration:none;font-weight:600;background:color-mix(in srgb, ${b.text} 8%, transparent)}
.music .services a:hover{background:color-mix(in srgb, ${b.text} 16%, transparent)}
.music .services .icon{width:22px;height:22px;flex:none}
.music .services .go{margin-left:auto;font-size:13px;font-weight:650;opacity:.75}
.music .remind{display:flex;flex-direction:column;gap:6px;padding:4px 0 2px}
.music .remind .sub{background:color-mix(in srgb, ${b.text} 10%, transparent)}
.music .remind .also{display:flex;gap:10px;align-items:center;font-size:13px;font-weight:550;padding:2px 6px}
.music .remind .also input{width:18px;height:18px;margin:0;accent-color:${b.color}}
.music .remind .fine{margin:0;padding:0 6px 2px;font-size:12px;opacity:.7;text-align:left}
.music div.one{cursor:default}
.book .cover{width:40px;height:60px;border-radius:${b.shape === "square" ? "2px" : "6px"};margin:0 6px 0 4px}
.posts{display:flex;flex-direction:column;gap:10px}
.posts .section{margin:4px 0 0}
.posts .rail{display:flex;gap:12px;overflow-x:auto;scroll-snap-type:x mandatory;padding:2px 2px 8px;margin:0 -2px;scrollbar-width:thin;-webkit-overflow-scrolling:touch}
.posts iframe{flex:0 0 min(86%,330px);scroll-snap-align:center;border:0;border-radius:${b.shape === "square" ? "6px" : "16px"};background:#fff}
.posts iframe.tiktok{aspect-ratio:9/16;height:auto;background:#000}
.posts.single .rail{justify-content:center}
.shop{display:flex;flex-direction:column;gap:10px}
.shop .section{margin:4px 0 0}
.sgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.srail{display:flex;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;padding:2px 2px 8px;margin:0 -2px;scrollbar-width:thin;-webkit-overflow-scrolling:touch}
.srail .sitem{flex:0 0 min(44%,190px);scroll-snap-align:start}
.sitem{display:flex;flex-direction:column;overflow:hidden;border-radius:${b.shape === "square" ? "6px" : "16px"};background:${buttonBg};border:${buttonBorder};box-shadow:${buttonShadow};color:${b.text};text-decoration:none;transition:transform .15s ease}
.sitem:hover{transform:translateY(-2px)}
.sitem .simg{display:block;aspect-ratio:1;background:color-mix(in srgb, ${b.text} 8%, transparent);overflow:hidden}
.sitem img{width:100%;height:100%;object-fit:cover;display:block}
.sitem .sinfo{display:grid;gap:3px;padding:10px 12px 12px;text-align:left}
.sitem .stitle{font-weight:650;font-size:14px;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.sitem .sprice{font-size:14px;font-weight:700}
.sitem s{opacity:.6;font-weight:500}
.sitem .ssold{font-size:12px;font-weight:700;opacity:.7}
@media (prefers-reduced-motion:reduce){.sitem,.sitem:hover{transition:none;transform:none}}
.pcard{display:flex;align-items:center;gap:12px;padding:10px 14px 10px 10px;border-radius:${b.shape === "square" ? "6px" : "18px"};background:${buttonBg};border:${buttonBorder};box-shadow:${buttonShadow};color:${b.text};text-decoration:none;transition:transform .15s ease}
.pcard:hover{transform:translateY(-2px)}
.pcard:focus-visible{outline:3px solid ${theme.text};outline-offset:3px}
.pcard .pimg{flex:none;width:72px;height:72px;border-radius:${b.shape === "square" ? "4px" : "12px"};object-fit:cover;background:color-mix(in srgb, ${b.text} 10%, transparent)}
.pcard .pinfo{flex:1;min-width:0;display:grid;gap:2px;text-align:left}
.pcard .ptitle{font-weight:650;line-height:1.3;overflow-wrap:anywhere}
.pcard .pprice{font-size:14px;font-weight:700}
.pcard s{opacity:.6;font-weight:500}
.pcard .pfrom{font-size:13px;opacity:.75}
.pcard .pbuy{flex:none;font-size:14px;font-weight:700;padding:8px 14px;border-radius:999px;background:color-mix(in srgb, ${b.text} 14%, transparent)}
.product.spotlight .pcard{box-shadow:0 0 0 3px color-mix(in srgb, ${theme.text} 30%, transparent),0 12px 32px color-mix(in srgb, ${b.color} 45%, transparent)}
@media (prefers-reduced-motion:reduce){.pcard,.pcard:hover{transition:none;transform:none}}
.pgrid{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;border-radius:${b.shape === "square" ? "6px" : "16px"};overflow:hidden}
.ptile{position:relative;display:block;aspect-ratio:1;background:color-mix(in srgb, ${theme.text} 8%, transparent);overflow:hidden}
.ptile img{width:100%;height:100%;object-fit:cover;display:block;transition:transform .2s}
.ptile:hover img{transform:scale(1.04)}
.ptile.plain{display:grid;place-items:center;font-size:12px;font-weight:600;opacity:.75}
.faq{display:flex;flex-direction:column;gap:10px}
.faq .section{margin:4px 0 0}
.faq details{border-radius:${b.shape === "pill" ? "28px" : RADIUS[b.shape]};background:${buttonBg};border:${buttonBorder};box-shadow:${buttonShadow};color:${b.text};overflow:hidden;-webkit-backdrop-filter:${b.style === "soft" ? "blur(12px)" : "none"};backdrop-filter:${b.style === "soft" ? "blur(12px)" : "none"}}
.faq summary{display:flex;align-items:center;gap:12px;min-height:56px;padding:12px 20px;cursor:pointer;list-style:none;font-weight:650;text-align:left}
.faq summary::-webkit-details-marker{display:none}
.feed{display:flex;flex-direction:column;gap:10px}
.feed .section{margin:4px 0 0}
.fitem{display:flex;align-items:center;gap:12px;min-height:56px;padding:10px 14px;border-radius:${b.shape === "pill" ? "22px" : RADIUS[b.shape]};background:${buttonBg};border:${buttonBorder};box-shadow:${buttonShadow};color:${b.text};text-decoration:none;text-align:left}
.fitem img{width:56px;height:56px;flex:none;border-radius:${b.shape === "square" ? "4px" : "12px"};object-fit:cover}
.ftext{display:flex;flex-direction:column;gap:3px;min-width:0}
.ftitle{font-weight:650;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.fitem time{font-size:12.5px;opacity:.7}
.ytfeed .rail{display:flex;gap:12px}
.ytfeed.many .rail{overflow-x:auto;scroll-snap-type:x mandatory;padding-bottom:8px;scrollbar-width:thin}
.ytfeed .ytv{flex:1 1 100%;min-width:0}
.ytfeed.many .ytv{flex:0 0 min(82%,300px);scroll-snap-align:center}
.ytfeed .vt{margin:6px 2px 0;font-size:13.5px;font-weight:600;line-height:1.3;text-align:left;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.faq summary::after{content:"+";margin-left:auto;font-size:22px;font-weight:500;line-height:1;opacity:.7;transition:transform .2s ease}
.faq details[open] summary::after{transform:rotate(45deg)}
.faq summary:focus-visible{outline:3px solid ${theme.text};outline-offset:3px}
.faq details p{margin:0;padding:0 20px 16px;white-space:pre-line;overflow-wrap:anywhere;opacity:.88}
.contact{display:flex;flex-direction:column;gap:10px}
.contact .section{margin:4px 0 0}
.times{padding:14px 20px;border-radius:${b.shape === "pill" ? "28px" : RADIUS[b.shape]};background:${buttonBg};border:${buttonBorder};box-shadow:${buttonShadow};color:${b.text};text-align:left;overflow-wrap:anywhere;-webkit-backdrop-filter:${b.style === "soft" ? "blur(12px)" : "none"};backdrop-filter:${b.style === "soft" ? "blur(12px)" : "none"}}
.times dl{margin:0;display:grid;grid-template-columns:max-content minmax(0,1fr);gap:10px 16px}
.times dl>div{display:contents}
.times dt{font-weight:700}
.times dd{margin:0;display:flex;flex-direction:column;gap:3px}
.times dd small{margin-left:2px;font-size:14px;opacity:.75}
.times .where,.times .zone{margin:12px 0 0;font-size:14px;opacity:.8}
.times .where+.zone{margin-top:2px}
.gallery{display:flex;flex-direction:column;gap:10px}
.gallery .section{margin:4px 0 0}
.gallery .rail{display:flex;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;padding:2px 2px 8px;margin:0 -2px;scrollbar-width:thin;-webkit-overflow-scrolling:touch}
.gallery a{flex:0 0 min(78%,300px);scroll-snap-align:center;border-radius:${b.shape === "square" ? "6px" : "16px"};overflow:hidden;background:color-mix(in srgb, ${theme.text} 8%, transparent)}
.gallery.single a{flex-basis:100%}
.gallery img{display:block;width:100%;height:auto;aspect-ratio:4/5;object-fit:cover}
.gallery.single img{aspect-ratio:auto;max-height:560px}
.gallery a:focus-visible{outline:3px solid ${theme.text};outline-offset:3px}
.reach{width:100%;display:flex;flex-direction:column;align-items:center;gap:10px;margin:32px 0 0}
.sub{width:100%;display:flex;gap:8px;padding:6px;border-radius:${RADIUS[b.shape]};background:color-mix(in srgb, ${theme.text} 8%, transparent)}
.sub input{flex:1;min-width:0;border:0;background:transparent;color:inherit;font:inherit;font-size:16px;padding:10px 12px;outline:0}
.sub input::placeholder{color:inherit;opacity:.6}
.sub-phone{flex-direction:column;align-items:stretch;gap:4px;padding:8px}
.sub-phone .tel{display:flex;gap:6px;border-top:1px solid color-mix(in srgb, ${theme.text} 12%, transparent);padding-top:4px}
.sub-phone select{border:0;background:transparent;color:inherit;font:inherit;font-size:15px;padding:10px 4px 10px 10px;max-width:96px}
.sub-phone select option{color:#111}
.sub-phone .consent{display:flex;gap:10px;align-items:flex-start;text-align:left;font-size:12px;line-height:1.4;opacity:.8;padding:4px 12px 6px}
.sub-phone .consent input{flex:none;width:18px;height:18px;margin:1px 0 0;padding:0;accent-color:${b.color}}
.sub-phone button{align-self:stretch}
.sub button{border:0;cursor:pointer;font:inherit;font-weight:700;padding:10px 16px;border-radius:${b.shape === "pill" ? "999px" : b.shape === "square" ? "4px" : "12px"};background:${b.color};color:${solidText}}
.sub:focus-within{outline:3px solid ${theme.text};outline-offset:2px}
.hp{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);opacity:0}
.msg{font-size:14px;font-weight:650;opacity:.8;text-underline-offset:3px}.msg:hover{opacity:1}
.foot{display:flex;flex-direction:column;align-items:center;gap:12px;margin-top:44px}
.report{font-size:12px;opacity:.5;text-decoration:none}.report:hover{opacity:.9;text-decoration:underline}
.cookie-link{border:0;background:none;color:inherit;font:inherit;font-size:12px;cursor:pointer;padding:0}
.consent-bar{position:fixed;left:12px;right:12px;bottom:max(12px, env(safe-area-inset-bottom));z-index:20;max-width:560px;margin:0 auto;padding:16px;border-radius:18px;background:#fff;color:#111;box-shadow:0 16px 48px rgba(0,0,0,.3);font-size:14px;line-height:1.45}
.consent-bar[hidden]{display:none}
.consent-bar p{margin:0 0 12px}
.consent-bar div{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.consent-bar button{min-height:44px;border-radius:999px;font:inherit;font-weight:700;cursor:pointer;border:1.5px solid #111}
.consent-bar button[data-consent="no"]{background:#fff;color:#111}
.consent-bar button[data-consent="yes"]{background:#111;color:#fff}
.consent-bar button:focus-visible{outline:3px solid #2563eb;outline-offset:2px}
.badge{display:inline-flex;align-items:center;gap:6px;padding:8px 14px;border-radius:999px;font-size:12.5px;font-weight:650;text-decoration:none;opacity:.75;background:color-mix(in srgb, ${theme.text} 8%, transparent)}
.badge:hover{opacity:1}
.share{position:fixed;top:14px;left:max(14px, env(safe-area-inset-left));z-index:6;width:40px;height:40px;border-radius:50%;border:0;display:grid;place-items:center;cursor:pointer;color:${theme.text};background:color-mix(in srgb, ${theme.text} 10%, transparent);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px)}
.share svg{width:18px;height:18px}
.sharesheet{width:min(340px, calc(100vw - 32px));max-height:calc(100% - 32px);box-sizing:border-box;border:0;border-radius:24px;padding:22px 20px 20px;text-align:center;color:${theme.text};background:${theme.bg.colors[0] ?? (theme.backdrop ? "#111111" : "#ffffff")};box-shadow:0 24px 60px rgba(0,0,0,.3)}
.sharesheet::backdrop{background:rgba(0,0,0,.45);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px)}
.sharesheet form{position:absolute;top:10px;right:10px;margin:0}
.ssclose{width:34px;height:34px;border-radius:50%;border:0;cursor:pointer;font-size:22px;line-height:1;color:${theme.text};background:color-mix(in srgb, ${theme.text} 10%, transparent)}
.ssname{margin:2px 40px 14px;font-weight:700;font-size:17px;overflow-wrap:anywhere}
.ssqr{display:block;width:100%;max-width:220px;height:auto;aspect-ratio:1;margin:0 auto;padding:12px;box-sizing:border-box;border-radius:18px;background:#fff}
.sshint{margin:12px 0 14px;font-size:13.5px;opacity:.75}
.sslink{display:flex;align-items:center;gap:8px;padding:6px 6px 6px 14px;border-radius:14px;background:color-mix(in srgb, ${theme.text} 8%, transparent);font-size:14px;text-align:left}
.sslink span{flex:1;min-width:0;overflow-wrap:anywhere}
.sslink button,.ssnative{border:0;cursor:pointer;font:inherit;font-weight:650;border-radius:10px;padding:8px 14px;color:${readableOn(theme.text, "#ffffff")};background:${theme.text}}
.ssnative{display:block;width:100%;margin-top:10px;padding:12px 14px;border-radius:14px}
.ssnative[hidden]{display:none}
.getown{position:absolute;top:10px;right:max(14px, env(safe-area-inset-right));z-index:5;height:32px;display:flex;flex-direction:row-reverse;align-items:center;gap:8px;padding:0 7px;border-radius:999px;text-decoration:none;white-space:nowrap;font-size:12.5px;font-weight:650;color:${theme.text};background:color-mix(in srgb, ${theme.text} 10%, transparent);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);filter:grayscale(1);opacity:.55;clip-path:inset(0px 0px 0px calc(100% - 32px) round 16px);transform-origin:right center;transition:clip-path .4s ease,filter .3s ease,opacity .3s ease,background-color .3s ease,color .3s ease,transform .3s ease}
.getown svg{width:18px;height:18px;flex:none}
.getown span{opacity:0;transition:opacity .3s ease}
.getown:hover,.getown:focus-visible,.getown.peek{clip-path:inset(-24px -24px -24px -24px round 40px);filter:none;opacity:1;color:#fff;background:#111;transform:scale(1.08);box-shadow:0 6px 18px rgba(0,0,0,.2)}
.getown:hover span,.getown:focus-visible span,.getown.peek span{opacity:1}
.getown:focus-visible{outline:2px solid #c6ff3d;outline-offset:-3px}
@media (prefers-reduced-motion:reduce){.getown,.getown span{transition:none}}
@media (max-width:380px){main{padding:48px 14px 28px}.link{padding:14px 44px;min-height:56px}.link.has-thumb{padding:14px 58px}.link.card{padding:8px 8px 12px}.link .icon{left:14px;width:22px;height:22px}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}.link.spotlight::after{animation:none;display:none}.anim-pulse,.anim-wobble,.anim-bounce,.anim-glow::before{animation:none}}
`;
}

/**
 * Extra CSS for a contact card in its Full card look, and for Swap contacts (its button and the prompt). Added only to
 * pages that use one of them, after profileCss, so every other page's CSS stays exactly as it was. It styles only its
 * own class names. The card takes the button look (its surface, border and shadow) and words that read on it, so it
 * suits every theme and photo background. Nothing in it moves or animates: the page holds still while it loads.
 */
export function cardCss(theme: Theme): string {
  const b = theme.button;
  const look = buttonLook(b);
  const outline = b.style === "outline";
  // What's under the words: the button color, or for an outline card (see-through) the page itself. Outline cards
  // keep the button's own text color, as outline links do: it was picked for the page.
  const under = outline ? (theme.bg.colors[0] ?? (theme.backdrop ? "#000000" : "#ffffff")) : b.color;
  const ink = outline ? b.text : readableOn(under, b.text);
  const onInk = readableOn(ink, under);
  // Over a photo background, an outline card is frosted in the page's own color, so its words read on any photo.
  const surface = outline ? (theme.backdrop ? `color-mix(in srgb, ${under} 62%, transparent)` : `color-mix(in srgb, ${b.color} 7%, transparent)`) : look.background;
  const blur = b.style === "soft" || (outline && theme.backdrop) ? "blur(12px)" : "none";
  const line = `color-mix(in srgb, ${ink} 16%, transparent)`;
  const radius = b.shape === "square" ? "8px" : "24px";
  const inner = b.shape === "pill" ? "999px" : b.shape === "square" ? "4px" : "14px";
  return `
.ccard{width:100%;padding:18px;border-radius:${radius};background:${surface};border:${look.border};box-shadow:${look.boxShadow};color:${ink};text-align:left;overflow-wrap:anywhere;-webkit-backdrop-filter:${blur};backdrop-filter:${blur}}
.ccard.lead{margin:14px 0 0}
.ccard.lead+.bio{margin-top:18px}
.ccard-head{display:flex;align-items:center;gap:14px}
.ccard-photo{flex:none;display:block;width:64px;height:64px;border-radius:50%;object-fit:cover;background:${line}}
.ccard-who{flex:1;min-width:0}
.ccard-name{margin:0;font-family:${FONT_STACKS[headingFont(theme)]};font-size:20px;font-weight:750;line-height:1.25;letter-spacing:-.01em;text-align:left;overflow-wrap:anywhere}
.ccard .vcheck{--vcheck-ink:${under};color:${ink};margin-left:4px}
.ccard-role{margin:3px 0 0;font-size:14.5px;font-weight:550;opacity:.8;line-height:1.35}
.ccard-logo{flex:none;display:block;width:72px;height:40px;object-fit:contain;object-position:right center}
.ccard-rows{list-style:none;margin:16px 0 0;padding:0;border-top:1px solid ${line}}
.ccard-rows li{display:flex;align-items:center;gap:10px;min-height:52px;padding:6px 0;border-bottom:1px solid ${line}}
.ccard-val{flex:1;min-width:0;font-size:15px;overflow-wrap:anywhere}
.ccard-go{flex:none;display:flex;gap:6px}
.ccard-go a{display:inline-flex;align-items:center;min-height:40px;padding:0 13px;border-radius:999px;background:color-mix(in srgb, ${ink} 12%, transparent);color:inherit;font-size:14px;font-weight:700;text-decoration:none}
.ccard-times{margin-top:6px}
.ccard .section{margin:14px 0 8px;text-align:left}
.ccard .times{padding:0;border:0;border-radius:0;background:none;box-shadow:none;color:inherit;-webkit-backdrop-filter:none;backdrop-filter:none}
.ccard-actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:16px}
.ccard-actions a{flex:1 1 10.5rem;display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:48px;padding:10px 14px;border-radius:${inner};font-weight:700;text-align:center;text-decoration:none}
.ccard-actions svg{flex:none;width:20px;height:20px}
.ccard-actions .csave{background:${ink};color:${onInk}}
.ccard-actions .swap{border:2px solid ${ink};color:${ink}}
.ccard a:focus-visible{outline:3px solid ${ink};outline-offset:2px}
.ccard-go a:hover,.ccard-actions a:hover{opacity:.88}
.swapask{width:calc(100% - 32px)}
.swapask-go{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.swapask-go a,.swapask-go button{flex:1 1 8rem;display:inline-flex;align-items:center;justify-content:center;min-height:46px;padding:0 14px;border-radius:999px;font:inherit;font-weight:700;text-decoration:none;cursor:pointer}
.swapask-go a{background:#111;color:#fff}
.swapask-go form{display:flex;flex:1 1 8rem;margin:0}
.swapask-go button{width:100%;border:1.5px solid #111;background:#fff;color:#111}
@media (max-width:380px){.ccard{padding:16px 14px}.ccard-photo{width:56px;height:56px}.ccard-logo{width:56px;height:32px}.ccard-head{gap:12px}}
`;
}

/** Extra CSS for a product's page and the thank-you page, in the seller's own look. */
export function storeCss(theme: Theme): string {
  const b = theme.button;
  const solidText = readableOn(b.color, b.text);
  const line = `1.5px solid color-mix(in srgb, ${theme.text} 25%, transparent)`;
  return `
.store{width:100%;display:flex;flex-direction:column;gap:16px}
.store .back{align-self:flex-start;display:inline-flex;align-items:center;gap:8px;font-size:14px;font-weight:650;opacity:.85;text-decoration:none}
.store .back img{width:28px;height:28px;border-radius:50%;object-fit:cover}
.store .back:hover{opacity:1}
.store h1{margin:0;text-align:left;font-size:26px;line-height:1.2}
.store .pics{display:flex;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;margin:0 -2px;padding:2px 2px 6px;scrollbar-width:thin}
.store .pics img{flex:0 0 100%;width:100%;aspect-ratio:1;object-fit:cover;border-radius:${b.shape === "square" ? "6px" : "20px"};scroll-snap-align:center;background:color-mix(in srgb, ${theme.text} 8%, transparent)}
.store .pics.many img{flex-basis:88%}
.store .price{margin:0;font-size:20px;font-weight:750}
.store .price s{font-size:16px;font-weight:500;opacity:.6}
.store .price small{display:block;font-size:14px;font-weight:500;opacity:.75}
.store .desc{margin:0;white-space:pre-line;overflow-wrap:anywhere;opacity:.92}
.store .policy{margin:0;font-size:14px;opacity:.8}
.store .note{margin:0;white-space:pre-line;overflow-wrap:anywhere}
.store .note a{font-weight:650}
.sheet{display:flex;flex-direction:column;gap:14px;padding:16px;border-radius:${b.shape === "square" ? "6px" : "20px"};background:color-mix(in srgb, ${theme.text} 8%, transparent)}
.sheet fieldset{border:0;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:8px}
.sheet legend{font-weight:650;margin:0 0 8px;padding:0}
.sheet .choice{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:8px 14px;border-radius:999px;border:${line};font-weight:650;cursor:pointer}
.sheet .choice input{accent-color:${b.color}}
.sheet .field{display:grid;gap:6px;font-size:14px;font-weight:650;width:100%}
.sheet .field input{font:inherit;font-size:16px;font-weight:400;padding:11px 12px;border-radius:12px;border:${line};background:transparent;color:inherit;width:100%}
.sheet .field input::placeholder{color:inherit;opacity:.55}
.sheet .check{display:flex;gap:10px;align-items:flex-start;font-size:14px;line-height:1.4;cursor:pointer}
.sheet .check input{flex:none;width:20px;height:20px;margin:0;accent-color:${b.color}}
.sheet button{border:0;cursor:pointer;font:inherit;font-size:17px;font-weight:700;min-height:52px;padding:12px 18px;border-radius:${RADIUS[b.shape]};background:${b.color};color:${solidText}}
.sheet button:focus-visible,.sheet input:focus-visible{outline:3px solid ${theme.text};outline-offset:2px}
.sheet .err{margin:0;font-weight:650}
.sheet .fine{margin:0;font-size:13px;opacity:.75;text-align:center}
.closed{margin:0;padding:16px;border-radius:${b.shape === "square" ? "6px" : "20px"};background:color-mix(in srgb, ${theme.text} 8%, transparent);font-weight:700;text-align:center}
.closed small{display:block;font-weight:500;opacity:.8;margin-top:4px}
.files{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.files a{display:flex;justify-content:space-between;gap:12px;align-items:center;min-height:52px;padding:12px 16px;border-radius:${RADIUS[b.shape]};background:${b.color};color:${solidText};font-weight:700;text-decoration:none;overflow-wrap:anywhere}
.files small{font-weight:500;opacity:.85;white-space:nowrap}
`;
}

/** Extra CSS for the media kit page, in the page's own look. */
export function kitCss(theme: Theme): string {
  const b = theme.button;
  const look = buttonLook(b);
  const card = `border-radius:${b.shape === "pill" ? "22px" : RADIUS[b.shape]};background:${look.background};border:${look.border};box-shadow:${look.boxShadow};color:${b.text}`;
  return `
.kit .headline{margin:4px 0 0;font-size:16px;font-weight:600;opacity:.85;text-align:center}
.kit section{width:100%;margin-top:28px}
.kit h2{font-size:13px;letter-spacing:.06em;text-transform:uppercase;margin:0 0 10px;opacity:.8;text-align:left}
.kstats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.kstat{${card};padding:14px 16px;text-align:left}
.kstat b{display:block;font-size:24px;line-height:1.1}
.kstat span{display:block;font-size:13px;opacity:.75;margin-top:4px}
.kpartners{display:flex;flex-wrap:wrap;gap:8px;margin:0;padding:0;list-style:none}
.kpartners li{${card};padding:8px 14px;font-weight:600;font-size:14px}
.krates{${card};margin:0;padding:4px 16px;list-style:none}
.krates li{display:flex;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:1px solid color-mix(in srgb, ${b.text} 14%, transparent);text-align:left}
.krates li:last-child{border-bottom:0}
.krates b{white-space:nowrap}
.kactions{display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin-top:32px}
.kactions a{${card};display:inline-flex;align-items:center;min-height:48px;padding:0 20px;font-weight:650;text-decoration:none}
.kitlink{display:inline-flex;align-items:center;gap:6px;margin-top:12px;padding:8px 16px;border-radius:999px;background:color-mix(in srgb, ${theme.text} 12%, transparent);font-size:14px;font-weight:650;text-decoration:none}
@media print{.kactions,.share,.getown{display:none}}`;
}
