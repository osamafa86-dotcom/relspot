# Phase 1 — Foundation and Image Rendering Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local command that turns a job description plus input images into finished, publish-quality images using three starter templates.

**Architecture:** An npm-workspaces monorepo. `@relspot/core` holds the shared schemas (sizes, template manifest, job description). `@relspot/renderer` loads templates and the brand, opens each template as an HTML page in headless Chromium with all network access cut off, checks the page for text overflow, and screenshots it at a device-scale multiple. Templates are plain HTML/CSS driven by `data-*` attributes and one shared browser-side runtime.

**Tech Stack:** TypeScript 7 (strict, ESM, run with `tsx`, no build step), Node 22, Playwright 1.63.0 (Chromium), sharp, zod 4, vitest 5, Biome 2.

**Spec:** `docs/superpowers/specs/2026-12-30-relspot-bot-design.md` (Arabic). This plan implements phase 1 of its section 14. Phases 2 to 5 get their own plans.

## Global Constraints

- **Sizes** (base CSS pixels): `9:16` = 1080×1920, `1:1` = 1080×1080, `4:5` = 1080×1350, `16:9` = 1920×1080.
- **Image scale:** final images render at 2× the base size by default and up to 4×. Preview images render at 1× ("half resolution").
- **No ceilings in code:** every limit is a setting with a default derived from the machine (cores, memory). Never hard-code a cap the spec does not name.
- **Text overflow fails the render.** A render with clipped or out-of-frame text produces no file.
- **Templates never touch the network.** Any request outside the renderer's own origin aborts the render.
- **Both text directions:** Arabic renders right-to-left and Latin left-to-right automatically.
- **Fonts are bundled**, including an emoji font. Nothing may depend on fonts installed on the machine.
- **This repository is public.** No secret, hostname, server path or private-infrastructure detail in any file or commit message.
- **External tools are invoked with argument arrays** (`execFile`), never through a shell string.
- **Language:** identifiers, comments and commit messages in English. Template names and anything an editor reads are Arabic.
- **Playwright is pinned to exactly `1.63.0`** so it matches the Chromium preinstalled in the development environment. Install with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`; never run `playwright install` locally.
- Every task ends with `npm run check && npm test` passing.

## Not in this plan

Telegram, Claude, the queue, the database, Docker, video output and `brand/voice.md` belong to phases 2 to 5. Here the renderer is a library with a command line; the service wrapper comes with phase 2. Do not build them early.

## Review Focus

1. **Long and mixed text:** a headline at its full `maxChars` with diacritics, emoji, digits and mixed Arabic/Latin must fit by shrinking or be reported as overflow, never clipped silently. (Tasks 5, 9, 10, 11)
2. **Real-world image files:** EXIF-rotated photos, Display-P3 or CMYK colour, a 10000 px photo, and a format Chromium cannot decode must render correctly oriented in sRGB, or fail with a named error. (Task 6)
3. **Low-resolution input:** a 200×200 image in a full-bleed slot still renders, and the result is flagged `lowResolution` so the bot can tell the editor. (Tasks 5, 7)
4. **Missing optional content:** a piece with no source line, no kicker or no portrait leaves no empty bar or gap, and an unknown field or bad option is rejected by name before rendering. (Tasks 1, 9, 10, 11)
5. **Escapes:** a template or job that references `../` paths, a symlink out of its folder, or an `https://` resource is blocked. (Tasks 2, 4, 6)

---

## File Structure

```
package.json  tsconfig.json  biome.json  vitest.config.ts  .gitignore
packages/core/                 shared schemas, no I/O
  src/sizes.ts                 the four sizes
  src/manifest.ts              template manifest schema and parser
  src/job.ts                   job description schema, piece validation
  src/index.ts                 re-exports
packages/renderer/
  src/config.ts                settings derived from env and machine
  src/templates.ts             load one template, load the catalog
  src/brand.ts                 load brand.json, generate brand CSS
  src/resources.ts             map renderer-origin URLs to files; block the rest
  src/browser.ts               launch Chromium; pool with a concurrency limit
  src/page.ts                  open a template page with data; read its report
  src/media.ts                 normalise input images
  src/render-image.ts          one piece at one size -> one image file
  src/job-runner.ts            a whole job directory -> outputs + result.json
  src/cli.ts                   relspot-render command
  tests/                       *.test.ts, helpers/, fixtures/templates/
templates/README.md            the template authoring contract (Arabic)
templates/_shared/             runtime.js, base.css, sample.jpg
templates/news|quote|frame/    template.json, index.html, style.css, preview.jpg
brand/                         brand.json, logo.svg, logo-on-dark.svg, fonts/
examples/sample-job/           job.json and its input image
.github/workflows/ci.yml
```

---

### Task 1: Workspace and core schemas

**Files:**
- Create: `package.json`, `tsconfig.json`, `biome.json`, `vitest.config.ts`, `.gitignore`
- Create: `packages/core/package.json`, `packages/core/src/{sizes,manifest,job,index}.ts`
- Test: `packages/core/tests/{sizes,manifest,job}.test.ts`

**Interfaces:**
- Produces (all exported from `@relspot/core`):

```ts
export const SIZE_IDS = ["9:16", "1:1", "4:5", "16:9"] as const;
export type SizeId = (typeof SIZE_IDS)[number];
export const SIZES: Record<SizeId, { width: number; height: number; slug: string }>;

export type FieldValue = string | number | boolean;
export type MediaKind = "image" | "video";
export type MediaFit = "cover" | "contain" | "contain-blur";
type FieldBase = { key: string; label: string; required: boolean };
export type FieldDef =
  | (FieldBase & { type: "text"; maxChars: number; multiline?: boolean })
  | (FieldBase & { type: "enum"; options: string[]; default?: string })
  | (FieldBase & { type: "color" })
  | (FieldBase & { type: "boolean"; default?: boolean })
  | (FieldBase & { type: "number"; min: number; max: number; default?: number });
export interface MediaSlotDef {
  slot: string; accepts: MediaKind[]; min: number; max: number;
  fits: MediaFit[]; defaultFit: MediaFit;
}
export interface TemplateManifest {
  id: string; name: string; description: string; version: number;
  kinds: MediaKind[]; sizes: SizeId[]; fields: FieldDef[]; media: MediaSlotDef[];
  motion?: { inSec: number; outSec: number };
  example: { fields: Record<string, FieldValue> };
}
export class ManifestError extends Error { issues: string[] }
export function parseManifest(json: unknown): TemplateManifest; // throws ManifestError

export interface MediaItem { id: string; kind: MediaKind; file: string } // file is relative to <jobDir>/input
export interface MediaPlacement { mediaId: string; fit?: MediaFit; focusX?: number; focusY?: number }
export interface Piece {
  id: string; templateId: string; fields: Record<string, FieldValue>;
  media: Record<string, MediaPlacement[]>; sizes: SizeId[];
}
export interface JobSpec { version: 1; media: MediaItem[]; pieces: Piece[] }
export class JobSpecError extends Error { issues: string[] }
export function parseJobSpec(json: unknown): JobSpec; // throws JobSpecError
export type PieceIssueCode =
  | "unknown_field" | "missing_field" | "bad_type" | "too_long" | "bad_option"
  | "out_of_range" | "unknown_slot" | "slot_count" | "media_kind"
  | "unknown_media" | "bad_fit" | "size_unsupported";
export interface PieceIssue { code: PieceIssueCode; path: string; message: string }
export function validatePiece(piece: Piece, manifest: TemplateManifest, media: MediaItem[]): PieceIssue[];
export function countGraphemes(text: string): number;
```

- [ ] **Step 1: Scaffold the workspace**

Root `package.json`: `"private": true`, `"type": "module"`, `"workspaces": ["packages/*"]`, `"engines": {"node": ">=22"}`, scripts `check` = `biome check . && tsc --noEmit -p tsconfig.json`, `test` = `vitest run`, `render` = `tsx packages/renderer/src/cli.ts`. Dev dependencies: `typescript@^7`, `tsx@^4`, `vitest@^5`, `@biomejs/biome@^2`, `@types/node@^22`.

