import { cp, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadCatalog, loadTemplate, TemplateError } from "../src/templates.ts";
import { catalogFixtures } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

async function copyOfOkBasic(): Promise<{ root: string; dir: string }> {
  const root = await tempDir();
  const dir = path.join(root, "ok-basic");
  await cp(path.join(catalogFixtures, "ok-basic"), dir, { recursive: true });
  return { root, dir };
}
const problemOf = (dir: string) =>
  loadTemplate(dir, true).then(
    () => "none",
    (e: unknown) => (e instanceof TemplateError ? e.problem.code : "other"),
  );

describe("loadCatalog", () => {
  it("loads the valid templates and reports each broken one without failing", async () => {
    const { templates, problems } = await loadCatalog([{ dir: catalogFixtures, builtin: true }]);
    expect([...templates.keys()]).toEqual(["ok-basic"]);
    expect(templates.get("ok-basic")).toMatchObject({
      builtin: true,
      dir: path.join(catalogFixtures, "ok-basic"),
    });
    const code = (name: string) => problems.find((p) => p.dir.endsWith(name))?.code;
    expect(code("bad-manifest")).toBe("manifest_invalid");
    expect(code("bad-id")).toBe("id_mismatch");
    expect(code("no-index")).toBe("missing_index");
    expect(code("has-script")).toBe("file_not_allowed");
    expect(problems).toHaveLength(4);
  });

  it("skips folders whose name starts with an underscore", async () => {
    const { templates, problems } = await loadCatalog([{ dir: catalogFixtures, builtin: true }]);
    expect(templates.has("_ignored")).toBe(false);
    expect(problems.some((p) => p.dir.endsWith("_ignored"))).toBe(false);
  });

  it("keeps the first template when two roots hold the same id", async () => {
    const { root, dir } = await copyOfOkBasic();
    const { templates, problems } = await loadCatalog([
      { dir: catalogFixtures, builtin: true },
      { dir: root, builtin: false },
    ]);
    expect(templates.get("ok-basic")?.dir).toBe(path.join(catalogFixtures, "ok-basic"));
    expect(problems).toContainEqual(expect.objectContaining({ dir, code: "duplicate_id" }));
  });

  it("treats a root that does not exist as empty", async () => {
    const { templates, problems } = await loadCatalog([
      { dir: path.join(catalogFixtures, "nope"), builtin: false },
    ]);
    expect(templates.size).toBe(0);
    expect(problems).toEqual([]);
  });
});

describe("loadTemplate", () => {
  it("refuses a template that links outside its folder", async () => {
    const { root, dir } = await copyOfOkBasic();
    await writeFile(path.join(root, "secret.txt"), "secret");
    await symlink(path.join(root, "secret.txt"), path.join(dir, "linked.css"));
    expect(await problemOf(dir)).toBe("file_not_allowed");
  });

  it("refuses a template larger than 5 MB", async () => {
    const { dir } = await copyOfOkBasic();
    await writeFile(path.join(dir, "big.png"), Buffer.alloc(6 * 1024 * 1024));
    expect(await problemOf(dir)).toBe("too_large");
  });

  it("refuses a template with more than 40 files", async () => {
    const { dir } = await copyOfOkBasic();
    for (let i = 0; i < 40; i++) await writeFile(path.join(dir, `a${i}.css`), "");
    expect(await problemOf(dir)).toBe("too_large");
  });

  it("takes the limits on a template's folder from the caller, and names the setting", async () => {
    const { dir } = await copyOfOkBasic();
    for (let i = 0; i < 40; i++) await writeFile(path.join(dir, `a${i}.css`), "");
    await writeFile(path.join(dir, "big.png"), Buffer.alloc(6 * 1024 * 1024));
    const MB = 1024 * 1024;
    expect((await loadTemplate(dir, true, { maxFiles: 100, maxBytes: 10 * MB })).manifest.id).toBe(
      "ok-basic",
    );

    const heavy = await loadTemplate(dir, true, { maxFiles: 100, maxBytes: MB }).catch((e: unknown) => e);
    expect((heavy as TemplateError).problem.code).toBe("too_large");
    expect((heavy as TemplateError).message).toContain("RELSPOT_TEMPLATE_MAX_MB");
    const many = await loadTemplate(dir, true, { maxFiles: 3, maxBytes: 10 * MB }).catch((e: unknown) => e);
    expect((many as TemplateError).problem.code).toBe("too_large");
    expect((many as TemplateError).message).toContain("RELSPOT_TEMPLATE_MAX_FILES");
  });

  it("applies the same limits to every template of a catalog", async () => {
    const { root, dir } = await copyOfOkBasic();
    const tight = await loadCatalog([{ dir: root, builtin: false }], { maxFiles: 1, maxBytes: 1024 });
    expect(tight.templates.size).toBe(0);
    expect(tight.problems).toEqual([expect.objectContaining({ dir, code: "too_large" })]);
  });

  it("accepts assets in subfolders", async () => {
    const { dir } = await copyOfOkBasic();
    await cp(path.join(dir, "index.html"), path.join(dir, "assets", "part.html"));
    expect(await problemOf(dir)).toBe("none");
  });
});
