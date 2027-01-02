import { existsSync, readdirSync, readFileSync } from "node:fs";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { type JobSpec, type MediaItem, OWN_TEMPLATE_ID, type Piece } from "@relspot/core";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { renderJob } from "../src/job-runner.ts";
import type { RenderDeps } from "../src/render-image.ts";
import { loadCatalog } from "../src/templates.ts";
import { makeDeps } from "./helpers/deps.ts";
import { makeJob } from "./helpers/jobs.ts";
import { fixtures } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

let deps: RenderDeps;
beforeAll(async () => {
  deps = await makeDeps({ concurrency: 3 });
});

const img = (id: string): MediaItem => ({ id, kind: "image", file: `${id}.jpg` });
const piece = (patch: Partial<Piece> = {}): Piece => ({
  id: "p1",
  templateId: OWN_TEMPLATE_ID,
  fields: { headline: "الأولى" },
  media: { main: [{ mediaId: "m1" }] },
  sizes: ["1:1"],
  ...patch,
});
const job = (pieces: Piece[], media: MediaItem[] = [img("m1")]): JobSpec => ({ version: 1, media, pieces });

/** Gives the job a template of its own: a fixture under the reserved id, with a cyan sheet over everything. */
async function giveOwnTemplate(dir: string, from = "rt-basic"): Promise<void> {
  const own = path.join(dir, OWN_TEMPLATE_ID);
  await cp(path.join(fixtures, from), own, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(own, "template.json"), "utf8"));
  await writeFile(path.join(own, "template.json"), JSON.stringify({ ...manifest, id: OWN_TEMPLATE_ID }));
  const html = await readFile(path.join(own, "index.html"), "utf8");
  await writeFile(
    path.join(own, "index.html"),
    html.replace(
      "</body>",
      '<div style="position:absolute;inset:0;background:rgb(0,255,255);z-index:9"></div></body>',
    ),
  );
}