`tsconfig.json`: `strict`, `noUncheckedIndexedAccess`, `module` and `moduleResolution` `nodenext`, `target` `es2023`, `noEmit`, `allowImportingTsExtensions`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, `include: ["packages/*/src", "packages/*/tests", "scripts", "vitest.config.ts"]`. Imports carry the `.ts` extension. `packages/core/package.json`: name `@relspot/core`, `"exports": {".": "./src/index.ts"}`, dependency `zod@^4`.

`vitest.config.ts`: `include: ["packages/*/tests/**/*.test.ts"]`, `testTimeout: 30000`. `.gitignore`: `node_modules`, `*.log`, `examples/*/work`, `examples/*/output`. `biome.json`: formatter and recommended lint rules for TypeScript, JavaScript, JSON and CSS; ignore `node_modules`, `examples/*/work`, `examples/*/output` and HTML files.

- [ ] **Step 2: Write the failing tests**

```ts
// sizes.test.ts
expect(SIZES["9:16"]).toEqual({ width: 1080, height: 1920, slug: "9x16" });
expect(SIZES["1:1"]).toEqual({ width: 1080, height: 1080, slug: "1x1" });
expect(SIZES["4:5"]).toEqual({ width: 1080, height: 1350, slug: "4x5" });
expect(SIZES["16:9"]).toEqual({ width: 1920, height: 1080, slug: "16x9" });

// manifest.test.ts — `valid` is a complete manifest with a text field "headline"
// (maxChars 140) and one slot "main" (accepts image, min 1, max 1, fits cover).
// `f(key)` builds a required text field with maxChars 140; `slot` is that "main" slot.
expect(parseManifest(valid).id).toBe("news");
const bad = (patch: object) => () => parseManifest({ ...valid, ...patch });
expect(bad({ id: "News!" })).toThrow(ManifestError);            // id: /^[a-z][a-z0-9-]{1,39}$/
expect(bad({ sizes: [] })).toThrow(ManifestError);
expect(bad({ sizes: ["3:2"] })).toThrow(ManifestError);
expect(bad({ fields: [f("headline"), f("headline")] })).toThrow(/duplicate/);
expect(bad({ fields: [f("Head line")] })).toThrow(ManifestError); // key: /^[a-z][a-zA-Z0-9]{0,31}$/
expect(bad({ media: [{ ...slot, min: 2, max: 1 }] })).toThrow(ManifestError);
expect(bad({ media: [{ ...slot, max: 11 }] })).toThrow(ManifestError);
expect(bad({ media: [{ ...slot, defaultFit: "contain" }] })).toThrow(/defaultFit/);
expect(bad({ example: { fields: {} } })).toThrow(/headline/);    // example must satisfy required fields
try { parseManifest({ ...valid, name: 5 }); } catch (e) { expect((e as ManifestError).issues[0]).toMatch(/name/); }

// job.test.ts — `m` is the manifest above plus optional text "source" (maxChars 40),
// enum "layout" (options ["a","b"]), number "opacity" (0..1); `media` has image "m1" and video "v1".
const piece = (patch: Partial<Piece>): Piece => ({ id: "p1", templateId: "news",
  fields: { headline: "عنوان" }, media: { main: [{ mediaId: "m1" }] }, sizes: ["9:16"], ...patch });
const codes = (p: Piece) => validatePiece(p, m, media).map((i) => i.code);
expect(codes(piece({}))).toEqual([]);                                   // optional fields may be absent
expect(codes(piece({ fields: {} }))).toEqual(["missing_field"]);
expect(codes(piece({ fields: { headline: "x", extra: "y" } }))).toEqual(["unknown_field"]);
expect(codes(piece({ fields: { headline: 5 } }))).toEqual(["bad_type"]);
expect(codes(piece({ fields: { headline: "ا".repeat(141) } }))).toEqual(["too_long"]);
expect(codes(piece({ fields: { headline: "x", layout: "c" } }))).toEqual(["bad_option"]);
expect(codes(piece({ fields: { headline: "x", opacity: 2 } }))).toEqual(["out_of_range"]);
expect(codes(piece({ media: { main: [{ mediaId: "m1" }], other: [] } }))).toEqual(["unknown_slot"]);
expect(codes(piece({ media: { main: [] } }))).toEqual(["slot_count"]);
expect(codes(piece({ media: { main: [{ mediaId: "v1" }] } }))).toEqual(["media_kind"]);
expect(codes(piece({ media: { main: [{ mediaId: "zz" }] } }))).toEqual(["unknown_media"]);
expect(codes(piece({ media: { main: [{ mediaId: "m1", fit: "contain" }] } }))).toEqual(["bad_fit"]);
expect(codes(piece({ sizes: ["16:9"] }))).toEqual(["size_unsupported"]); // m.sizes lacks 16:9
expect(validatePiece(piece({ fields: { headline: "x", layout: "c" } }), m, media)[0]?.path).toBe("fields.layout");
expect(countGraphemes("مَرْحَبًا")).toBe(5);
expect(countGraphemes("👨‍👩‍👧")).toBe(1);
expect(() => parseJobSpec({ version: 2, media: [], pieces: [] })).toThrow(JobSpecError);
```

- [ ] **Step 3: Run the tests** — `npm test`. Expected: FAIL, modules not found.

- [ ] **Step 4: Implement `sizes.ts`, `manifest.ts`, `job.ts`, `index.ts`**

Schemas with zod; `issues` are `"<json.path>: <message>"` strings. `maxChars` is measured with `countGraphemes` (`Intl.Segmenter`, granularity `grapheme`). `focusX`/`focusY` must be within 0..1. A piece needs at least one size and each id must match `/^[a-z0-9][a-z0-9-]{0,31}$/`.

- [ ] **Step 5: Run** — `npm run check && npm test`. Expected: PASS.

- [ ] **Step 6: Commit** — `git add -A && git commit -m "Add workspace and core schemas"`

---

### Task 2: Renderer settings and the template catalog

**Files:**
- Create: `packages/renderer/package.json`, `packages/renderer/src/{config,templates}.ts`
- Create: `packages/renderer/tests/fixtures/templates/` (see step 1)
- Test: `packages/renderer/tests/{config,templates}.test.ts`

**Interfaces:**
- Consumes: `parseManifest`, `TemplateManifest` from Task 1.
- Produces:

```ts
export interface RendererConfig {
  templateRoots: { dir: string; builtin: boolean }[];
  brandDir: string; sharedDir: string; chromiumPath?: string;
  concurrency: number; imageScale: number; imageFormat: "jpeg" | "png";
  jpegQuality: number; maxInputEdge: number; pageTimeoutMs: number;
}
export class ConfigError extends Error {}
export function loadRendererConfig(
  env: Record<string, string | undefined>,
  machine?: { cores: number; memoryBytes: number },
): RendererConfig;

export interface LoadedTemplate { manifest: TemplateManifest; dir: string; builtin: boolean }
export type TemplateProblemCode =
  | "manifest_invalid" | "id_mismatch" | "missing_index" | "file_not_allowed"
  | "too_large" | "duplicate_id";
export interface TemplateProblem { dir: string; code: TemplateProblemCode; message: string }
export class TemplateError extends Error { problem: TemplateProblem }
export function loadTemplate(dir: string, builtin: boolean): Promise<LoadedTemplate>; // throws TemplateError
export function loadCatalog(roots: { dir: string; builtin: boolean }[]):
  Promise<{ templates: Map<string, LoadedTemplate>; problems: TemplateProblem[] }>;
```

- [ ] **Step 1: Create fixtures** under `tests/fixtures/templates/`: `ok-basic/` (valid `template.json` with id `ok-basic`, `index.html`), `bad-manifest/` (`template.json` = `{}`), `bad-id/` (manifest id `other`), `no-index/` (manifest only), `has-script/` (valid plus `run.sh`), `_ignored/` (anything). The symlink and oversize cases are built in a temp directory inside the test.

- [ ] **Step 2: Write the failing tests**

