import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TemplateManifest } from "@relspot/core";
import sharp from "sharp";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  connectRenderer,
  createLocalRenderer,
  loadRendererConfig,
  type RendererService,
  startRendererServer,
  type TemplateInfo,
} from "../src/index.ts";
import { repoTemplates } from "./helpers/paths.ts";
import { tempDir } from "./helpers/temp.ts";

/** A renderer over the repository's templates and a data folder of its own. */
async function renderer(): Promise<{ service: RendererService; team: string }> {
  const dataDir = await tempDir("relspot-data-");
  const service = await createLocalRenderer(
    loadRendererConfig({
      ...(process.env.RELSPOT_CHROMIUM_PATH
        ? { RELSPOT_CHROMIUM_PATH: process.env.RELSPOT_CHROMIUM_PATH }
        : {}),
      RELSPOT_DATA_DIR: dataDir,
      RELSPOT_RENDER_CONCURRENCY: "1",
    }),
  );
  onTestFinished(() => service.close());
  return { service, team: path.join(dataDir, "templates") };
}

/** Saves a copy of a built-in template under another id, as the bot lays a team template out. */
async function save(
  team: string,
  id: string,
  from = "frame",
  html?: (text: string) => string,
): Promise<string> {
  const dir = path.join(team, id);
  await mkdir(team, { recursive: true });
  await cp(path.join(repoTemplates, from), dir, { recursive: true });
  await rm(path.join(dir, "preview.jpg"), { force: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "template.json"), "utf8")) as TemplateManifest;
  await writeFile(path.join(dir, "template.json"), JSON.stringify({ ...manifest, id, name: `فريق ${id}` }));
  if (html !== undefined) {
    const file = path.join(dir, "index.html");
    await writeFile(file, html(await readFile(file, "utf8")));
  }
  return dir;
}

const named = (templates: TemplateInfo[], id: string): TemplateInfo | undefined =>
  templates.find((template) => template.manifest.id === id);

describe("the team's templates", () => {
  it("are found by a reload, each with a preview drawn for it", async () => {
    const { service, team } = await renderer();
    expect(service.templates().every((template) => template.builtin)).toBe(true);
    const dir = await save(team, "team-1");

    expect(await service.reload()).toEqual([]);
    const saved = named(service.templates(), "team-1");
    expect(saved).toMatchObject({ builtin: false, dir, previewFile: path.join(dir, "preview.jpg") });
    const meta = await sharp(path.join(dir, "preview.jpg")).metadata();
    expect([meta.width, meta.format]).toEqual([540, "jpeg"]);
    // The built-in ones are as they were.
    expect(named(service.templates(), "frame")).toMatchObject({
      builtin: true,
      dir: path.join(repoTemplates, "frame"),
    });
  });

  it("are loaded when the renderer starts", async () => {
    const dataDir = await tempDir("relspot-data-");
    const dir = await save(path.join(dataDir, "templates"), "team-2");
    const service = await createLocalRenderer(
      loadRendererConfig({
        ...(process.env.RELSPOT_CHROMIUM_PATH
          ? { RELSPOT_CHROMIUM_PATH: process.env.RELSPOT_CHROMIUM_PATH }
          : {}),
        RELSPOT_DATA_DIR: dataDir,
        RELSPOT_RENDER_CONCURRENCY: "1",
      }),
    );
    onTestFinished(() => service.close());
    expect(named(service.templates(), "team-2")?.previewFile).toBe(path.join(dir, "preview.jpg"));
    expect(existsSync(path.join(dir, "preview.jpg"))).toBe(true);
  });

  it("are forgotten once their folder is gone", async () => {
    const { service, team } = await renderer();
    const dir = await save(team, "team-3");
    await service.reload();
    expect(named(service.templates(), "team-3")).toBeDefined();
    await rm(dir, { recursive: true });
    await service.reload();
    expect(named(service.templates(), "team-3")).toBeUndefined();
  });

  it("keep a preview they already have", async () => {
    const { service, team } = await renderer();
    const dir = await save(team, "team-4");
    await service.reload();
    await writeFile(path.join(dir, "preview.jpg"), "kept");
    await service.reload();
    expect(await readFile(path.join(dir, "preview.jpg"), "utf8")).toBe("kept");
  });

  it("are offered without a preview when theirs cannot be drawn", async () => {
    const { service, team } = await renderer();
    const dir = await save(team, "team-5", "frame", (text) =>
      text.replace("</head>", '<link rel="stylesheet" href="missing.css" /></head>'),
    );
    const problems = await service.reload();
    expect(problems).toMatchObject([{ dir, code: "preview_failed" }]);
    expect(service.problems).toEqual(problems);
    const saved = named(service.templates(), "team-5");
    expect(saved).toBeDefined();
    expect(saved?.previewFile).toBeUndefined();
  });

  it("report a folder that cannot be loaded and leave the others", async () => {
    const { service, team } = await renderer();
    await save(team, "team-6");
    const broken = path.join(team, "team-7");
    await mkdir(broken, { recursive: true });
    await writeFile(path.join(broken, "template.json"), "{");
    const problems = await service.reload();
    expect(problems).toMatchObject([{ dir: broken, code: "manifest_invalid" }]);
    expect(named(service.templates(), "team-6")).toBeDefined();
  });
});

describe("a reload over HTTP", () => {
  it("changes what the client lists", async () => {
    const frame = {
      manifest: { id: "frame" } as TemplateManifest,
      builtin: true,
      dir: "/app/templates/frame",
    };
    const team = {
      manifest: { id: "team-1" } as TemplateManifest,
      builtin: false,
      dir: "/data/templates/team-1",
    };
    let templates: TemplateInfo[] = [frame];
    const problems = [{ dir: "/data/templates/x", code: "manifest_invalid" as const, message: "no name" }];
    const service: RendererService = {
      problems: [],
      concurrency: 1,
      imageScale: 2,
      brandDir: "/app/brand",
      templates: () => templates,
      reload: async () => {
        templates = [frame, team];
        service.problems = problems;
        return problems;
      },
      inspect: async () => [],
      scout: async () => [],
      sheets: async () => [],
      kit: async () => [],
      render: async () => ({ ok: true, quality: "preview", outputs: [], failures: [] }),
      close: async () => {},
    };
    const server = await startRendererServer({
      service,
      dataDir: await tempDir("relspot-data-"),
      version: "1",
      host: "127.0.0.1",
      port: 0,
    });
    onTestFinished(() => server.close());
    const client = await connectRenderer({ url: server.url, version: "1" });
    expect(client.templates()).toEqual([frame]);

    expect(await client.reload()).toEqual(problems);
    expect(client.templates()).toEqual([frame, team]);
    expect(client.problems).toEqual(problems);
  });
});
