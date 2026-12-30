import { existsSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  type JobSpec,
  type MediaItem,
  parseJobSpec,
  parseManifest,
  SIZES,
  type TemplateManifest,
  validatePiece,
} from "@relspot/core";
import {
  JobCancelledError,
  type JobFailure,
  type JobOutput,
  type JobResult,
  type Quality,
} from "@relspot/renderer";
import type { Inspection, RendererPort, RenderOptions, TemplateInfo } from "../../src/renderer-port.ts";
import { repoRoot, tiny } from "./paths.ts";

export type RendererCall =
  | { method: "inspect"; jobDir: string; media: string[] }
  | { method: "render"; jobDir: string; quality: Quality };

/** The repository's templates as the renderer would list them. */
function repositoryTemplates(): TemplateInfo[] {
  const root = path.join(repoRoot, "templates");
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(root, entry.name, "template.json")))
    .map((entry) => {
      const dir = path.join(root, entry.name);
      const manifest = parseManifest(JSON.parse(readFileSync(path.join(dir, "template.json"), "utf8")));
      const preview = path.join(dir, "preview.jpg");
      return { manifest, builtin: true, ...(existsSync(preview) ? { previewFile: preview } : {}) };
    });
}

const PICTURE_STARTS = [
  [0xff, 0xd8, 0xff], // JPEG
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0x52, 0x49, 0x46, 0x46], // WebP
  [0x47, 0x49, 0x46, 0x38], // GIF
];

async function looksLikePicture(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4), 0, 4, 0);
    return PICTURE_STARTS.some(
      (start) => bytesRead >= start.length && start.every((b, i) => buffer[i] === b),
    );
  } finally {
    await handle.close();
  }
}

/**
 * Stands in for the renderer: no browser, no decoding. It reads job.json like the real one,
 * checks each piece against its template, and writes a tiny picture where each output goes.
 */
export class FakeRenderer implements RendererPort {
  readonly imageScale = 2;
  readonly calls: RendererCall[] = [];
  /** Every render asked for, with the job description it was given. */
  readonly renders: { jobDir: string; quality: Quality; spec: JobSpec }[] = [];
  closed = false;

  #templates = repositoryTemplates();
  #manifests = new Map<string, TemplateManifest>(this.#templates.map((t) => [t.manifest.id, t.manifest]));
  #sizes = new Map<string, { width: number; height: number }>();
  #failures: JobFailure[] | null = null;
  #error: Error | null = null;
  #lowRes = false;
  #gate: Promise<void> | null = null;
  #waiting = 0;
  #heldWaiters: (() => void)[] = [];

  templates(): TemplateInfo[] {
    return this.#templates;
  }

  /** The size inspection reports for this media id. Others are 1280x853, the fixture photo's size. */
  sizeOf(mediaId: string, width: number, height: number): void {
    this.#sizes.set(mediaId, { width, height });
  }

  /** The next render answers with these failures, and with outputs for the rest. */
  failNext(failures: JobFailure[]): void {
    this.#failures = failures;
  }

  /** The next render rejects with this error. */
  throwNext(error: Error): void {
    this.#error = error;
  }

  /** From now on every picture is reported as too small for its place. */
  markLowRes(on = true): void {
    this.#lowRes = on;
  }