```ts
// config.test.ts
const GiB = 1024 ** 3;
const cfg = (env = {}, machine = { cores: 16, memoryBytes: 64 * GiB }) => loadRendererConfig(env, machine);
expect(cfg().concurrency).toBe(8);                                  // floor(min(cores/2, memory/2GiB)), at least 1, no upper cap
expect(cfg({}, { cores: 2, memoryBytes: 4 * GiB }).concurrency).toBe(1);
expect(cfg({}, { cores: 1, memoryBytes: 1 * GiB }).concurrency).toBe(1);
expect(cfg({}, { cores: 64, memoryBytes: 256 * GiB }).concurrency).toBe(32);
expect(cfg({}, { cores: 64, memoryBytes: 16 * GiB }).concurrency).toBe(8);
expect(cfg({ RELSPOT_RENDER_CONCURRENCY: "3" }).concurrency).toBe(3);
expect(cfg({ RELSPOT_RENDER_CONCURRENCY: "40" }).concurrency).toBe(40);
expect(() => cfg({ RELSPOT_RENDER_CONCURRENCY: "0" })).toThrow(ConfigError);
expect(cfg()).toMatchObject({ imageScale: 2, imageFormat: "jpeg", jpegQuality: 95, maxInputEdge: 8192, pageTimeoutMs: 15000 });
expect(cfg({ RELSPOT_IMAGE_SCALE: "4" }).imageScale).toBe(4);
expect(() => cfg({ RELSPOT_IMAGE_SCALE: "5" })).toThrow(ConfigError);
expect(() => cfg({ RELSPOT_IMAGE_FORMAT: "gif" })).toThrow(ConfigError);
expect(cfg({ RELSPOT_CHROMIUM_PATH: "/x/chrome" }).chromiumPath).toBe("/x/chrome");
expect(cfg().templateRoots[0]).toMatchObject({ builtin: true }); // defaults to <repo>/templates

// templates.test.ts
const { templates, problems } = await loadCatalog([{ dir: fixtures, builtin: true }]);
expect([...templates.keys()]).toEqual(["ok-basic"]);
const code = (name: string) => problems.find((p) => p.dir.endsWith(name))?.code;
expect(code("bad-manifest")).toBe("manifest_invalid");
expect(code("bad-id")).toBe("id_mismatch");
expect(code("no-index")).toBe("missing_index");
expect(code("has-script")).toBe("file_not_allowed");
expect(problems.some((p) => p.dir.endsWith("_ignored"))).toBe(false);
// temp dir: a copy of ok-basic containing a symlink -> file_not_allowed
// temp dir: a copy of ok-basic with a 6 MB png      -> too_large
// two roots that both hold ok-basic: first wins, second reported as duplicate_id
```

- [ ] **Step 3: Run** — `npm test`. Expected: FAIL.

- [ ] **Step 4: Implement `config.ts` and `templates.ts`**

Env names: `RELSPOT_TEMPLATE_ROOTS` (path-delimited list; the first is built-in, the rest are saved templates), `RELSPOT_BRAND_DIR`, `RELSPOT_CHROMIUM_PATH`, `RELSPOT_RENDER_CONCURRENCY`, `RELSPOT_IMAGE_SCALE` (integer 1..4), `RELSPOT_IMAGE_FORMAT`, `RELSPOT_JPEG_QUALITY` (1..100), `RELSPOT_MAX_INPUT_EDGE`, `RELSPOT_PAGE_TIMEOUT_MS`. When `machine` is omitted use `os.availableParallelism()` and `os.totalmem()`. Defaults for directories resolve from the repository root (`templates`, `brand`, `templates/_shared`).

A template folder may hold only `.html .css .js .json .svg .png .jpg .jpeg .webp .woff2` files, at most 40 files and 5 MB in total, no symlinks. The folder name must equal `manifest.id`. Folders starting with `_` are skipped. One broken template never fails the catalog.

- [ ] **Step 5: Run** — `npm run check && npm test`. Expected: PASS.

- [ ] **Step 6: Commit** — `git commit -m "Add renderer settings and template catalog"`

---

### Task 3: Brand

**Files:**
- Create: `packages/renderer/src/brand.ts`
- Create: `brand/brand.json`, `brand/logo.svg`, `brand/logo-on-dark.svg`, `brand/fonts/*.woff2`, `brand/fonts/OFL.txt`
- Test: `packages/renderer/tests/brand.test.ts`

**Interfaces:**
- Produces:

```ts
export interface FontFace { file: string; weight: number; unicodeRange?: string }
export interface Brand {
  name: string;
  colors: { primary: string; onPrimary: string; accent: string; background: string; text: string; muted: string };
  fonts: {
    heading: { family: string; faces: FontFace[] };
    body: { family: string; faces: FontFace[] };
    emoji?: { family: string; faces: FontFace[] }; // appended to both font stacks as a fallback
  };
  logo: { file: string; fileOnDark: string };
}
export class BrandError extends Error {}
export function loadBrand(dir: string): Promise<Brand>; // throws BrandError
export function brandCss(brand: Brand): string;
```

- [ ] **Step 1: Add the placeholder brand**

`brand.json`: name `relspot`; colours primary `#0F172A`, onPrimary `#FFFFFF`, accent `#E11D48`, background `#F8FAFC`, text `#0F172A`, muted `#64748B`. Fonts: add dev dependency `@fontsource/ibm-plex-sans-arabic`, copy its `arabic` and `latin` subset `.woff2` files for weights 400, 600 and 700 into `brand/fonts/`, and its licence text into `brand/fonts/OFL.txt`. Both `heading` and `body` use family `IBM Plex Sans Arabic`; each subset face carries the `unicodeRange` from the package's CSS. `emoji` uses family `Noto Color Emoji` with the single non-SVG `.woff2` from dev dependency `@fontsource/noto-color-emoji` (OFL-1.1; add its licence text beside the other). The two logos are a simple geometric mark drawn as SVG paths (no text), one for light and one for dark backgrounds.

- [ ] **Step 2: Write the failing tests**

```ts
const brand = await loadBrand(repoBrandDir);
expect(brand.colors.primary).toBe("#0F172A");
expect(brand.fonts.heading.faces.length).toBeGreaterThanOrEqual(6);
const css = brandCss(brand);
expect(css).toContain("--brand-primary: #0F172A");
expect(css).toContain("--brand-on-primary: #FFFFFF");
expect(css).toContain('--font-heading: "IBM Plex Sans Arabic"');
expect(css).toContain('--font-body: "IBM Plex Sans Arabic"');
expect(css.match(/@font-face/g)?.length).toBe(brand.fonts.heading.faces.length + 1); // identical families emit once, plus emoji
expect(css).toContain('--font-heading: "IBM Plex Sans Arabic", "Noto Color Emoji"');
expect(css).toMatch(/url\("\/brand\/fonts\/[^"]+\.woff2"\)/);
expect(css).toContain("unicode-range:");
// temp brand dirs:
await expect(loadBrand(withColor("primary", "red"))).rejects.toThrow(BrandError);        // only #RRGGBB
await expect(loadBrand(withFontFile("../x.woff2"))).rejects.toThrow(BrandError);         // must stay inside
await expect(loadBrand(withLogo("missing.svg"))).rejects.toThrow(BrandError);
```

- [ ] **Step 3: Run** — FAIL. **Step 4: Implement `brand.ts`.** `brandCss` emits one `@font-face` per distinct (family, file) and a `:root` block with `--brand-<kebab-colour>`, `--font-heading`, `--font-body`; the emoji family, when present, follows the main family in both stacks. **Step 5: Run** — `npm run check && npm test`, PASS.

- [ ] **Step 6: Commit** — `git commit -m "Add brand loading and placeholder identity"`

---

### Task 4: Resource router and browser launch

**Files:**
- Create: `packages/renderer/src/{resources,browser}.ts`
- Test: `packages/renderer/tests/resources.test.ts`

**Interfaces:**
- Produces:

