import path from "node:path";
import { type RendererServer, type RendererService, startRendererServer } from "@relspot/renderer";
import { onTestFinished } from "vitest";
import { builtinManifests } from "./catalog.ts";
import { repoRoot } from "./paths.ts";
import { tempDir } from "./temp.ts";

/**
 * A renderer service that draws nothing: enough for a bot to start against, and for a
 * check to ask what it runs. It is closed when the test finishes.
 */
export async function rendererService(
  version: string,
  concurrency: number,
  opts: { templates?: boolean } = {},
): Promise<RendererServer> {
  const templates = opts.templates
    ? builtinManifests().map((manifest) => ({
        manifest,
        builtin: true,
        dir: path.join(repoRoot, "templates", manifest.id),
      }))
    : [];
  const service: RendererService = {
    problems: [],
    concurrency,
    imageScale: 2,
    brandDir: path.join(repoRoot, "brand"),
    templates: () => templates,
    reload: async () => [],
    inspect: async () => [],
    scout: async () => [],
    sheets: async () => [],
    kit: async () => [],
    render: async () => {
      throw new Error("this service draws nothing");
    },
    close: async () => {},
  };
  const server = await startRendererServer({
    service,
    dataDir: await tempDir(),
    version,
    host: "127.0.0.1",
    port: 0,
  });
  onTestFinished(() => server.close());
  return server;
}