const pixel = async (file: string): Promise<number[]> => {
  const { data } = await sharp(file)
    .extract({ left: 500, top: 500, width: 1, height: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return [...data.subarray(0, 3)];
};

describe("a job's own template", () => {
  it("is what the job is drawn with", async () => {
    const dir = await makeJob(job([piece()]));
    await giveOwnTemplate(dir);
    const result = await renderJob(deps, dir, { quality: "preview" });
    expect(result).toMatchObject({ ok: true, failures: [] });
    // The test picture is red at this point; the own template's sheet is cyan.
    const [red, green, blue] = await pixel(path.join(dir, "output/preview/p1-1x1.jpg"));
    expect(red).toBeLessThan(30);
    expect(green).toBeGreaterThan(230);
    expect(blue).toBeGreaterThan(230);
  });

  it("means nothing to a job that has none", async () => {
    const dir = await makeJob(job([piece()]));
    const result = await renderJob(deps, dir, { quality: "preview" });
    expect(result.failures).toMatchObject([{ pieceId: "p1", code: "unknown_template" }]);
  });

  it("leaves the templates of the catalogue to the job's other pieces", async () => {
    const dir = await makeJob(
      job(
        [piece(), piece({ id: "p2", templateId: "rt-basic", media: { main: [{ mediaId: "m2" }] } })],
        [img("m1"), img("m2")],
      ),
    );
    await giveOwnTemplate(dir);
    const result = await renderJob(deps, dir, { quality: "preview" });
    expect(result.ok).toBe(true);
    // The catalogue's template has no sheet: the test picture shows, red at this point.
    const [red, green] = await pixel(path.join(dir, "output/preview/p2-1x1.jpg"));
    expect(red).toBeGreaterThan(200);
    expect(green).toBeLessThan(80);
  });

  it("fails only the pieces that use it when it cannot be loaded", async () => {
    const dir = await makeJob(
      job(
        [piece(), piece({ id: "p2", templateId: "rt-basic", media: { main: [{ mediaId: "m2" }] } })],
        [img("m1"), img("m2")],
      ),
    );
    await mkdir(path.join(dir, OWN_TEMPLATE_ID));
    await writeFile(path.join(dir, OWN_TEMPLATE_ID, "template.json"), "{");
    const result = await renderJob(deps, dir, { quality: "preview" });
    expect(result.failures).toMatchObject([{ pieceId: "p1", code: "invalid_template" }]);
    expect(result.failures[0]?.message).toContain("template.json could not be read");
    expect(result.outputs.map((output) => output.pieceId)).toEqual(["p2"]);
  });

  it("is refused when it holds a file a template may not hold", async () => {
    const dir = await makeJob(job([piece()]));
    await giveOwnTemplate(dir);
    await writeFile(path.join(dir, OWN_TEMPLATE_ID, "tool.sh"), "echo");
    const result = await renderJob(deps, dir, { quality: "preview" });
    expect(result.failures).toMatchObject([{ pieceId: "p1", code: "invalid_template" }]);
  });
});

describe("a template that is not built in", () => {
  // Each of these would paint the page magenta if it ran. The picture stays the fixture's.
  const PAINT =
    "document.documentElement.style.background='rgb(255,0,255)';document.body.style.display='none'";
  const smuggled: [string, (own: string) => Promise<string>][] = [
    ["a script inside the page", async () => `<script>${PAINT}</script>`],
    [
      "a style sheet loaded as a script",
      async (own) => {
        await writeFile(path.join(own, "a.css"), PAINT);
        return '<script src="/template/a.css"></script>';
      },
    ],
    ["a script in a data: address", async () => `<script src="data:text/javascript,${PAINT}"></script>`],
    ["a handler", async () => `<svg onload="${PAINT}"></svg>`],
  ];

  it.each(smuggled)("runs no code of its own: %s", async (_, tag) => {
    const dir = await makeJob(job([piece()]));
    const own = path.join(dir, OWN_TEMPLATE_ID);
    await cp(path.join(fixtures, "rt-basic"), own, { recursive: true });
    const manifest = JSON.parse(await readFile(path.join(own, "template.json"), "utf8"));
    await writeFile(path.join(own, "template.json"), JSON.stringify({ ...manifest, id: OWN_TEMPLATE_ID }));
    const html = await readFile(path.join(own, "index.html"), "utf8");
    await writeFile(path.join(own, "index.html"), html.replace("</body>", `${await tag(own)}</body>`));

    await renderJob(deps, dir, { quality: "preview" });
    const drawn = path.join(dir, "output/preview/p1-1x1.jpg");
    // A page whose code was refused may fail to draw; what matters is that nothing was painted.
    if (existsSync(drawn)) {
      const [red = 0, green = 0, blue = 0] = await pixel(drawn);
      expect([red > 200, green < 60, blue > 200], `${red},${green},${blue}`).not.toEqual([true, true, true]);
    }
    const control = await makeJob(job([piece()]));
    await giveOwnTemplate(control);
    expect(await renderJob(deps, control, { quality: "preview" })).toMatchObject({ ok: true });
  });

  it("may hold no script file", async () => {
    const dir = await makeJob(job([piece()]));
    await giveOwnTemplate(dir);
    await writeFile(path.join(dir, OWN_TEMPLATE_ID, "extra.js"), "x()");
    const result = await renderJob(deps, dir, { quality: "preview" });
    expect(result.failures).toMatchObject([{ pieceId: "p1" }]);
    expect(result.failures[0]?.message).toMatch(/extra\.js/);
  });
});

describe("the reserved name", () => {
  it("is not a template of a root", async () => {
    const root = await tempDir("relspot-root-");
    const dir = path.join(root, OWN_TEMPLATE_ID);
    await cp(path.join(fixtures, "rt-basic"), dir, { recursive: true });
    const manifest = JSON.parse(await readFile(path.join(dir, "template.json"), "utf8"));
    await writeFile(path.join(dir, "template.json"), JSON.stringify({ ...manifest, id: OWN_TEMPLATE_ID }));
    const { templates, problems } = await loadCatalog([{ dir: root, builtin: false }]);
    expect(templates.size).toBe(0);
    expect(problems).toMatchObject([{ dir, code: "reserved_id" }]);
  });
});

describe("a check", () => {
  it("draws a clip's stills only, in a folder of its own, and leaves the preview alone", async () => {
    const clip: MediaItem = { id: "v1", kind: "video", file: "v1.mp4" };
    const moving = piece({
      templateId: "moving",
      fields: { headline: "عنوان" },
      media: { main: [{ mediaId: "v1" }] },
      sizes: ["9:16", "1:1"],
    });
    const dir = await makeJob(job([moving], [clip]));
    await renderJob(deps, dir, { quality: "preview" });
    const before = readFileSync(path.join(dir, "output/preview/result.json"), "utf8");
    expect(readdirSync(path.join(dir, "output/preview")).some((name) => name.endsWith(".mp4"))).toBe(true);

    const steps: number[] = [];
    const result = await renderJob(deps, dir, {
      quality: "check",
      onProgress: (progress) => steps.push(progress.total),
    });
    expect(result).toMatchObject({ ok: true, quality: "check" });
    expect(result.outputs.map((output) => output.file)).toEqual([
      "output/check/p1-9x16.jpg",
      "output/check/p1-1x1.jpg",
    ]);
    expect(readdirSync(path.join(dir, "output/check")).sort()).toEqual([
      "p1-1x1.jpg",
      "p1-9x16.jpg",
      "result.json",
    ]);
    // One step for each still, and none for a moving clip.
    expect(new Set(steps)).toEqual(new Set([2]));
    expect(readFileSync(path.join(dir, "output/preview/result.json"), "utf8")).toBe(before);
    expect(existsSync(path.join(dir, "output/preview/p1-9x16.mp4"))).toBe(true);
  });

  it("draws pictures at the preview's size", async () => {
    const dir = await makeJob(job([piece({ templateId: "rt-basic" })]));
    const result = await renderJob(deps, dir, { quality: "check" });
    expect(result.outputs).toMatchObject([{ file: "output/check/p1-1x1.jpg", width: 1080, height: 1080 }]);
  });
});