```ts
export const ORIGIN = "https://relspot.local";
export type Served = { file: string } | { body: string | Buffer; contentType: string };
export interface Mount {
  prefix: string;                                   // e.g. "/template/"
  dir?: string;                                     // serve files under this directory
  resolve?: (relPath: string) => Served | undefined; // virtual entries; consulted before dir
}
export function resolveMounted(mounts: Mount[], urlPath: string): Promise<Served | undefined>;
export function attachRouter(context: BrowserContext, mounts: Mount[]): Promise<{ blocked: string[] }>;
export function launchChromium(chromiumPath?: string): Promise<Browser>;
```

- [ ] **Step 1: Write the failing tests**

```ts
// unit — `tpl` is a temp dir holding index.html, a.css and a symlink `out` -> ../secret.txt
const mounts: Mount[] = [
  { prefix: "/template/", dir: tpl },
  { prefix: "/brand/", resolve: (p) => (p === "brand.css" ? { body: "x{}", contentType: "text/css" } : undefined) },
];
const r = (p: string) => resolveMounted(mounts, p);
expect(await r("/template/index.html")).toEqual({ file: path.join(tpl, "index.html") });
expect(await r("/brand/brand.css")).toMatchObject({ contentType: "text/css" });
for (const p of ["/template/../secret.txt", "/template/%2e%2e/secret.txt", "/template//etc/passwd",
                 "/template/out", "/template/nope.css", "/other/x", "/template/"]) {
  expect(await r(p)).toBeUndefined();
}

// integration — index.html links a.css (body{color:rgb(1,2,3)}), has
// <img src="https://example.com/a.png"> and runs fetch("https://example.org/x").catch(()=>{})
const browser = await launchChromium(process.env.RELSPOT_CHROMIUM_PATH);
const context = await browser.newContext();
const { blocked } = await attachRouter(context, mounts);
const page = await context.newPage();
await page.goto(`${ORIGIN}/template/index.html`);
expect(await page.evaluate(() => getComputedStyle(document.body).color)).toBe("rgb(1, 2, 3)");
expect(blocked).toEqual(expect.arrayContaining(["https://example.com/a.png", "https://example.org/x"]));
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** `resolveMounted` decodes the path once, rejects any `..` segment, empty segment or NUL, and confirms with `fs.realpath` that the file is inside the mount directory. `attachRouter` uses `context.route("**/*")`: requests to `ORIGIN` are fulfilled from the mounts (404 when unresolved; content type from the extension), everything else is aborted and recorded. `launchChromium` passes `executablePath` only when given. Add `playwright` at exactly `1.63.0` to `packages/renderer`.

- [ ] **Step 4: Run** — `npm run check && npm test`. Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "Add resource router and browser launch"`

---

### Task 5: Template runtime and page opener

**Files:**
- Create: `templates/_shared/runtime.js`, `templates/_shared/base.css`, `templates/README.md`
- Create: `packages/renderer/src/page.ts`
- Create: `packages/renderer/tests/fixtures/templates/{rt-basic,rt-no-runtime}/` and `tests/helpers/images.ts`
- Test: `packages/renderer/tests/page.test.ts`

**Interfaces:**
- Consumes: `attachRouter`, `ORIGIN`, `Mount` (Task 4); `Brand`, `brandCss` (Task 3); `LoadedTemplate` (Task 2); core types.
- Produces:

```ts
export type RenderMode = "image" | "overlay";
export interface PageMedia {
  id: string; kind: MediaKind; url: string; width: number; height: number;
  fit: MediaFit; focusX: number; focusY: number;
}
export interface PageData {
  mode: RenderMode;
  size: { id: SizeId; slug: string; width: number; height: number };
  fields: Record<string, FieldValue>;
  media: Record<string, PageMedia[]>;
  brand: { name: string; logoUrl: string; logoOnDarkUrl: string };
}
export interface OverflowIssue { field: string; kind: "clipped" | "outside" }
export interface PageReport { overflow: OverflowIssue[]; lowRes: string[] }
export class TemplateTimeoutError extends Error {}
export function openTemplatePage(browser: Browser, opts: {
  template: LoadedTemplate; brand: Brand; brandDir: string; sharedDir: string;
  data: PageData; mediaFiles: Record<string, string>; // media id -> absolute file
  scale: number; timeoutMs: number;
}): Promise<{ page: Page; report: PageReport; blocked: string[]; close(): Promise<void> }>;
// tests/helpers/images.ts
export function makeImage(file: string, width: number, height: number, opts?: { orientation?: number; alpha?: boolean }): Promise<void>;
```

- The browser contract a template author relies on (also written up in `templates/README.md`, in Arabic, with one complete example):

| In the template | What the runtime does |
|---|---|
| `<link rel="stylesheet" href="/brand/brand.css">`, `<link rel="stylesheet" href="/shared/base.css">`, `<script src="/shared/runtime.js" defer></script>` | required includes |
| `data-field="key"` | sets `textContent` to the field value and `dir="auto"` |
| `data-if="key"` | removes the element when the field is missing, empty or `false`; for a slot name, when the slot has no media |
| `data-slot="name"` | image mode: inserts the media (`cover` → one `<img>` with `object-fit: cover` and `object-position` from focus; `contain` → `object-fit: contain`; `contain-blur` → two `<img>`: a blurred cover copy first, the contained copy last). Overlay mode with video media: leaves the element empty and transparent |
| `data-fit="min,max"` | sets the largest `font-size` in px within `[min,max]` at which the element does not overflow its own box |
| `data-logo` / `data-logo="on-dark"` on an `<img>` | sets `src` to the brand logo |
| `<html>` | gets `data-size="9x16"`, `data-mode="image"`, `data-f-<kebab-key>="value"` for enum and boolean fields, and CSS variables `--f-<kebab-key>` for colour and number fields |
| `window.RELSPOT` | the `PageData` object |
| `window.RELSPOT_READY` | `true` once fonts are loaded, images decoded and fitting is done |
| `window.RELSPOT_REPORT()` | returns `PageReport` |

- [ ] **Step 1: Create the fixtures** — `rt-basic`: fields `headline` (text, required, maxChars 2000), `source` (text, optional, maxChars 40), `layout` (enum `a|b`, default `a`), `accent` (colour, optional); slot `main` (image or video, 0..1, fits cover/contain/contain-blur, default cover). Its `index.html` has a full-size `[data-slot="main"]`, a 900×400 px box `[data-field="headline"][data-fit="40,96"]` in the heading font at weight 700, `<p data-if="source"><span data-field="source"></span></p>` and `<img data-logo>`. `rt-no-runtime`: the same manifest under its own id, with an `index.html` that does not load `runtime.js`.

- [ ] **Step 2: Write the failing tests** (`open(patch)` calls `openTemplatePage` on `rt-basic` at `9:16`, scale 1, with data overrides)

