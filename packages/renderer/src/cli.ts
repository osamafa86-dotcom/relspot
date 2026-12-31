#!/usr/bin/env -S npx tsx
import { parseArgs } from "node:util";
import { BrandError, loadBrand } from "./brand.ts";
import { ConfigError, loadRendererConfig } from "./config.ts";
import { createRenderDeps, JobError, renderJob } from "./job-runner.ts";
import { writePreviews } from "./previews.ts";
import { loadCatalog } from "./templates.ts";

const USAGE = `Usage:
  relspot-render job <jobDir> [--preview] [--scale 1-4] [--format jpeg|png]
      Render the job in <jobDir> (job.json and input/) into <jobDir>/output/.
  relspot-render check-templates
      Check every template and the brand; exit 1 if anything is wrong.
  relspot-render previews
      Draw preview.jpg into the folder of every built-in template.
`;

class UsageError extends Error {}

function parse<T extends Parameters<typeof parseArgs>[0]>(config: T) {
  try {
    return parseArgs(config);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

async function jobCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse({
    args,
    allowPositionals: true,
    options: { preview: { type: "boolean" }, scale: { type: "string" }, format: { type: "string" } },
  });
  const [jobDir, ...extra] = positionals;
  if (!jobDir || extra.length > 0) throw new UsageError("job takes exactly one folder");

  let scale: number | undefined;
  if (values.scale !== undefined) {
    scale = Number(values.scale);
    if (!Number.isInteger(scale) || scale < 1 || scale > 4) {
      throw new UsageError(`--scale must be a whole number from 1 to 4, got "${values.scale}"`);
    }
  }
  const format = values.format;
  if (format !== undefined && format !== "jpeg" && format !== "png") {
    throw new UsageError(`--format must be jpeg or png, got "${format}"`);
  }

  const deps = await createRenderDeps(loadRendererConfig(process.env));
  try {
    const result = await renderJob(deps, jobDir, {
      quality: values.preview ? "preview" : "final",
      ...(scale !== undefined ? { scale } : {}),
      ...(format !== undefined ? { format } : {}),
    });
    for (const output of result.outputs) {
      const notes = [
        ...(output.durationSec === undefined ? [] : [`${output.durationSec.toFixed(1)} s`]),
        ...(output.lowResolution
          ? [`(${output.kind === "video" ? "the clip" : "a picture"} is too small for its place)`]
          : []),
        ...(output.limited ? ["(held under the size limit)"] : []),
      ];
      console.log([`${output.file}  ${output.width}x${output.height}`, ...notes].join("  "));
    }
    for (const failure of result.failures) {
      const where = failure.size ? `${failure.pieceId} ${failure.size}` : failure.pieceId;
      console.error(`FAILED ${where}: ${failure.code} — ${failure.message}`);
    }
    return result.ok ? 0 : 1;
  } finally {
    await deps.pool.close();
  }
}

async function checkTemplatesCommand(args: string[]): Promise<number> {
  parse({ args, options: {} });
  const config = loadRendererConfig(process.env);
  const { templates, problems } = await loadCatalog(config.templateRoots, config.templateLimits);
  for (const [id, template] of templates) console.log(`ok       ${id}  ${template.dir}`);
  for (const problem of problems)
    console.log(`PROBLEM  ${problem.dir}: ${problem.code} — ${problem.message}`);
  let brandOk = true;
  try {
    const brand = await loadBrand(config.brandDir);
    console.log(`ok       brand "${brand.name}"  ${config.brandDir}`);
  } catch (error) {
    if (!(error instanceof BrandError)) throw error;
    brandOk = false;
    console.log(`PROBLEM  ${error.message}`);
  }
  return problems.length === 0 && brandOk ? 0 : 1;
}

async function previewsCommand(args: string[]): Promise<number> {
  parse({ args, options: {} });
  const deps = await createRenderDeps(loadRendererConfig(process.env));
  try {
    for (const problem of deps.problems) {
      console.error(`PROBLEM  ${problem.dir}: ${problem.code} — ${problem.message}`);
    }
    for (const preview of await writePreviews(deps)) console.log(`${preview.templateId}  ${preview.file}`);
    return deps.problems.length === 0 ? 0 : 1;
  } finally {
    await deps.pool.close();
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === "job") return await jobCommand(rest);
    if (command === "check-templates") return await checkTemplatesCommand(rest);
    if (command === "previews") return await previewsCommand(rest);
    throw new UsageError(command ? `unknown command "${command}"` : "no command given");
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n\n${USAGE}`);
      return 1;
    }
    if (error instanceof JobError || error instanceof ConfigError || error instanceof BrandError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}

process.exitCode = await main(process.argv.slice(2));
