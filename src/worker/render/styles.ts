/**
 * The marketing site's one stylesheet. Every public page is built from the same parts:
 * full-width bands (.band + a tone), one centered container, and a 12-column grid (.grid + .c-N spans)
 * that collapses to 6 columns on tablets and 1 on phones. Tap targets are at least 44px tall on phones.
 * On laptops the container grows to 1512px and bands follow the screen's height; from 1200px wide, lg-N spans
 * override c-N, and a section's header can sit beside its content (.split-head, .side-split).
 */
export const SITE_CSS = `
:root{--ink:#0a0a0a;--muted:#55554f;--soft:#77776f;--paper:#f4f4f0;--lime:#c6ff3d;--line:rgb(0 0 0/.08);--card:#fff;--radius:28px;--gap:clamp(16px,3vw,32px);--pad:clamp(16px,5vw,40px)}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased;overflow-x:hidden}
a{color:inherit}
img{max-width:100%;display:block}
figure{margin:0}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.92em;background:rgb(0 0 0/.06);padding:.1em .35em;border-radius:6px}

.container{width:100%;max-width:1512px;margin-inline:auto;padding-inline:var(--pad)}
.grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));column-gap:var(--gap);row-gap:clamp(28px,4vw,48px);align-items:center}
.grid.top{align-items:start}
.grid>*{min-width:0}
.c-12{grid-column:span 12}.c-9{grid-column:span 9}.c-8{grid-column:span 8}.c-7{grid-column:span 7}.c-6{grid-column:span 6}.c-5{grid-column:span 5}.c-4{grid-column:span 4}.c-3{grid-column:span 3}
.c-8.mid{grid-column:3/span 8}
.band{padding-block:clamp(56px,9vw,104px)}
.band.tight{padding-block:clamp(36px,6vw,64px)}
.band-paper{background:var(--paper);--card:#fff}
.band-white{background:#fff;--card:#f6f6f2}
.band-dark{background:var(--ink);color:#f4f4f0;--card:#1a1a18;--muted:#b9b9b0;--soft:#9a9a92;--line:rgb(255 255 255/.1)}
.band-photo{position:relative;color:#fff;overflow:hidden;--muted:#e8e8e2}
.band-photo>img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.band-photo::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,rgb(10 10 10/.88),rgb(10 10 10/.55))}
.band-photo>.container{position:relative;z-index:1}

.eyebrow{display:inline-block;font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;background:var(--ink);color:var(--lime);border-radius:999px;padding:6px 11px}
.band-dark .eyebrow,.band-photo .eyebrow{background:var(--lime);color:var(--ink)}
.display{font-size:clamp(36px,7.4vw,68px);line-height:1.02;letter-spacing:-.045em;margin:14px 0 0;font-weight:850;text-wrap:balance}
.display .line{display:block}
.display em{font-style:normal;background:var(--lime);color:var(--ink);padding:0 .14em;margin-left:-.14em;border-radius:.14em}
.h2{font-size:clamp(28px,4.6vw,46px);letter-spacing:-.04em;line-height:1.05;margin:12px 0 14px;font-weight:850;text-wrap:balance}
.h3{font-size:clamp(20px,2.4vw,24px);letter-spacing:-.02em;line-height:1.2;margin:0 0 8px}
.lede{font-size:clamp(17px,2vw,20px);line-height:1.55;color:var(--muted);margin:18px 0 28px;max-width:56ch}
.center{text-align:center}.center .lede{margin-inline:auto}
.body-text{font-size:17px;line-height:1.6;color:var(--muted);margin:0 0 14px}
.more-link{display:inline-flex;align-items:center;min-height:44px;font-weight:800}
.checks{margin:6px 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:10px}
.checks li{position:relative;padding-left:30px;line-height:1.5}
.checks li::before{content:"✓";position:absolute;left:0;top:1px;width:21px;height:21px;border-radius:50%;background:var(--lime);color:var(--ink);font-size:12px;font-weight:900;display:grid;place-items:center}

.url{display:flex;align-items:center;gap:8px;background:#1d1d1b;border-radius:16px;padding:6px 6px 6px 16px;margin-top:8px}
.url code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;background:none;color:#fff;font-size:15px;padding:0}
.url button{border:0;border-radius:12px;background:var(--lime);color:var(--ink);font:inherit;font-weight:800;min-height:44px;padding:0 16px;cursor:pointer}
.steps-dark{margin:0;padding-left:22px;color:#d8d8d0;line-height:1.7;font-size:17px}
.steps-dark li{margin:8px 0}.steps-dark b{color:#fff}
.site-header{position:sticky;top:0;z-index:20;background:rgb(244 244 240/.88);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);border-bottom:1px solid var(--line)}
.nav-row{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:68px}
.logo{display:inline-flex;align-items:center;gap:10px;min-height:44px;min-width:44px;font-weight:800;font-size:20px;letter-spacing:-.02em;text-decoration:none}
.navlinks{display:flex;align-items:center;gap:4px}
.navlinks a{display:inline-flex;align-items:center;min-height:44px;font-weight:700;text-decoration:none;padding:0 14px;border-radius:999px;color:#2b2b27}
.navlinks a:hover{background:rgb(0 0 0/.05)}
.navlinks .signin{background:#fff;box-shadow:0 1px 2px rgb(0 0 0/.06)}
.navlinks .start{background:var(--ink);color:#fff}
.navlinks .start:hover{background:#2b2b27}
@media (max-width:720px){.navlinks .wide{display:none}}
@media (max-width:380px){.logo span{display:none}}

.claim{display:flex;align-items:center;background:#fff;border-radius:20px;padding:7px 7px 7px 18px;max-width:520px;box-shadow:0 10px 40px rgb(0 0 0/.08);border:2px solid transparent}
.claim:focus-within{border-color:var(--lime)}
.claim span{font-weight:700;color:#9a9a92;font-size:17px;white-space:nowrap}
.claim input{flex:1;min-width:0;border:0;outline:0;font:inherit;font-size:17px;font-weight:700;padding:12px 2px;background:transparent;color:var(--ink)}
.claim button{border:0;background:var(--ink);color:#fff;font:inherit;font-weight:800;font-size:16px;min-height:48px;padding:0 20px;border-radius:14px;cursor:pointer;white-space:nowrap}
.band-dark .claim button,.band-photo .claim button{background:var(--lime);color:var(--ink)}
.center .claim{margin-inline:auto}
.small{font-size:14px;color:var(--soft);margin-top:12px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:48px;border:0;background:var(--ink);color:#fff;font:inherit;font-weight:800;font-size:16px;padding:0 22px;border-radius:14px;cursor:pointer;text-decoration:none}
.btn.light{background:#fff;color:var(--ink);box-shadow:0 1px 2px rgb(0 0 0/.08)}
.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:24px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:22px}
.chips span{font-size:13px;font-weight:700;background:#fff;border-radius:999px;padding:8px 12px;box-shadow:0 1px 2px rgb(0 0 0/.05)}

.cards{margin-top:8px}
.card{background:var(--card);border-radius:var(--radius);padding:clamp(22px,3vw,30px);height:100%}
.card p{margin:0;color:var(--muted);line-height:1.55}
a.card{display:flex;flex-direction:column;gap:10px;text-decoration:none;transition:transform .15s ease,box-shadow .15s ease}
a.card:hover{transform:translateY(-3px);box-shadow:0 20px 50px rgb(0 0 0/.08)}
a.card .eyebrow{align-self:flex-start}
a.card .more{margin-top:auto;font-weight:800;padding-top:6px}
.step-n{display:grid;place-items:center;width:38px;height:38px;border-radius:50%;background:var(--lime);color:var(--ink);font-weight:900;margin-bottom:14px}

.photo{position:relative;border-radius:var(--radius);overflow:hidden;background:#ddd}
.photo img{width:100%;height:100%;object-fit:cover}
.photo.tall{aspect-ratio:4/5}.photo.wide{aspect-ratio:4/3}.photo.square{aspect-ratio:1}
.photo-card figcaption{padding:14px 4px 0;font-size:15px;line-height:1.45;color:var(--muted)}
.photo-card figcaption b{display:block;font-size:17px;color:var(--ink);letter-spacing:-.01em}
.stack{position:relative;max-width:540px;margin-inline:auto;padding-bottom:56px}
.stack>.photo{aspect-ratio:4/5;width:78%}
.stack.right>.photo{margin-left:auto}
.stack-front{position:absolute;right:0;bottom:0;width:min(62%,330px);display:flex;justify-content:flex-end}
.stack.right .stack-front{justify-content:flex-start}
.stack.right .stack-front{right:auto;left:0}
.stack-front>*{max-width:100%}
.stack-chip{position:absolute;left:4%;top:7%;background:#fff;border-radius:999px;padding:9px 14px;font-weight:800;font-size:14px;box-shadow:0 10px 30px rgb(0 0 0/.12)}
.stack.right .stack-chip{left:auto;right:4%}

.crumbs{font-size:14px;color:var(--soft);display:flex;flex-wrap:wrap;align-items:center;gap:2px}
.crumbs a{display:inline-flex;align-items:center;min-height:44px;text-decoration:none}
.crumbs a:hover{text-decoration:underline}

.faq h3{font-size:18px;letter-spacing:-.01em;margin:0 0 6px}
.faq .qa{border-top:1px solid var(--line);padding:20px 0}
.faq .qa:first-of-type{border-top:0;padding-top:0}
.faq p{margin:0;color:var(--muted);line-height:1.6}
.faq h2{display:none}

.prose{max-width:72ch;font-size:17px;line-height:1.65;color:#2b2b27}
.prose h2{font-size:24px;letter-spacing:-.02em;margin:40px 0 10px;color:var(--ink);scroll-margin-top:90px}
.prose h2:first-child{margin-top:0}
.prose a{text-underline-offset:2px}
.prose ul{padding-left:22px}
.prose li{margin:6px 0}
.toc{position:sticky;top:96px;display:flex;flex-direction:column;gap:2px;font-size:15px}
.toc b{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--soft);margin-bottom:6px}
.toc a{display:flex;align-items:center;min-height:40px;text-decoration:none;color:var(--muted);border-left:2px solid var(--line);padding-left:12px}
.toc a:hover{color:var(--ink);border-color:var(--ink)}
@media (max-width:960px){.toc{position:static;flex-direction:row;flex-wrap:wrap;gap:8px;grid-column:1/-1!important}.toc b{flex-basis:100%}.toc a{min-height:40px;border:1px solid var(--line);border-radius:999px;padding:0 14px}}

.table-card{background:var(--card);border-radius:var(--radius);padding:clamp(18px,3vw,32px)}
.cmp{width:100%;border-collapse:collapse;font-size:15px}
.cmp th,.cmp td{text-align:left;padding:14px 10px;border-bottom:1px solid var(--line);vertical-align:top;text-wrap:pretty}
.cmp thead th{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--soft)}
.cmp tbody th{font-weight:700;color:#2b2b27}
.muted{color:var(--soft);font-size:14px;line-height:1.55}
@media (max-width:620px){
  .cmp thead{display:none}
  .cmp,.cmp tbody,.cmp tr,.cmp th,.cmp td{display:block;width:100%}
  .cmp tr{padding:14px 0;border-bottom:1px solid var(--line)}
  .cmp th,.cmp td{border:0;padding:4px 0}
  .cmp td::before{content:attr(data-label) ": ";font-weight:700;color:var(--soft)}
}

.form-card{background:var(--card);border-radius:var(--radius);padding:clamp(22px,4vw,36px)}
.form-card form{display:flex;flex-direction:column;gap:16px}
.form-card label{display:flex;flex-direction:column;gap:6px;font-weight:700;font-size:15px}
.form-card input,.form-card select,.form-card textarea{font:inherit;font-weight:500;font-size:16px;min-height:48px;padding:12px 14px;border-radius:14px;border:2px solid rgb(0 0 0/.1);background:#fafaf7;color:var(--ink)}
.form-card input:focus,.form-card select:focus,.form-card textarea:focus{outline:0;border-color:var(--ink)}
.form-card textarea{min-height:150px;resize:vertical}
.hp{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);opacity:0}
.note{background:#f1ffd4;border-radius:16px;padding:14px 16px;margin:0 0 16px}
.note.error{background:#fbebeb}

.site-footer{background:var(--ink);color:#9a9a92;padding-block:clamp(48px,7vw,80px) 24px;font-size:15px;line-height:1.45}
.site-footer .grid{align-items:start;row-gap:40px}
.site-footer a{color:#c9c9c1;text-decoration:none}
.site-footer a:hover{color:#fff}
.site-footer .logo{color:#fff;margin-top:-10px}
.site-footer .logo span{display:inline}
.site-footer h3{font-size:15px;font-weight:700;letter-spacing:-.01em;color:#fff;margin:0 0 4px}
.site-footer ul{list-style:none;margin:0;padding:0}
.site-footer li a{line-height:1.3;padding-block:5px;min-width:44px}
.site-footer li a,.site-footer .foot-note a,.site-footer .maker a,.foot-legal a{display:inline-flex;align-items:center;min-height:44px}
.site-footer nav+nav{margin-top:28px}
.site-footer .tagline{color:#c9c9c1;font-size:16px;line-height:1.5;margin:4px 0 20px;max-width:30ch}
.site-footer .foot-start{display:inline-flex;align-items:center;min-height:44px;padding:0 18px;border-radius:12px;background:var(--lime);color:var(--ink);font-weight:800}
.site-footer .foot-start:hover{background:#d6ff70;color:var(--ink)}
.site-footer .foot-note{margin:16px 0 0;font-size:14px}
.site-footer .foot-note+.foot-note{margin-top:0}
.site-footer .foot-note a,.site-footer .maker a{text-decoration:underline;text-decoration-color:rgb(255 255 255/.3);text-underline-offset:3px}
.site-footer .base{border-top:1px solid rgb(255 255 255/.1);margin-top:48px;padding-top:14px;display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;column-gap:32px;font-size:14px}
.site-footer .maker{margin:0}
.foot-legal{display:flex;flex-wrap:wrap;column-gap:22px}
.site-footer .foot-legal a{color:#9a9a92}
.site-footer .foot-legal a:hover{color:#fff}
.site-footer .maker .sep{white-space:pre}
.foot-brand{grid-column:1/span 4}
.foot-links{grid-column:6/-1;display:grid;grid-template-columns:repeat(3,auto);justify-content:space-between;column-gap:32px}
.doc-title{font-size:clamp(34px,6vw,56px)}
@media (max-width:960px){
  .foot-brand,.foot-links{grid-column:1/-1}
  .foot-links{grid-template-columns:repeat(3,minmax(0,1fr));column-gap:var(--gap)}
  .foot-legal{order:-1}
}
@media (max-width:620px){
  .foot-links{grid-template-columns:repeat(2,minmax(0,1fr));row-gap:40px}
  .foot-col:last-child{grid-column:1/-1}
  .foot-col:last-child ul{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:var(--gap)}
  .site-footer .base{flex-direction:column;align-items:flex-start}
  .site-footer .maker{margin-top:6px}
  .site-footer .maker span{display:block}
  .site-footer .maker .sep{display:none}
}
@media (min-width:961px) and (pointer:fine){.site-footer li a,.site-footer .foot-note a,.site-footer .maker a,.foot-legal a{min-height:30px}}

@media (max-width:960px){
  .c-9,.c-8,.c-7,.c-6,.c-5,.c-8.mid{grid-column:1/-1}
  .c-4,.c-3{grid-column:span 6}
  .order-first-mobile{order:-1}
}
@media (max-width:620px){
  .photo-card figcaption{font-size:14px;padding-top:10px}
  .photo-card figcaption b{font-size:15px}
  .c-4{grid-column:1/-1}
  .c-3{grid-column:span 6}
  .stack{padding-bottom:40px}
  .stack>.photo{width:84%}
  .stack-front{width:58%}
  .stack{padding-top:28px}
  .stack-front .phone-fig{--s:min(var(--scale,.78),.46)}
  .stack-front .phone-fig figcaption{display:none}
  .stack-front:not(:has(.phone-fig)){position:relative;width:94%;margin:-96px 0 0 auto;right:auto}
  .stack.right .stack-front:not(:has(.phone-fig)){margin:-96px auto 0 0}
  .stack:has(.stack-front:not(:has(.phone-fig))){padding-bottom:0}
  .claim{padding-left:14px}
  .claim span{font-size:15px}
}
@media (max-width:380px){.c-3{grid-column:1/-1}}

/*
 * Laptops and desktops. Bands, headings and heroes are sized to the screen's height as well as its width, so a section
 * fits a 13" or 14" laptop screen (about 1200-1512 wide, 650-860 tall). Past 1512px wide the layout stops growing.
 */
@media (min-width:961px){
  :root{--pad:clamp(40px,3.5vw,56px)}
  .band{padding-block:clamp(56px,9vh,96px)}
  .band.tight{padding-block:clamp(32px,5.5vh,56px)}
  .band.hero{padding-block:clamp(28px,6vh,72px)}
  .display{font-size:clamp(44px,min(5.4vw,9.6vh),80px)}
  .doc-title{font-size:clamp(36px,min(4.2vw,7.4vh),60px)}
  .h2{font-size:clamp(34px,min(3.6vw,6.4vh),52px)}
  .hero .stack{max-width:min(560px,calc(88vh - 130px))}
  .hero .stack-front:not(:has(.phone-fig)){width:min(66%,360px)}
  /* Text keeps a readable measure; tables in a guide can use the whole column. */
  .prose{font-size:18px;max-width:none}
  .prose>*{max-width:76ch}
  .prose>.table-card{max-width:none}
  .prose h2{font-size:26px}
  .cmp thead th{position:sticky;top:69px;z-index:1;background:var(--card);box-shadow:inset 0 -1px var(--line)}
}

/* Wide screens (1200px and up): the lg-N spans, side-by-side section headers, and denser card grids. */
@media (min-width:1200px){
  .grid>.lg-3{grid-column:span 3}.grid>.lg-4{grid-column:span 4}.grid>.lg-5{grid-column:span 5}.grid>.lg-6{grid-column:span 6}
  .grid>.lg-7{grid-column:span 7}.grid>.lg-8{grid-column:span 8}.grid>.lg-9{grid-column:span 9}.grid>.lg-12{grid-column:1/-1}
  .lede{max-width:60ch}
  .prose.wide>*{max-width:none}

  /* A header in two halves: eyebrow and title on the left, the intro (and form) on the right, sharing a baseline. */
  .split-head{display:grid;grid-template-columns:minmax(0,7fr) minmax(0,5fr);column-gap:calc(var(--gap) * 2);align-items:end;text-align:left}
  .grid>.split-head{grid-column:1/-1}
  .split-head>*>:first-child{margin-top:0}
  .split-head>*>:last-child{margin-bottom:0}
  .split-head .h2{margin-bottom:0}
  .split-head .lede{margin-inline:0}
  .split-head .claim{margin-inline:0}

  /* A section with its header on the left and its cards on the right; side-foot sits under the header. */
  .side-split{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));column-gap:var(--gap);align-items:start}
  .side-split>.side-head{grid-column:1/span 4;grid-row:1}
  .side-split>.side-body{grid-column:5/span 8;grid-row:1/span 2}
  .side-split>.side-foot{grid-column:1/span 4;grid-row:2;text-align:left!important;margin-top:4px!important}
  .side-split .side-head .grid>*{grid-column:1/-1}
  .side-split .center{text-align:left}
  .side-split .center .lede{margin-inline:0}
  .side-split .side-body>.cards{margin-top:0}
  .side-head .h2,.lg-3>.h2{font-size:clamp(30px,min(2.7vw,5.2vh),42px)}

  /* Four cards to a row. */
  .cards.cards-4>.c-4{grid-column:span 3}
  .cards .card{padding:26px}
  .cards .card .eyebrow{line-height:1.35;border-radius:14px}

  /* Questions in two columns beside the heading. */
  .faq{columns:2;column-gap:calc(var(--gap) * 1.5)}
  .faq .qa,.faq .qa:first-of-type{break-inside:avoid;border-top:1px solid var(--line);padding:20px 0}

  /* Two panels side by side, each a stacked text-and-picture pair. */
  .duo{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--gap);margin-top:clamp(32px,5vh,48px)}
  .duo>.grid{margin:0!important;row-gap:28px;align-content:space-between;background:var(--card);border-radius:var(--radius);padding:clamp(28px,3vw,44px)}
  .duo>.grid>*{grid-column:1/-1;order:0!important}

  .grid.fill{align-items:stretch}

  /* A feature set apart in a panel of its own, its picture a little smaller. */
  .strip{background:var(--card);border-radius:var(--radius);padding:clamp(28px,3vw,48px) clamp(28px,4vw,64px);margin-top:clamp(32px,5vh,48px)!important}
  .strip .phone-fig{--s:min(var(--scale,.78),.5)}
}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
`;
