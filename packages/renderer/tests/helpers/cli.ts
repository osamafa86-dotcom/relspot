import { execFile } from "node:child_process";
import path from "node:path";
import { repoBrand, repoRoot } from "./paths.ts";

/** Runs the relspot-render command the way a person would and returns what it printed. */
export function cli(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const tsx = path.join(repoRoot, "node_modules", ".bin", "tsx");
  const script = path.join(repoRoot, "packages", "renderer", "src", "cli.ts");
  return new Promise((resolve) => {
    execFile(
      tsx,
      [script, ...args],
      { cwd: repoRoot, env: { ...process.env, RELSPOT_BRAND_DIR: repoBrand, ...env }, timeout: 120_000 },
      (error, stdout, stderr) => {
        const exitCode = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ exitCode, stdout, stderr });
      },
    );
  });
}
