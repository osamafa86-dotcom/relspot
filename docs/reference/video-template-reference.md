# Reference: the owner's video template

Measured from a reference video the owner supplied on 2026-12-30 (29.03 s,
kept outside this repository). It is the model for the «خبر» (`news`)
template: the still version follows the intro card, the video version
follows the whole timeline. All coordinates are on a 1080×1920 canvas.

**Changed by the owner on 2027-01-01.** The tables below are what was measured
on the reference. Over a clip two things now differ from it on purpose; see
"What the owner changed" near the end.

## Identity

- Brand: `saf_ post`. White wordmark `saf_` with `post` letter-spaced beneath.
- One accent colour: red `#F64B30` (sampled from compressed frames).
- Text is white. Content language is Turkish, left to right.
- Chip, headline and strip are set in capitals.
- One typeface throughout, Sofia Sans, in three widths (see "Typeface").
- A small red square is the recurring motif: it grows into every red bar,
  shrinks back, and travels between states.

## Typeface

Sofia Sans (open licence, variable). Each text of the reference was cut out
and laid over the same words set in every candidate; Sofia Sans covers 97 to
99% of the ink, the runner-up Archivo 75 to 82%. The evidence for each text is
in `brand/fonts/SOURCES.md`.

| Text | Width | Weight | Size | Letter-spacing |
|---|---|---|---|---|
| Headline and red box | extra condensed (62%) | 900 | 112 px | none |
| Strip | condensed (75%) | 800 | 44 px | 0.01 em |
| Chip | condensed (75%) | 800 | 30 px | 0.05 em |
| Description | normal (100%) | 550 | 36 px | none |
| Source, both places | condensed (75%) | 600 | 30 px | 0.01 em |

The stylesheets give sizes in the brand's own measure, in which every typeface
of the brand has one cap height (`sizeAdjust` 109.8% in `brand/brand.json`):
112 px here is 102 px there.

## State 1: intro card

| Element | Position and size |
|---|---|
| Logo | left 72, top 289. Wordmark 171 wide, block 83 high |
| Shade at the top | black, 50% at the edge to nothing at 320 px. It stays for the whole video |
| Dim | gradient over the video: clear at the top, about 15% black at 35% height, 55% at 55%, about 92% from 72% down |
| Category chip | left 72, top 760, height 48, width fits the text, radius about 4. Red, with a small white play triangle (12 wide, 14 from the edge), then the text 11 further on |
| Headline line 1 | left 72, capitals from 851 to the baseline at 925, white |
| Headline line 2 | red box: left 72, top 958, height 124, inline padding about 20. White text, same size as line 1, baseline at 1053 |
| Description | left 72, first line's ink from 1113, lines 46 apart, two lines of even length in the sample |
| Source | left 72, ink from 1222 to 1248, white at 78% |

## State 2: compact strip (most of the video)

| Element | Position and size |
|---|---|
| Logo | unchanged: left 72, top 289 |
| Strip | red: left 72, top 402, height 62, radius 4, width fits the text, inline padding 16. Both headline lines joined on one line, white |
| Source | left 72, top about 483, white at 78% with a soft shadow |
| Video | full brightness, no dim |

## State 3: end card (last 3 s, over the running video)

| Element | Position and size |
|---|---|
| Background | the video, blurred by 13 px under 84.5% of a near black: black footage ends at about 6 of 255, white at about 46 |
| Logo | centred. Wordmark about 291 wide (1.7× the compact size), top about 715 |
| Red square | 30×30, radius 4, centred, top 940 |

## Timeline

Every part was followed through all 871 frames; the numbers below come from
those tracks. Times are seconds from the start, `T` is the total duration.
"Settle" is a fifth-power ease-out and "glide" a cubic ease-in-out
(`--rs-settle` and `--rs-glide` in `templates/_shared/base.css`).

