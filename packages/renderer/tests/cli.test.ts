import { describe, expect, it } from "vitest";
import { cli } from "./helpers/cli.ts";
import { makeJob } from "./helpers/jobs.ts";
import { catalogFixtures, fixtures } from "./helpers/paths.ts";

const FX = { RELSPOT_TEMPLATE_ROOTS: fixtures };
const job = (templateId: string) =>
  makeJob({
    version: 1,
    media: [{ id: "m1", kind: "image", file: "m1.jpg" }],
    pieces: [
      {
        id: "p1",
        templateId,
        fields: { headline: "عنوان" },
        media: { main: [{ mediaId: "m1" }] },
        sizes: ["9:16"],
      },
    ],
  });

describe("relspot-render", () => {
  it("renders a job and lists what it wrote", async () => {
    const run = await cli(["job", await job("rt-basic")], FX);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toMatch(/p1-9x16\.jpg\s+2160x3840/);
  });

  it("makes a preview with --preview", async () => {
    const run = await cli(["job", await job("rt-basic"), "--preview"], FX);
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toMatch(/output\/preview\/p1-9x16\.jpg\s+1080x1920/);
  });

  it("exits with an error and names the failure when a piece cannot be rendered", async () => {
    const run = await cli(["job", await job("nope")], FX);
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toMatch(/p1.*unknown_template/);
  });

  it("reports a bad option instead of crashing", async () => {
    const dir = await job("rt-basic");
    for (const args of [
      ["job", dir, "--scale", "9"],
      ["job", dir, "--format", "gif"],
      ["job"],
      ["dance"],
      [],
    ]) {
      const run = await cli(args, FX);
      expect(run.exitCode, args.join(" ")).toBe(1);
      expect(run.stderr, args.join(" ")).toMatch(/relspot-render job/);
      expect(run.stderr).not.toMatch(/\n\s+at /);
    }
  });

  it("reports a folder with no job without a stack trace", async () => {
    const run = await cli(["job", "/nonexistent/job"], FX);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toMatch(/job\.json/);
    expect(run.stderr).not.toMatch(/\n\s+at /);
  });

  it("checks the templates and fails when one is broken", async () => {
    const broken = await cli(["check-templates"], { RELSPOT_TEMPLATE_ROOTS: catalogFixtures });
    expect(broken.exitCode).toBe(1);
    expect(broken.stdout).toMatch(/bad-id.*id_mismatch/);
    expect(broken.stdout).toMatch(/has-script.*file_not_allowed/);
    const sound = await cli(["check-templates"], FX);
    expect(sound.exitCode).toBe(0);
    expect(sound.stdout).toMatch(/rt-basic/);
  });
});
