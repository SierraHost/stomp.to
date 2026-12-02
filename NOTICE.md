# Third-party notices

stomp.to's own code is MIT licensed ([LICENSE](LICENSE)), copyright Sierra Host LLC and its contributors
([AUTHORS.md](AUTHORS.md)). This repository also carries material made by others, which keeps its own license. This
file lists it.

## Fonts

`public/fonts/` holds 32 font files from 18 font families: the Latin subset of each, in regular (400) and, where the
page uses it, bold (700). They are copied unchanged from the [Fontsource](https://fontsource.org) packages by
`scripts/fonts/copy-fonts.mjs`, which also puts each family's license next to them in `public/fonts/LICENSES/`.

Every family is under the [SIL Open Font License 1.1](https://openfontlicense.org). The OFL lets you use, share and
bundle the fonts, even in paid software, as long as its text goes with them and the fonts aren't sold on their own.

| Font | Files | Copyright | License text |
|---|---|---|---|
| Archivo Black | 1 | 2017 The Archivo Black Project Authors | `archivo-black.txt` |
| Bebas Neue | 1 | 2019 The Bebas Neue Project Authors | `bebas-neue.txt` |
| Caveat | 2 | 2014 The Caveat Project Authors | `caveat.txt` |
| DM Sans | 2 | 2014 The DM Sans Project Authors | `dm-sans.txt` |
| DM Serif Display | 1 | 2014–2017 Adobe Systems Incorporated, with Reserved Font Name "Source"; 2019 Google LLC | `dm-serif-display.txt` |
| Fraunces | 2 | 2020 The Fraunces Project Authors | `fraunces.txt` |
| Hepta Slab | 2 | 2018 The Hepta Slab Project Authors | `hepta-slab.txt` |
| Inter | 2 | 2016 The Inter Project Authors | `inter.txt` |
| JetBrains Mono | 2 | 2020 The JetBrains Mono Project Authors | `jetbrains-mono.txt` |
| Lora | 2 | 2011 The Lora Project Authors, with Reserved Font Name "Lora" | `lora.txt` |
| Montserrat | 2 | 2011 The Montserrat Project Authors | `montserrat.txt` |
| Nunito | 2 | 2014 The Nunito Project Authors | `nunito.txt` |
| Pacifico | 1 | 2018 The Pacifico Project Authors | `pacifico.txt` |
| Playfair Display | 2 | 2017 The Playfair Display Project Authors, with Reserved Font Name "Playfair Display" | `playfair-display.txt` |
| Poppins | 2 | 2020 The Poppins Project Authors | `poppins.txt` |
| Quicksand | 2 | 2019 The Quicksand Project Authors, with Reserved Font Name "Quicksand" | `quicksand.txt` |
| Space Grotesk | 2 | 2020 The Space Grotesk Project Authors | `space-grotesk.txt` |
| Space Mono | 2 | 2016 The Space Mono Project Authors | `space-mono.txt` |

Each license file names the project's source. The four other fonts in the font picker (sans, serif, rounded and mono)
are the visitor's own system fonts; nothing is shipped for them.

Adding a font? Add it to `scripts/fonts/copy-fonts.mjs` and `src/shared/fonts.ts`, run the script, and add a row here.

## Throwaway email domains

`src/worker/data/disposable-domains.txt` is the `domains_mx.txt` list from
[disposable/disposable-email-domains](https://github.com/disposable/disposable-email-domains), under the MIT license:

> Copyright (c) 2017 Andrei Simionescu<br>
> Copyright (c) 2017 Stefan Meinecke, greenSec GmbH

The full license is in `src/worker/data/disposable-domains.LICENSE`. `scripts/update-disposable-domains.mjs` refreshes
the list. While it runs, it reads the [Public Suffix List](https://publicsuffix.org) (Mozilla Public License 2.0) to
mark which entries are public suffixes; the Public Suffix List itself isn't stored here.

## Brand icons

The social and music platform icons come from [Simple Icons](https://simpleicons.org) (the `simple-icons` npm
package), under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/), and are bundled into the build by
`src/shared/platforms.ts` and `src/shared/music.ts`. The brands themselves are trademarks of their owners; the icons
only show which platform a link goes to. The LinkedIn icon is a plain "in" letterform drawn for stomp.to.

The "G" on the "Continue with Google" button (`GoogleLogo` in `src/app/routes/Login.tsx`) is Google's mark, a
trademark of Google LLC, shown the way Google's sign-in branding guidelines ask.

## Feather icons

Two interface icons are drawn from [Feather](https://feathericons.com) (the gear, `UI_PATHS.settings` in
`src/app/components/ui.tsx`, and the globe, `GENERIC_ICONS.globe` in `src/shared/platforms.ts`), under the MIT
license:

> The MIT License (MIT)
>
> Copyright (c) 2013-2023 Cole Bemis
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
> documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
> rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
> permit persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
> Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
> WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
> COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
> OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## npm packages

The packages in `package.json` are installed from npm and bundled into the Worker and the editor when you build. Each
keeps its own license. Most are MIT; the rest are ISC, BSD, 0BSD, CC0 1.0, Apache 2.0 (`drizzle-orm`, `jsqr`,
`reflect-metadata`) and MPL 2.0 (`mediabunny`, used unchanged; its source is at
[github.com/Vanilagy/mediabunny](https://github.com/Vanilagy/mediabunny)). To see every package and its license:

```sh
pnpm licenses list --prod
```

The build keeps license comments (`/*! … */` and `@license`) through minifying (`vite.config.ts`). That keeps
mediabunny's MPL 2.0 notice in the editor's JavaScript, along with a line from `src/app/video.ts` that says where its
source is, which MPL 2.0 §3.2 asks of anyone who serves it. Keep that setting if you change the build.
