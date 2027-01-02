import { existsSync, statSync } from "node:fs";
import { cp } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadCatalog } from "../src/templates.ts";
import { cli } from "./helpers/cli.ts";
import { repoShared, repoTemplates } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

describe("the repository's templates", () => {
  it("are all sound", async () => {
    const { templates, problems } = await loadCatalog([{ dir: repoTemplates, builtin: true }]);
    expect(problems).toEqual([]);
    expect([...templates.keys()]).toContain("news");
  });

  it("each carry a preview picture", async () => {
    const { templates } = await loadCatalog([{ dir: repoTemplates, builtin: true }]);
    for (const template of templates.values()) {
      const meta = await sharp(path.join(template.dir, "preview.jpg")).metadata();
      expect([template.manifest.id, meta.width, meta.format]).toEqual([template.manifest.id, 540, "jpeg"]);
    }
  });

  it("share a sample photo for previews", async () => {
    const file = path.join(repoShared, "sample.jpg");
    const meta = await sharp(file).metadata();
    // Enough for a full 9:16 picture at twice the base size (2160x3840).
    expect([meta.width, meta.height, meta.format]).toEqual([3000, 4000, "jpeg"]);
    expect(statSync(file).size).toBeLessThan(600 * 1024);
  });

  it("has no line along the sample photo's edges", async () => {
    // A picture shown whole shows its own edges: a bright rim there reads as a border.
    const { data, info } = await sharp(path.join(repoShared, "sample.jpg"))
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const grey = (x: number, y: number) => data[y * info.width + x] ?? 0;
    const last = { x: info.width - 1, y: info.height - 1 };
    // Places in the lower, dark part of the picture where no ridge line meets the edge.
    for (const along of [250, 1500, 2750]) {
      expect(Math.abs(grey(along, last.y) - grey(along, last.y - 20)), `bottom at x ${along}`).toBeLessThan(
        16,
      );
    }
    for (const along of [3125, 3500, 3875]) {
      expect(Math.abs(grey(0, along) - grey(20, along)), `left at y ${along}`).toBeLessThan(16);
      expect(Math.abs(grey(last.x, along) - grey(last.x - 20, along)), `right at y ${along}`).toBeLessThan(
        16,
      );
    }
  });
});

describe("relspot-render previews", () => {
  it("writes a preview into every built-in template folder", async () => {
    // A copy, so the test does not rewrite files of the repository.
    const copy = path.join(await tempDir(), "templates");
    await cp(repoTemplates, copy, {
      recursive: true,
      filter: (source) => path.basename(source) !== "preview.jpg",
    });
    expect(existsSync(path.join(copy, "news", "preview.jpg"))).toBe(false);

    const run = await cli(["previews"], {
      RELSPOT_TEMPLATE_ROOTS: copy,
      RELSPOT_SHARED_DIR: path.join(copy, "_shared"),
    });
    expect(run.stderr).toBe("");
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toMatch(/news.*preview\.jpg/);
    const meta = await sharp(path.join(copy, "news", "preview.jpg")).metadata();
    expect([meta.width, meta.height, meta.format]).toEqual([540, 960, "jpeg"]);
  });
});