```ts
const AR = "عنوان قصير";
let o = await open({ fields: { headline: AR } });
const h = o.page.locator('[data-field="headline"]');
expect(await h.textContent()).toBe(AR);
expect(await h.getAttribute("dir")).toBe("auto");
expect(await h.evaluate((e) => getComputedStyle(e).direction)).toBe("rtl");
expect(await h.evaluate((e) => getComputedStyle(e).fontSize)).toBe("96px");       // short text keeps max
expect(await o.page.locator('[data-if="source"]').count()).toBe(0);               // optional removed
expect(await o.page.evaluate(() => document.documentElement.dataset.size)).toBe("9x16");
expect(await o.page.evaluate(() => document.documentElement.dataset.mode)).toBe("image");
const loaded = () => o.page.evaluate(() => [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replaceAll('"', "")));
expect(await loaded()).toContain("IBM Plex Sans Arabic");                         // bundled font, not a system one
expect(o.report).toEqual({ overflow: [], lowRes: [] });
expect(o.blocked).toEqual([]);

o = await open({ fields: { headline: "Latin headline", layout: "b", accent: "#00FF00" } });
expect(await o.page.locator('[data-field="headline"]').evaluate((e) => getComputedStyle(e).direction)).toBe("ltr");
expect(await o.page.evaluate(() => document.documentElement.getAttribute("data-f-layout"))).toBe("b");
expect(await o.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--f-accent").trim())).toBe("#00FF00");

// Review Focus 1: mixed long text shrinks and still fits
const MIXED = "عاجل 🔴 وزارة الصحة تعلن 1,250 حالة — WHO report says مَرْحَبًا ".repeat(2).trim();
o = await open({ fields: { headline: MIXED } });
const px = await o.page.locator('[data-field="headline"]').evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
expect(px).toBeLessThan(96); expect(px).toBeGreaterThanOrEqual(40);
expect(await loaded()).toContain("Noto Color Emoji");                             // the emoji has a real glyph
expect(await o.page.locator('[data-field="headline"]').evaluate((e) => e.scrollHeight <= e.clientHeight + 1)).toBe(true);
expect(o.report.overflow).toEqual([]);

o = await open({ fields: { headline: "كلمة ".repeat(300) } });                    // cannot fit even at 40px
expect(o.report.overflow).toContainEqual({ field: "headline", kind: "clipped" });

// slots — image files made with makeImage(), served through mediaFiles
o = await open({ media: { main: [media("m1", 2000, 3000, { fit: "cover", focusX: 0.3, focusY: 0.5 })] } });
const img = o.page.locator('[data-slot="main"] img');
expect(await img.count()).toBe(1);
expect(await img.evaluate((e) => getComputedStyle(e).objectFit)).toBe("cover");
expect(await img.evaluate((e) => getComputedStyle(e).objectPosition)).toBe("30% 50%");
o = await open({ media: { main: [media("m1", 2000, 3000, { fit: "contain-blur" })] } });
expect(await o.page.locator('[data-slot="main"] img').count()).toBe(2);
o = await open({ media: { main: [media("m1", 200, 200, { fit: "cover" })] } });      // Review Focus 3
expect(o.report.lowRes).toEqual(["m1"]);
o = await open({ mode: "overlay", media: { main: [{ ...media("v1", 1920, 1080, {}), kind: "video" }] } });
expect(await o.page.locator('[data-slot="main"] > *').count()).toBe(0);

await expect(open({}, { template: "rt-no-runtime", timeoutMs: 1000 })).rejects.toThrow(TemplateTimeoutError);
```

- [ ] **Step 3: Run** — FAIL.

- [ ] **Step 4: Implement `runtime.js`, `base.css`, `page.ts`, `templates/README.md`**

`openTemplatePage` creates a context with the size as viewport and `deviceScaleFactor: scale`, attaches a router with mounts `/template/` (template dir), `/shared/` (shared dir), `/brand/` (brand dir plus virtual `brand.css` from `brandCss`) and `/media/<id>` (virtual, from `mediaFiles`), injects `window.RELSPOT` with `addInitScript`, navigates to `${ORIGIN}/template/index.html`, waits for `window.RELSPOT_READY === true` within `timeoutMs` (else `TemplateTimeoutError`), then reads `RELSPOT_REPORT()`.

`runtime.js` is plain browser JavaScript with no dependencies. Fitting is a binary search on `font-size` (integer px) over `[min,max]` using `scrollHeight > clientHeight || scrollWidth > clientWidth`. A field is `clipped` when its element (or its nearest `data-fit` ancestor) still overflows after fitting, and `outside` when its bounding box leaves the viewport. `lowRes` lists image media drawn larger than their natural size: scale above 1, where scale is `max(boxW/naturalW, boxH/naturalH)` for `cover` and `min(...)` for `contain` and `contain-blur` (box in CSS pixels). `base.css` resets margins, sets `font-family: var(--font-body)`, makes `html, body` exactly the viewport with `overflow: hidden`, and makes `[data-slot]` a positioned box whose images fill it.

- [ ] **Step 5: Run** — `npm run check && npm test`. Expected: PASS.

- [ ] **Step 6: Commit** — `git commit -m "Add template runtime and page opener"`

---

### Task 6: Input image preparation

**Files:**
- Create: `packages/renderer/src/media.ts`
- Test: `packages/renderer/tests/media.test.ts`

**Interfaces:**
- Consumes: `MediaItem` (Task 1), `makeImage` (Task 5).
- Produces:

```ts
export interface PreparedMedia { id: string; kind: "image"; file: string; width: number; height: number }
export type MediaErrorCode = "outside" | "missing" | "corrupt" | "unsupported";
export class MediaError extends Error { code: MediaErrorCode; mediaId: string }
export function prepareImage(item: MediaItem, jobDir: string, maxEdge: number): Promise<PreparedMedia>;
```

- [ ] **Step 1: Write the failing tests** (each builds its input under a temp `<jobDir>/input/`)

```ts
const prep = (file: string, maxEdge = 8192) => prepareImage({ id: "m1", kind: "image", file }, jobDir, maxEdge);
// EXIF orientation 6 on a 400x200 file -> upright 200x400
await makeImage(inp("rot.jpg"), 400, 200, { orientation: 6 });
expect(await prep("rot.jpg")).toMatchObject({ width: 200, height: 400 });
// Display-P3 and CMYK inputs come out as sRGB
for (const f of ["p3.jpg", "cmyk.jpg"]) expect((await sharp((await prep(f)).file).metadata()).space).toBe("srgb");
// oversize is reduced to maxEdge, aspect kept; small images are never enlarged
await makeImage(inp("huge.jpg"), 10000, 5000);
expect(await prep("huge.jpg")).toMatchObject({ width: 8192, height: 4096 });
await makeImage(inp("small.jpg"), 300, 200);
expect(await prep("small.jpg")).toMatchObject({ width: 300, height: 200 });
// alpha is preserved
await makeImage(inp("a.png"), 100, 100, { alpha: true });
expect((await sharp((await prep("a.png")).file).metadata()).hasAlpha).toBe(true);
// a format sharp cannot read but ffmpeg can (BMP made with ffmpeg lavfi) still works
expect(await prep("x.bmp")).toMatchObject({ width: 64, height: 64 });
// failures are named
const code = (file: string) => prep(file).then(() => "ok", (e: MediaError) => e.code);
expect(await code("../escape.jpg")).toBe("outside");
expect(await code("nope.jpg")).toBe("missing");
expect(await code("garbage.jpg")).toBe("corrupt");      // random bytes
expect(await code("notes.txt")).toBe("unsupported");    // plain text
// output lands in <jobDir>/work/, never in input/
expect((await prep("small.jpg")).file.startsWith(path.join(jobDir, "work"))).toBe(true);
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement `prepareImage`.** With sharp: auto-orient, convert to sRGB, `resize` to fit `maxEdge` without enlargement, write `work/<id>.png` when the image has alpha, otherwise `work/<id>.jpg` at quality 98 with 4:4:4 chroma. When sharp cannot read the format, convert the first frame to PNG with `ffmpeg` through `execFile` and run the same pipeline; if that also fails the code is `unsupported`. `item.file` must resolve (after `realpath`) inside `<jobDir>/input`. Add `sharp` to `packages/renderer`.

- [ ] **Step 4: Run** — `npm run check && npm test`. Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "Add input image preparation"`

---

### Task 7: Browser pool and single-image render

**Files:**
- Modify: `packages/renderer/src/browser.ts`
- Create: `packages/renderer/src/render-image.ts`, `packages/renderer/tests/helpers/deps.ts`, `packages/renderer/tests/fixtures/templates/rt-network/`
- Test: `packages/renderer/tests/{browser,render-image}.test.ts`

**Interfaces:**
- Consumes: `launchChromium` (Task 4), `openTemplatePage`, `OverflowIssue` (Task 5), `PreparedMedia` (Task 6), `LoadedTemplate`, `RendererConfig` (Task 2), `Brand` (Task 3).
- Produces:

