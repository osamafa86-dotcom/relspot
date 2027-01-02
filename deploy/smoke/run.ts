import { spawn } from "node:child_process";

export interface Ran {
  code: number;
  out: string;
  seconds: number;
}

/** Runs a command without blocking this process: the stand-ins answer from it meanwhile. */
export function run(
  command: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; echo?: boolean; input?: string | Buffer } = {},
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(command, args, { env: opts.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    const take = (chunk: Buffer): void => {
      out += chunk.toString("utf8");
      if (opts.echo) process.stdout.write(chunk.toString("utf8").replace(/^(?=.)/gm, "    │ "));
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, out, seconds: (Date.now() - started) / 1000 }));
    // A command that ends without reading its input breaks the pipe under this write. That is
    // no failure of the command: how it ended says whether it worked.
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
  });
}
