# Reference: the owner's video template

Measured from a reference video the owner supplied on 2026-12-30 (29.03 s,
kept outside this repository). It is the model for the «خبر» (`news`)
template: the still version follows the intro card, the video version
follows the whole timeline. All coordinates are on a 1080×1920 canvas.

## Identity

- Brand: `saf_ post`. White wordmark `saf_` with `post` letter-spaced beneath.
- One accent colour: red `#F64B30` (sampled from compressed frames).
- Text is white. Content language is Turkish, left to right.
- Chip, headline and strip are set in capitals.
- Headline, chip and strip: a heavy condensed grotesque. Description and
  source: a regular-width sans at normal weight.
- A small red square is the recurring motif: it grows into every red bar,
  shrinks back, and travels between states.

## State 1: intro card

| Element | Position and size |
|---|---|
| Logo | left 72, top 289. Wordmark 171 wide, block 83 high |
| Dim | gradient over the video: clear at the top, about 15% black at 35% height, 55% at 55%, about 92% from 72% down |
| Category chip | left 72, top 760, height 48, width fits the text, radius about 4. Red, with a small white play triangle (12 wide, 14 from the edge), then text 11 further on: capitals 18 high (about 26 px), moderately condensed and letter-spaced |
| Headline line 1 | left 72, capitals from 851 to the baseline at 925, white. 102 px in the stand-in typeface |
| Headline line 2 | red box: left 72, top 958, height 124, inline padding about 20. White text, same size as line 1, baseline at 1053 |
| Description | left 72, first line's ink from 1113, 34 px, lines 45 apart, two lines of even length in the sample |
| Source | left 72, ink from 1222 to 1248, about 28 px in a condensed width, slightly transparent white |

## State 2: compact strip (most of the video)

| Element | Position and size |
|---|---|
| Logo | unchanged: left 72, top 289 |
| Strip | red: left 72, top 403, height 60, width fits the text, inline padding about 18. Both headline lines joined on one line, white, about 34 px |
| Source | left 72, top about 483, about 26 px, white with a soft shadow |
| Video | full brightness, no dim |

## State 3: end card (last 3 s, over the running video)

| Element | Position and size |
|---|---|
| Background | the video, blurred and darkened to about 88% black |
| Logo | centred. Wordmark about 291 wide (1.7× the compact size), top about 715 |
| Red square | 30×30, centred, top 940 |

## Timeline

Times are seconds from the start. `T` is the total duration.

| Time | What happens |
|---|---|
| 0.0 | plain video, nothing on it |
| 0.3 – 0.5 | logo fades in |
| 0.4 – 1.0 | dim gradient fades in |
| 0.5 – 0.7 | chip: red bar wipes in from the left, then its text appears |
| 0.7 – 0.8 | headline line 1 slides up into place behind a mask |
| 0.9 – 1.3 | a red square appears at the start of line 2 and stretches right into the box |
| 1.4 – 1.5 | line 2 text slides up inside the box |
| 1.9 – 2.1 | description fades in, line by line |
| 2.2 – 2.3 | source fades in |
| 2.3 – 6.4 | hold |
| 6.4 – 6.6 | chip, headline text, description and source leave (text slides up behind its mask, the rest fades); the empty red box stays |
| 6.6 – 7.0 | dim fades out; the red box shrinks left into a square |
| 7.2 – 7.6 | the square travels up the left margin to just under the logo |
| 7.7 – 7.8 | the square stretches right into the strip |
| 7.9 – 8.0 | strip text slides up into place; source fades in beneath |
| 8.0 – T−3.9 | hold |
| T−3.9 – T−3.7 | strip text slides out, source fades out |
| T−3.7 – T−3.3 | the strip shrinks left into a square |
| T−3.2 – T−2.5 | logo and square move together to the centre, the logo growing, while the video blurs and darkens |
| T−2.5 – T | end card holds |

Moves and wipes decelerate sharply (a strong ease-out). What travels across
the page (the square on its way to the logo, logo and square on their way to
the centre) starts and ends gently.

### Clips too short for all of it

The reference runs 29 s. The entrance takes 2.3 s and the end 3.9 s, so a
shorter clip plays a shorter form of the same motion. The template's manifest
names the lengths (`motion` in `templates/news/template.json`).

| Clip length `T` | Form | What plays |
|---|---|---|
| 12 s and more | `full` | everything above |
| 6.2 s to 12 s | `short` | the intro card holds until T−3.9, then folds straight into the end card: the text leaves, the box closes to a square, and the square goes to the centre with the logo. No strip |
| 2.3 s to 6.2 s | `brief` | the intro card comes in and stays to the last frame |
| under 2.3 s | `still` | the still design from the first frame to the last |

Without a highlight the travelling square starts from the chip, which closes
to a square; without a chip too it starts from the small red mark of the still
design. A slide that carries the brand only plays the logo and the end card.

The strip's text is the headline and the highlight on one line. A text too
long for the line shrinks first (down to 28 px), then takes a second line, and
the strip grows with it.

## File properties

1080×1920, 30 fps, H.264 High at about 6.9 Mbit/s, AAC stereo 48 kHz at
about 147 kbit/s.

## Stand-ins used until the owner supplies the originals

- **Typeface.** Candidates were set at the reference's cap height and their
  line widths compared with the headline (603 px and 363 px). Archivo, a
  variable open-licence typeface, at width 62% and weight 800 came within
  4 px in total; the description text matches Archivo at weight 500 and normal
  width. The brand therefore uses Archivo for both roles (`brand/fonts/`).
- **Logo.** `brand/logo.svg` and `brand/logo-on-dark.svg` are a vector trace
  of the mark as it appears on the end card (about 291 px wide in the video),
  so the outline is slightly uneven at large sizes.

## What is still needed from the owner

- The logo as a vector or large image file, to replace the trace.
- The names (or files) of the brand's typefaces, if they are not Archivo.