```ts
export class BrowserPool {
  constructor(opts: { chromiumPath?: string; concurrency: number });
  run<T>(fn: (browser: Browser) => Promise<T>): Promise<T>; // at most `concurrency` at once; relaunches a dead browser
  close(): Promise<void>;
}
export interface RenderDeps { pool: BrowserPool; catalog: Map<string, LoadedTemplate>; brand: Brand; config: RendererConfig }
export interface RenderImageRequest {
  piece: Piece; size: SizeId; media: PreparedMedia[]; outFile: string;
  scale: number; format: "jpeg" | "png"; jpegQuality: number;
}
export interface RenderImageResult { outFile: string; width: number; height: number; lowResolution: boolean }
export class OverflowError extends Error { issues: OverflowIssue[] }
export class BlockedRequestError extends Error { urls: string[] }
export class UnknownTemplateError extends Error {}
export function renderImage(deps: RenderDeps, req: RenderImageRequest): Promise<RenderImageResult>;
// tests/helpers/deps.ts
export function makeDeps(opts?: { concurrency?: number; extraRoots?: string[] }): Promise<RenderDeps>; // fixtures + repo brand
```

- [ ] **Step 1: Write the failing tests** (`req(patch)` builds a request for fixture `rt-basic`, one prepared 2000×3000 image in slot `main`, size `9:16`)

```ts
const res = await renderImage(deps, req({ scale: 2, format: "jpeg", jpegQuality: 95 }));
const meta = await sharp(res.outFile).metadata();
expect([meta.width, meta.height, meta.format]).toEqual([2160, 3840, "jpeg"]);
expect(meta.chromaSubsampling).toBe("4:4:4");
expect(res).toMatchObject({ width: 2160, height: 3840, lowResolution: false });
expect((await sharp((await renderImage(deps, req({ scale: 4, format: "png" }))).outFile).metadata()).width).toBe(4320);
expect((await sharp((await renderImage(deps, req({ scale: 1, size: "16:9", format: "png" }))).outFile).metadata()).width).toBe(1920);

// same input, same bytes
const a = await renderImage(deps, req({ format: "png", outFile: tmp("a.png") }));
const b = await renderImage(deps, req({ format: "png", outFile: tmp("b.png") }));
expect(sha256(a.outFile)).toBe(sha256(b.outFile));

// failures write nothing
const long = req({ piece: withHeadline("كلمة ".repeat(300)), outFile: tmp("o.png") });
await expect(renderImage(deps, long)).rejects.toThrow(OverflowError);
expect(fs.existsSync(tmp("o.png"))).toBe(false);
await expect(renderImage(deps, req({ piece: forTemplate("rt-network") }))).rejects.toThrow(BlockedRequestError); // fixture loads https://example.com/x.css
await expect(renderImage(deps, req({ piece: forTemplate("nope") }))).rejects.toThrow(UnknownTemplateError);
expect((await renderImage(deps, req({ media: [tiny200] }))).lowResolution).toBe(true);

// pool: limit holds, concurrent renders do not mix, a dead browser is replaced
const pool = new BrowserPool({ concurrency: 2 });
let live = 0, peak = 0;
await Promise.all(Array.from({ length: 8 }, () => pool.run(async () => { peak = Math.max(peak, ++live); await sleep(50); live--; })));
expect(peak).toBe(2);
const deps2 = await makeDeps({ concurrency: 3 });
const heads = ["واحد", "اثنان", "ثلاثة", "أربعة", "خمسة", "ستة"];
const parallel = await Promise.all(heads.map((t, i) => renderImage(deps2, req({ piece: withHeadline(t), format: "png", outFile: tmp(`p${i}.png`) }))));
for (const [i, t] of heads.entries()) {
  const solo = await renderImage(deps2, req({ piece: withHeadline(t), format: "png", outFile: tmp(`s${i}.png`) }));
  expect(sha256(parallel[i]!.outFile)).toBe(sha256(solo.outFile));
}
await pool.run(async (browser) => { await browser.close(); });
expect(await pool.run(async (browser) => browser.isConnected())).toBe(true);
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement `BrowserPool` and `renderImage`.** The pool keeps one shared browser and limits how many `run` callbacks are active; each render opens its own context. `renderImage` resolves the template, builds `PageData` (media URLs `/media/<id>`, fit defaulting to the slot's `defaultFit`, focus defaulting to 0.5), opens the page inside `pool.run`, throws `BlockedRequestError` when `blocked` is non-empty and `OverflowError` when `report.overflow` is non-empty, screenshots the viewport as PNG, then writes `outFile` with sharp: PNG as is, JPEG at `jpegQuality` with `chromaSubsampling: "4:4:4"` and mozjpeg. The page is always closed. `lowResolution` is `report.lowRes.length > 0`.

- [ ] **Step 4: Run** — `npm run check && npm test`. Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "Add browser pool and image rendering"`

---

### Task 8: Job runner and command line

**Files:**
- Create: `packages/renderer/src/{job-runner,cli,index}.ts`, `packages/renderer/tests/helpers/{cli,jobs}.ts`
- Modify: `packages/renderer/package.json` (`"bin": {"relspot-render": "./src/cli.ts"}`)
- Test: `packages/renderer/tests/{job-runner,cli}.test.ts`

**Interfaces:**
- Consumes: `parseJobSpec`, `validatePiece`, `SIZES` (Task 1); `loadRendererConfig`, `loadCatalog` (Task 2); `loadBrand` (Task 3); `prepareImage`, `MediaError` (Task 6); `renderImage`, `RenderDeps`, `BrowserPool`, error classes (Task 7).
- Produces:

```ts
export type Quality = "preview" | "final";
export interface JobOutput { pieceId: string; size: SizeId; file: string; width: number; height: number; lowResolution: boolean } // file relative to jobDir
export type JobFailureCode = "invalid_piece" | "unknown_template" | "unsupported_media_kind" | "media_error" | "overflow" | "blocked_request" | "template_timeout" | "internal";
export interface JobFailure { pieceId: string; size?: SizeId; code: JobFailureCode; message: string; details?: unknown }
export interface JobResult { ok: boolean; quality: Quality; outputs: JobOutput[]; failures: JobFailure[] }
export class JobError extends Error {}
export function createRenderDeps(config: RendererConfig): Promise<RenderDeps & { problems: TemplateProblem[] }>;
export function renderJob(deps: RenderDeps, jobDir: string, opts: { quality: Quality; scale?: number; format?: "jpeg" | "png" }): Promise<JobResult>;
// tests/helpers/cli.ts — runs `npx tsx packages/renderer/src/cli.ts ...args` with execFile; env is added to process.env
export function cli(args: string[], env?: Record<string, string>): Promise<{ exitCode: number; stdout: string; stderr: string }>;
// tests/helpers/jobs.ts — writes a temp job directory, generating a 2000x3000 input file for every image item
export function makeJob(spec: JobSpec): Promise<string>;
```

- Job directory layout: `job.json` (a `JobSpec`), `input/` (media files), `work/` (prepared media), `output/<quality>/<pieceId>-<sizeSlug>.<ext>` and `output/<quality>/result.json` (the `JobResult`).
- Command: `relspot-render job <jobDir> [--preview] [--scale N] [--format jpeg|png]` exits 0 when `ok`, else 1, printing one line per output and per failure. `relspot-render check-templates` prints catalog problems and exits 1 when there are any.

- [ ] **Step 1: Write the failing tests** (`makeJob(spec)` writes a temp job directory with generated input images; templates come from the fixtures)