  /** Renders wait until the returned gate is released. */
  hold(): { release(): void } {
    let open: () => void = () => {};
    this.#gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    return {
      release: () => {
        this.#gate = null;
        open();
      },
    };
  }

  /** Resolves once a render is waiting at the gate. */
  held(): Promise<void> {
    if (this.#waiting > 0) return Promise.resolve();
    return new Promise((resolve) => this.#heldWaiters.push(resolve));
  }

  async inspect(jobDir: string, media: MediaItem[]): Promise<Inspection[]> {
    this.calls.push({ method: "inspect", jobDir, media: media.map((m) => m.id) });
    const seen: Inspection[] = [];
    for (const item of media) {
      const file = path.join(jobDir, "input", item.file);
      if (!existsSync(file)) {
        seen.push({
          id: item.id,
          ok: false,
          code: "missing",
          message: `media "${item.id}": "${item.file}" does not exist`,
        });
        continue;
      }
      if (!(await looksLikePicture(file))) {
        seen.push({
          id: item.id,
          ok: false,
          code: "corrupt",
          message: `media "${item.id}": "${item.file}" could not be read`,
        });
        continue;
      }
      const snapshot = `work/snap-${item.id}.jpg`;
      await mkdir(path.join(jobDir, "work"), { recursive: true });
      await copyFile(tiny, path.join(jobDir, snapshot));
      const { width, height } = this.#sizes.get(item.id) ?? { width: 1280, height: 853 };
      seen.push({ id: item.id, ok: true, width, height, snapshot });
    }
    return seen;
  }

  async render(jobDir: string, quality: Quality, opts: RenderOptions = {}): Promise<JobResult> {
    if (opts.signal?.aborted) throw new JobCancelledError();
    const spec = parseJobSpec(JSON.parse(await readFile(path.join(jobDir, "job.json"), "utf8")));
    this.calls.push({ method: "render", jobDir, quality });
    this.renders.push({ jobDir, quality, spec });

    if (this.#gate) await this.#waitAtGate(opts.signal);
    if (opts.signal?.aborted) throw new JobCancelledError();
    if (this.#error) {
      const error = this.#error;
      this.#error = null;
      throw error;
    }

    const failures: JobFailure[] = this.#failures ?? [];
    this.#failures = null;
    const failed = (pieceId: string, size: string): boolean =>
      failures.some((f) => f.pieceId === pieceId && (f.size === undefined || f.size === size));

    const outputRel = `output/${quality}`;
    await rm(path.join(jobDir, outputRel), { recursive: true, force: true });
    await mkdir(path.join(jobDir, outputRel), { recursive: true });
    const scale = quality === "final" ? this.imageScale : 1;
    const outputs: JobOutput[] = [];
    const total = spec.pieces.reduce((n, piece) => n + piece.sizes.length, 0);
    let done = 0;
    for (const piece of spec.pieces) {
      const manifest = this.#manifests.get(piece.templateId);
      const issues = manifest ? validatePiece(piece, manifest, spec.media) : [];
      if (!manifest || issues.length > 0) {
        failures.push(
          manifest
            ? {
                pieceId: piece.id,
                code: "invalid_piece",
                message: issues.map((i) => i.message).join("; "),
                details: issues,
              }
            : {
                pieceId: piece.id,
                code: "unknown_template",
                message: `there is no template "${piece.templateId}"`,
              },
        );
        for (const _ of piece.sizes) opts.onProgress?.({ done: ++done, total });
        continue;
      }
      for (const size of piece.sizes) {
        if (!failed(piece.id, size)) {
          const file = `${outputRel}/${piece.id}-${SIZES[size].slug}.jpg`;
          await copyFile(tiny, path.join(jobDir, file));
          outputs.push({
            pieceId: piece.id,
            size,
            file,
            width: SIZES[size].width * scale,
            height: SIZES[size].height * scale,
            lowResolution: this.#lowRes,
          });
        }
        opts.onProgress?.({ done: ++done, total });
      }
    }
    const result: JobResult = { ok: failures.length === 0, quality, outputs, failures };
    await writeFile(path.join(jobDir, outputRel, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
    return result;
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  async #waitAtGate(signal: AbortSignal | undefined): Promise<void> {
    const gate = this.#gate;
    if (!gate) return;
    this.#waiting++;
    for (const wake of this.#heldWaiters.splice(0)) wake();
    try {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => reject(new JobCancelledError());
        signal?.addEventListener("abort", onAbort, { once: true });
        void gate.then(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    } finally {
      this.#waiting--;
    }
  }
}
