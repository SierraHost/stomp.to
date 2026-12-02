# The stomp.to name and logo

The code in this repository is MIT licensed: use it, change it, host it and sell with it.

The MIT license covers the code, not our brand. The stomp.to name, logo and icons belong to Sierra Host LLC.

**You can:**

- Run your own copy of this software, for yourself or for others, free or paid.
- Say your service is "built with stomp.to" or "powered by stomp.to".
- Keep the stomp.to name where the software names itself, such as in the editor.

**Please don't:**

- Call your service stomp.to, or use a name or domain that people could mistake for it.
- Use our logo or icons as your service's logo. Swap in your own before you go live: `public/favicon.svg`, the icons
  made from it (`favicon.ico`, `icon-48.png`, `icon-192.png`, `icon-512.png`) and `public/apple-touch-icon.png`. The
  sharing image, `public/og.png`, carries no logo, so it can stay.
- Suggest that Sierra Host LLC runs, checks or endorses your service.

To swap the icons, replace the PNGs in `public/` with your own at the same sizes. On macOS you can redraw them
instead: `node scripts/images/icons.mjs` (from `favicon.svg`) and `sh scripts/images/render.sh` (from `icon.html` and
`og.html` in that folder). They need Google Chrome (at its macOS path unless you set `CHROME`), `ffmpeg` and macOS's
`sips`, so on Linux or WSL, replace the files by hand.

Questions: hello@stomp.to