```ts
const dir = await makeJob({ version: 1, media: [img("m1"), img("m2")], pieces: [
  { id: "p1", templateId: "rt-basic", fields: { headline: "الأولى" }, media: { main: [{ mediaId: "m1" }] }, sizes: ["9:16", "1:1"] },
  { id: "p2", templateId: "rt-basic", fields: { headline: "الثانية" }, media: { main: [{ mediaId: "m2" }] }, sizes: ["16:9"] },
] });
const final = await renderJob(deps, dir, { quality: "final" });
expect(final.ok).toBe(true);
expect(final.outputs.map((o) => o.file).sort()).toEqual(
  ["output/final/p1-1x1.jpg", "output/final/p1-9x16.jpg", "output/final/p2-16x9.jpg"]);
expect(final.outputs.find((o) => o.file.endsWith("p1-9x16.jpg"))).toMatchObject({ width: 2160, height: 3840 });
expect(JSON.parse(fs.readFileSync(path.join(dir, "output/final/result.json"), "utf8")).ok).toBe(true);

const preview = await renderJob(deps, dir, { quality: "preview" });
expect(preview.outputs.find((o) => o.file === "output/preview/p1-9x16.jpg")).toMatchObject({ width: 1080, height: 1920 });

// one bad piece does not stop the others
const mixed = await renderJob(deps, await makeJob(withPieces([goodPiece, { ...goodPiece, id: "p9", fields: { nope: 1 } }])), { quality: "final" });
expect(mixed.ok).toBe(false);
expect(mixed.outputs).toHaveLength(1);
expect(mixed.failures).toMatchObject([{ pieceId: "p9", code: "invalid_piece" }]);
const failCode = async (spec: JobSpec) => (await renderJob(deps, await makeJob(spec), { quality: "final" })).failures[0]?.code;
expect(await failCode(withPieces([{ ...goodPiece, templateId: "nope" }]))).toBe("unknown_template");
expect(await failCode(withVideoMedia)).toBe("unsupported_media_kind");
expect(await failCode(withMissingInputFile)).toBe("media_error");
expect(await failCode(withPieces([{ ...goodPiece, fields: { headline: "كلمة ".repeat(300) } }]))).toBe("overflow"); // 1500 graphemes: valid, cannot fit
await expect(renderJob(deps, emptyDir, { quality: "final" })).rejects.toThrow(JobError); // no job.json

// cli.test.ts
const FX = { RELSPOT_TEMPLATE_ROOTS: fixtures };
expect((await cli(["job", dir], FX)).exitCode).toBe(0);
expect((await cli(["job", dir], FX)).stdout).toMatch(/p1-9x16\.jpg\s+2160x3840/);
expect((await cli(["job", badDir], FX)).exitCode).toBe(1);
expect((await cli(["job", dir, "--scale", "9"], FX)).exitCode).toBe(1);     // bad option is reported, not a crash
expect((await cli(["check-templates"], FX)).exitCode).toBe(1);               // fixtures hold broken templates
```

- [ ] **Step 2: Run** — FAIL.

- [ ] **Step 3: Implement.** `renderJob` parses and validates everything before rendering, prepares each referenced image once, then renders each valid piece at each size through the pool in parallel. Defaults: final = `config.imageScale`, `config.imageFormat`, `config.jpegQuality`; preview = scale 1, JPEG quality 80. Each error class maps to its failure code; anything else is `internal`. `result.json` is written last. `cli.ts` parses arguments with `node:util` `parseArgs` and always closes the pool.

- [ ] **Step 4: Run** — `npm run check && npm test`. Expected: PASS.

- [ ] **Step 5: Commit** — `git commit -m "Add job runner and relspot-render command"`

---

### Task 9: Template «خبر» (`news`), previews and the template test matrix

**Files:**
- Create: `templates/news/{template.json,index.html,style.css}`, `templates/_shared/sample.jpg`, `scripts/make-sample.ts`
- Create: `packages/renderer/tests/helpers/matrix.ts`
- Modify: `packages/renderer/src/cli.ts` (add `previews`)
- Test: `packages/renderer/tests/template-news.test.ts`

**Interfaces:**
- Consumes: `renderImage`, `openTemplatePage`, `makeDeps`, `validatePiece`.
- Produces:

```ts
// tests/helpers/matrix.ts
export const TEXT = { arShort: string, latin: string, mixed: string }; // mixed has emoji, digits, diacritics, Arabic and Latin
export function fill(char: string, graphemes: number): string;         // words of 2-7 letters up to exactly `graphemes`
export function expectTemplateFits(templateId: string, cases: { name: string; fields: Record<string, FieldValue>; media?: Record<string, "landscape" | "portrait" | "square" | "tiny"> }[]): void;
// registers one vitest test per case x manifest size that asserts: validatePiece returns [],
// the page report has no overflow, nothing was blocked, and no [data-field] element is empty.
```

- Command added: `relspot-render previews` writes `preview.jpg` into every built-in template folder: the first manifest size rendered at scale 1 from `manifest.example` and `templates/_shared/sample.jpg`, reduced to 540 px wide, JPEG quality 80.

- Manifest for `news`: name `خبر`; kinds `image`, `video`; all four sizes; fields `headline` (text, required, maxChars 140, multiline), `kicker` (text, optional, maxChars 24), `source` (text, optional, maxChars 40); slot `main` (image or video, 1..1, fits `cover` and `contain-blur`, default `cover`); motion `inSec` 0.8, `outSec` 0.5. The `description` says in Arabic when to choose it: a news item or announcement with one photo or clip and a headline.

- Layout: the media fills the frame. A bottom scrim in the brand primary colour fades upward. On it, bottom-aligned with a 64 px safe margin: the kicker as a small chip in the accent colour, the headline in the heading font at weight 700 fitted between 44 and 84 px (between 40 and 72 px on `16:9`), then the source line in a lighter, smaller style. The on-dark logo sits in the top corner on the inline-start side, over a faint top scrim so it stays legible on bright photos. Use logical CSS properties throughout.

- [ ] **Step 1: Generate the sample photo** — `scripts/make-sample.ts` writes a 2400×3200 abstract gradient with soft noise to `templates/_shared/sample.jpg` (under 400 KB). Commit the output.

- [ ] **Step 2: Write the failing tests**

```ts
expectTemplateFits("news", [
  { name: "short", fields: { headline: TEXT.arShort }, media: { main: "portrait" } },
  { name: "all fields", fields: { headline: TEXT.arShort, kicker: "عاجل", source: "وكالة الأنباء" }, media: { main: "landscape" } },
  { name: "max length", fields: { headline: fill("ع", 140), kicker: fill("ع", 24), source: fill("ع", 40) }, media: { main: "square" } },
  { name: "latin", fields: { headline: TEXT.latin, source: "Reuters" }, media: { main: "landscape" } },
  { name: "mixed", fields: { headline: TEXT.mixed }, media: { main: "portrait" } },
  { name: "tiny image", fields: { headline: TEXT.arShort }, media: { main: "tiny" } },
]);
// optional parts leave no trace
const o = await openNews({ headline: TEXT.arShort });
expect(await o.page.locator('[data-if="kicker"], [data-if="source"]').count()).toBe(0);
// contain-blur keeps the whole image
const c = await openNews({ headline: TEXT.arShort }, { fit: "contain-blur" });
expect(await c.page.locator('[data-slot="main"] img').count()).toBe(2);
// the catalog accepts it and the preview command writes a file
expect((await loadCatalog([{ dir: repoTemplates, builtin: true }])).problems).toEqual([]);
expect((await cli(["previews"])).exitCode).toBe(0);
expect((await sharp(path.join(repoTemplates, "news/preview.jpg")).metadata()).width).toBe(540);
```

- [ ] **Step 3: Run** — FAIL.

- [ ] **Step 4: Build the template, the matrix helper and the `previews` command.**

- [ ] **Step 5: Look at it.** Render `news` at all four sizes with the "all fields" and "max length" cases at scale 1 and open the images. Fix anything a designer would reject: cramped margins, weak contrast between text and photo, a headline that looks lost when short. Re-run the tests.

- [ ] **Step 6: Run** — `npm run check && npm test`. Expected: PASS.

- [ ] **Step 7: Commit** — `git commit -m "Add news template, previews and template test matrix"`

---

### Task 10: Template «اقتباس» (`quote`)

**Files:**
- Create: `templates/quote/{template.json,index.html,style.css,preview.jpg}`
- Test: `packages/renderer/tests/template-quote.test.ts`

**Interfaces:**
- Consumes: `expectTemplateFits`, `TEXT`, `fill` (Task 9).

- Manifest: name `اقتباس`; kinds `image`; all four sizes; fields `quote` (text, required, maxChars 280, multiline), `speaker` (text, required, maxChars 50), `role` (text, optional, maxChars 60); slot `portrait` (image, 0..1, fits `cover`, default `cover`). Description in Arabic: a statement attributed to a named person, with or without their photo.