| Starts | Takes | What happens |
|---|---|---|
| 0 | 0.55 | the shade at the top fades in |
| 0.12 | 0.79 | the dim fades in |
| 0.21 | 0.77 | the logo comes in from 12 px above, out of an 11 px blur |
| 0.45 | 0.50 | the chip opens from the left (settle); its text fades in from 0.59 for 0.40 |
| 0.63 | 0.97 | headline line 1 slides up 149 px behind a mask, `cubic-bezier(.16,1,.3,1)` |
| 0.85 | 0.23 | a red square grows at the start of line 2, a little past its size (1.032) and back |
| 1.15 | 0.70 | the square opens into the box (settle) |
| 1.36 | 0.87 | line 2's words slide up inside the box |
| 1.80, 1.92 | 0.78 | the description's lines rise 15 px one after the other, out of a 5.6 px blur (settle) |
| 2.15 | 0.78 | the source, the same way |
| 2.92 | | hold |
| 6.22, 6.27 | 0.32 | the description's lines leave; the source from 6.30 |
| 6.30 | 0.52 | headline line 1 slides out upwards; line 2's words from 6.32 for 0.47; the chip closes from 6.32 for 0.39 |
| 6.62 | 0.67 | the dim fades out |
| 6.65 | 0.45 | the empty box closes to a square |
| 7.00 | 0.70 | the square travels to just under the logo, swinging 34 px to the side on its way (glide) |
| 7.65 | 0.65 | the square opens into the strip (settle) |
| 7.82 | 0.78 | the strip's words slide up; the source fades in beneath from 8.35 for 0.80 |
| 9.15 | | hold |
| T−4.10 | 0.35 | the strip's source fades out |
| T−4.02 | 0.63 | the strip's words slide out |
| T−3.73 | 1.44 | the video blurs and darkens; the shade at the top fades out with it |
| T−3.70 | 0.45 | the strip closes to a square |
| T−3.35 | 1.20 | the logo goes to the centre and grows to 1.7× |
| T−3.30 | 1.05 | the square goes to the centre and shrinks to 30 px |
| T−1.55 | 0.60 | the square beats once: 30 to 35 px and back |
| T−0.95 | | the end card holds |

The footage moves until T−2.6: the first 0.8 s of the end card play over moving
pictures, and the last frame stands still under the rest. The sound is silent
from T−2.4.

`packages/renderer/tests/template-news-reference.test.ts` holds the template to
these tracks: on average within 1.5 px of the reference over all frames of a
part's motion, and never more than 6 px away on one frame.

### Clips of other lengths

The footage runs on for 0.8 s under the end card and then stands still, as in
the reference: the video made from a clip is 2.6 s longer than the clip
(`tailSec` in `templates/news/template.json`), and at least 8.2 s, the time the
entrance and the end take together. The clip's last frame is held and its
sound fades out over the last 0.35 s of the clip.

| Length of the video made | Form | What plays |
|---|---|---|
| 14 s and more | `full` | everything above |
| 8.2 s to 14 s | `short` | the intro card holds until the end, then folds straight into the end card: the text leaves, the box closes to a square, and the square goes to the centre with the logo. No strip |

Without a highlight the travelling square starts from the chip, which closes
to a square; without a chip too it starts from the small red mark of the still
design. A slide that carries the brand only plays the logo and the end card.

### What the owner changed

- **The strip holds one word**, the template's `category`: the kind of piece
  (coverage, report, breaking) or its place. In the reference it held headline
  and highlight on one line, which reads as a long line under the logo for most
  of the video. Its place, height and motion are still the reference's, and the
  tests measure them on the reference's own text. Without a category the red
  square stands there.
- **The source stands along the side**, across from the logo, from the entrance
  to the end, and only when the clip has one. Measured on a sample the owner
  sent: a white camera outline 29 px wide from 61 to 90 across and from 560
  down, and 17 px under it the words at about 27 px, running down the edge with
  the tops of their letters toward it. In a page that reads from the left it is
  mirrored to the right edge, off the card. Neither the card nor the strip
  shows the source over a clip any more; the still design keeps it.

| t | duration | The source |
|---|---|---|
| 1.60 | 0.23 | a red recording light comes on |
| 1.76 | 0.50 | the camera is drawn round it; its lens comes out at 2.10 |
| 2.15 | 0.77 | the words come out of the camera; the light blinks once and goes out |
| T−4.10 | 0.55 | the words go back into the camera, and its light comes on |
| T−3.60 | 0.50 | the lens goes in and the outline is undrawn |
| T−3.12 | 0.23 | the light goes out |

A long source gets smaller first (27 to 18 px) and then takes a second line.
Over a clip too bright for it, the whole edge of the picture darkens softly,
as a lens does it; a patch behind the words looked like a stain.

## File properties

1080×1920, 30 fps, H.264 High at about 6.9 Mbit/s, AAC stereo 48 kHz at
about 147 kbit/s.

## Stand-ins used until the owner supplies the originals

- **Logo.** `brand/logo.svg` and `brand/logo-on-dark.svg` are a vector trace
  of the mark as it appears on the end card (about 291 px wide in the video),
  so the outline is slightly uneven at large sizes.
- **Arabic.** The reference has no Arabic text and Sofia Sans has no Arabic
  letters. Arabic is set in IBM Plex Sans Arabic, at weights near the Latin's.

## What is still needed from the owner

- The logo as a vector or large image file, to replace the trace.
- The Arabic typeface the brand uses, if it has one.
