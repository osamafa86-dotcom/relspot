# Font sources

Every font here is under the SIL Open Font License 1.1. The licence texts sit beside the files.

| Files                                               | Typeface                                             | Taken from                                                                                        |
| --------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `sofia-sans-extra-condensed-*.woff2`                | Sofia Sans Extra Condensed (variable: weight 1–1000) | npm `@fontsource-variable/sofia-sans-extra-condensed` 6.0.1, `files/…-<subset>-wght-normal.woff2` |
| `sofia-sans-condensed-*.woff2`                      | Sofia Sans Condensed (variable: weight 1–1000)       | npm `@fontsource-variable/sofia-sans-condensed` 6.0.1                                             |
| `sofia-sans-latin*.woff2`, `sofia-sans-extra.woff2` | Sofia Sans (variable: weight 1–1000)                 | npm `@fontsource-variable/sofia-sans` 6.0.1                                                       |
| `ibm-plex-sans-arabic-*.woff2`                      | IBM Plex Sans Arabic (Arabic subset)                 | npm `@fontsource/ibm-plex-sans-arabic` 6.0.0                                                      |
| `archivo-*.woff2`                                   | Archivo (variable: weight 100–900, width 62–125%)    | npm `@fontsource-variable/archivo` 6.0.1, `files/archivo-<subset>-wdth-normal.woff2`              |
| `noto-color-emoji.woff2`                            | Noto Color Emoji                                     | npm `@fontsource/noto-color-emoji` 6.0.1                                                          |

Sofia Sans is the typeface of the owner's reference video. Laid over the video's own letters at
the sizes below, its three widths cover 97 to 99 % of the headline, the red box and the strip
(Archivo, the stand-in before it, covered 75 to 82 %):

| Text in the reference | Width           | Weight | Size   | Letter spacing |
| --------------------- | --------------- | ------ | ------ | -------------- |
| headline, red box     | Extra Condensed | 900    | 112 px | 0              |
| strip                 | Condensed       | 800    | 44 px  | 0.01em         |
| chip                  | Condensed       | 800    | 30 px  | 0.05em         |
| description           | normal          | 550    | 36 px  | 0              |
| source                | Condensed       | 600    | 30 px  | 0.01em         |

`brand.json` draws it at 109.8 % (`sizeAdjust`), because its letters are small for their size: a
template's 102 px is 112 px of the typeface, about as large as the Arabic letters beside it. The
line metrics (`ascentOverride`, `descentOverride`) are set so that a line keeps the height the
templates were drawn with. Archivo stays as the source of the few characters Sofia Sans lacks,
such as ₺ and the letters of Vietnamese.