- Layout: brand background. A large quotation mark in the accent colour. The quote in the heading font at weight 600, fitted between 40 and 88 px, taking most of the frame. Below it the speaker's name at weight 700 and the role in the muted colour. With a portrait: a circular photo beside the name on `9:16`, `1:1` and `4:5`, and a full-height photo panel on the start side on `16:9`. Without a portrait the text block centres and nothing is left where the photo was. Logo in a bottom corner.

- [ ] **Step 1: Write the failing tests**

```ts
expectTemplateFits("quote", [
  { name: "with portrait", fields: { quote: TEXT.arShort, speaker: "فلان الفلاني", role: "وزير الصحة" }, media: { portrait: "portrait" } },
  { name: "no portrait, no role", fields: { quote: TEXT.arShort, speaker: "فلان الفلاني" } },
  { name: "max length", fields: { quote: fill("ع", 280), speaker: fill("ع", 50), role: fill("ع", 60) }, media: { portrait: "square" } },
  { name: "latin", fields: { quote: TEXT.latin, speaker: "Jane Doe", role: "Minister of Health" } },
  { name: "mixed", fields: { quote: TEXT.mixed, speaker: "فلان" }, media: { portrait: "tiny" } },
]);
const o = await openQuote({ quote: TEXT.arShort, speaker: "فلان" });               // no portrait, no role
expect(await o.page.locator('[data-if="portrait"], [data-if="role"]').count()).toBe(0);
expect((await sharp(path.join(repoTemplates, "quote/preview.jpg")).metadata()).width).toBe(540);
```

- [ ] **Step 2: Run** — FAIL. **Step 3: Build the template; run `npm run render -- previews`.**
- [ ] **Step 4: Look at it** at all four sizes, with and without a portrait, short and maximum text; fix what a designer would reject.
- [ ] **Step 5: Run** — `npm run check && npm test`. Expected: PASS.
- [ ] **Step 6: Commit** — `git commit -m "Add quote template"`

---

### Task 11: Template «إطار» (`frame`)

**Files:**
- Create: `templates/frame/{template.json,index.html,style.css,preview.jpg}`
- Test: `packages/renderer/tests/template-frame.test.ts`

**Interfaces:**
- Consumes: `expectTemplateFits`, `TEXT`, `fill` (Task 9).

- Manifest: name `إطار`; kinds `image`, `video`; all four sizes; fields `caption` (text, optional, maxChars 120); slot `main` (image or video, 1..1, fits `contain-blur` and `contain`, default `contain-blur`); motion `inSec` 0.5, `outSec` 0.3. Description in Arabic: a finished design or a photo that must stay whole and uncropped, with only the brand strip and an optional line added.

- Layout: the media is shown whole, never cropped and never covered. A brand strip in the primary colour runs along the bottom, holding the on-dark logo and the caption fitted between 28 and 48 px. Without a caption the strip is thinner and holds only the logo. With `contain-blur` the area around the media is a blurred copy of it; with `contain` it is the brand background colour.

- [ ] **Step 1: Write the failing tests**

```ts
expectTemplateFits("frame", [
  { name: "caption", fields: { caption: TEXT.arShort }, media: { main: "landscape" } },
  { name: "no caption", fields: {}, media: { main: "portrait" } },
  { name: "max length", fields: { caption: fill("ع", 120) }, media: { main: "square" } },
  { name: "latin", fields: { caption: TEXT.latin }, media: { main: "tiny" } },
]);
// the media is never cropped or covered, on every size and with both fits
for (const size of SIZE_IDS) for (const fit of ["contain-blur", "contain"] as const) {
  const o = await openFrame({ caption: TEXT.arShort }, { size, fit, image: [1600, 900] });
  const shown = o.page.locator('[data-slot="main"] img').last();
  expect(await shown.evaluate((e) => getComputedStyle(e).objectFit)).toBe("contain");
  expect(await o.page.evaluate(() => {
    const img = [...document.querySelectorAll('[data-slot="main"] img')].at(-1)!.getBoundingClientRect();
    const slot = document.querySelector('[data-slot="main"]')!.getBoundingClientRect();
    const strip = document.querySelector("[data-strip]")!.getBoundingClientRect();
    const inside = img.left >= slot.left - 1 && img.right <= slot.right + 1 && img.top >= slot.top - 1 && img.bottom <= slot.bottom + 1;
    return inside && slot.top >= 0 && slot.bottom <= strip.top + 1 && strip.bottom <= innerHeight + 1;
  })).toBe(true);
}
expect(await (await openFrame({})).page.locator('[data-if="caption"]').count()).toBe(0);
expect((await sharp(path.join(repoTemplates, "frame/preview.jpg")).metadata()).width).toBe(540);
```

- [ ] **Step 2: Run** — FAIL. **Step 3: Build the template; run `npm run render -- previews`.**
- [ ] **Step 4: Look at it** at all four sizes with landscape, portrait and square media; fix what a designer would reject.
- [ ] **Step 5: Run** — `npm run check && npm test`. Expected: PASS.
- [ ] **Step 6: Commit** — `git commit -m "Add frame template"`

---

### Task 12: Sample job, continuous integration and the acceptance run

**Files:**
- Create: `examples/sample-job/job.json`, `examples/sample-job/input/photo.jpg`
- Create: `.github/workflows/ci.yml`
- Modify: `README.md`
- Test: `packages/renderer/tests/acceptance.test.ts`

**Interfaces:**
- Consumes: the `relspot-render` command (Tasks 8, 9) and the three templates.

- [ ] **Step 1: Add the sample job** — `input/photo.jpg` is a copy of `templates/_shared/sample.jpg`. `job.json` has media `m1` and three pieces using it: `news` (headline, kicker, source; sizes `9:16`, `1:1`), `quote` (quote, speaker, role, portrait `m1`; sizes `4:5`, `16:9`), `frame` (caption; sizes `9:16`, `16:9`). All text is Arabic.

- [ ] **Step 2: Write the failing test**

```ts
const dir = await copyToTemp("examples/sample-job");
const { exitCode, stdout } = await cli(["job", dir]);
expect(exitCode).toBe(0);
const result = JSON.parse(fs.readFileSync(path.join(dir, "output/final/result.json"), "utf8"));
expect(result).toMatchObject({ ok: true, failures: [] });
expect(result.outputs).toHaveLength(6);
for (const o of result.outputs) {
  const meta = await sharp(path.join(dir, o.file)).metadata();
  expect([meta.width, meta.height]).toEqual([SIZES[o.size as SizeId].width * 2, SIZES[o.size as SizeId].height * 2]);
}
expect(stdout.split("\n").filter((l) => l.includes(".jpg"))).toHaveLength(6);
```

- [ ] **Step 3: Run** — FAIL until the sample job exists; then PASS.

- [ ] **Step 4: Add `ci.yml`** — on `push` and `pull_request`; one job on `ubuntu-latest` with Node 22: `npm ci` (with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`), `sudo apt-get install -y ffmpeg`, `npx playwright install --with-deps chromium`, `npm run check`, `npm test`. `permissions: contents: read`. No secrets are used.

- [ ] **Step 5: Write `README.md`** in Arabic: what the project is, what exists so far (phase 1), how to render the sample job (`npm install`, `npm run render -- job examples/sample-job`), how to add a template (pointing at `templates/README.md`), and how to change the brand (`brand/`). No infrastructure details.

- [ ] **Step 6: Acceptance run** — `npm run render -- job examples/sample-job` and `npm run render -- job examples/sample-job --preview`. Expected: exit 0, six final images at twice the base size and six previews at the base size. Open all six finals and confirm: Arabic letters are joined and read right to left, nothing is clipped, margins are even, the logo is present, the frame template shows the whole photo.

- [ ] **Step 7: Run** — `npm run check && npm test`. Expected: PASS.

- [ ] **Step 8: Commit and push** — `git commit -m "Add sample job, CI and README"`, then `git push -u origin claude/charming-sagan-ag8up5`. Confirm the CI run on the branch is green.
