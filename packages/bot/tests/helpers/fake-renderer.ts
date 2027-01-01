import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  cutSec,
  type JobSpec,
  type MediaItem,
  OWN_TEMPLATE_ID,
  parseJobSpec,
  parseManifest,
  SIZES,
  type SizeId,
  type TemplateManifest,
  validatePiece,
} from "@relspot/core";
import {
  JobCancelledError,
  type JobFailure,
  type JobOutput,
  type JobResult,
  type Quality,
  type Scouting,
  type ScoutOptions,
  type Sheet,
  type SheetCell,
  type Shot,
} from "@relspot/renderer";
import type {
  Inspection,
  KitFile,
  KitReading,
  RendererPort,
  RenderOptions,
  TemplateInfo,
  TemplateProblem,
} from "../../src/renderer-port.ts";
import { repositoryTemplates } from "./catalog.ts";
import { repoRoot, tiny, clip as tinyClip } from "./paths.ts";

export type RendererCall =
  | { method: "inspect"; jobDir: string; media: string[] }
  | { method: "scout"; jobDir: string; media: string[] }
  | { method: "render"; jobDir: string; quality: Quality };

type ScoutedClip = Extract<Scouting, { ok: true; kind: "video" }>;
type ScoutedSound = Extract<Scouting, { ok: true; kind: "audio" }>;

/** A shot nothing is wrong with. */
export const shotOf = (mediaId: string, index: number, inSec: number, outSec: number): Shot => ({
  inSec,
  outSec,
  sharpness: 0.6,
  light: 0.45,
  motion: 2,
  shake: 0.1,
  tone: { luma: 0.45, red: 0.46, green: 0.45, blue: 0.44 },
  // Far from every other shot's: no two are taken for the same.
  print: createHash("sha256").update(`${mediaId}-${index}`).digest("hex").slice(0, 16),
  frames: [
    { atSec: (inSec + outSec) / 2, file: `work/scout/${mediaId}-${index}-1.jpg`, width: 640, height: 360 },
  ],
});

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

/** An MPEG-4 or QuickTime file names its type in its first box; a WebM or Matroska file opens with EBML. */
async function looksLikeClip(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(8), 0, 8, 0);
    if (bytesRead < 8) return false;
    return (
      buffer.subarray(4, 8).toString("latin1") === "ftyp" ||
      [0x1a, 0x45, 0xdf, 0xa3].every((b, i) => buffer[i] === b)
    );
  } finally {
    await handle.close();
  }
}

/**
 * Stands in for the renderer: no browser, no decoding. It reads job.json like the real one,
 * checks each piece against its template, and writes a tiny picture where each output goes;
 * for a piece with a clip, what the real one writes: as a final a tiny clip for each size, as
 * a preview a still for each size and one moving clip of the first size, and as a check the
 * stills alone. Like the real one it knows the job's own template by the folder `custom`
 * of the job, read anew for each render.
 */
export class FakeRenderer implements RendererPort {
  readonly imageScale = 2;
  readonly brandDir = path.join(repoRoot, "brand");
  readonly calls: RendererCall[] = [];
  /** Every render asked for, with the job description it was given. */
  readonly renders: {
    jobDir: string;
    quality: Quality;
    spec: JobSpec;
    /** The brand.json of the job's own brand, when its folder held one. */
    brand?: Record<string, unknown>;
    maxFileBytes?: number;
  }[] = [];
  closed = false;

  #templates = repositoryTemplates();
  #manifests = new Map<string, TemplateManifest>(this.#templates.map((t) => [t.manifest.id, t.manifest]));
  #sizes = new Map<string, { width: number; height: number }>();
  #clips = new Map<string, { durationSec: number; hasAudio: boolean }>();
  #limited = false;
  #failures: JobFailure[][] = [];
  #clipsFail = false;
  #beforeClip = false;
  #error: Error | null = null;
  #lowRes = false;
  #gate: Promise<void> | null = null;
  #waiting = 0;
  #heldWaiters: (() => void)[] = [];
  #clipGate: Promise<void> | null = null;

  templates(): TemplateInfo[] {
    return this.#templates;
  }

  /** How many times the template folders were read again. */
  reloads = 0;
  /** Where the team's templates lie as folders. Without it there are none. */
  teamDir: string | undefined;
  #refuseTeam = false;

  /** From now on no template of the team can be loaded. */
  refuseTeamTemplates(): void {
    this.#refuseTeam = true;
  }

  /** Like the real one: reads the team's folders again, and gives each a preview picture. */
  async reload(): Promise<TemplateProblem[]> {
    this.reloads++;
    const problems: TemplateProblem[] = [];
    const team: TemplateInfo[] = [];
    const root = this.teamDir;
    if (root !== undefined && existsSync(root)) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const dir = path.join(root, entry.name);
        try {
          if (this.#refuseTeam) throw new Error("the test refuses the team's templates");
          const manifest = parseManifest(JSON.parse(readFileSync(path.join(dir, "template.json"), "utf8")));
          if (manifest.id !== entry.name) {
            problems.push({ dir, code: "id_mismatch", message: `"${manifest.id}" is not the folder's name` });
            continue;
          }
          const preview = path.join(dir, "preview.jpg");
          if (!existsSync(preview)) await copyFile(tiny, preview);
          team.push({ manifest, builtin: false, dir, previewFile: preview });
        } catch (error) {
          problems.push({ dir, code: "manifest_invalid", message: String(error) });
        }
      }
    }
    this.#templates = [...repositoryTemplates(), ...team];
    this.#manifests = new Map(this.#templates.map((t) => [t.manifest.id, t.manifest]));
    return problems;
  }

  /** The size inspection reports for this media id. Others are 1280x853, the fixture photo's size. */
  sizeOf(mediaId: string, width: number, height: number): void {
    this.#sizes.set(mediaId, { width, height });
  }

  /** What inspection reports of this clip. Others run 13 seconds with sound, at 1280x720. */
  clipOf(mediaId: string, clip: { durationSec?: number; hasAudio?: boolean }): void {
    this.#clips.set(mediaId, { durationSec: clip.durationSec ?? 13, hasAudio: clip.hasAudio ?? true });
  }

  /** From now on every final clip reports that the size limit it was given cost it quality. */
  limitClips(): void {
    this.#limited = true;
  }

  /** The next render (or the next `times` renders) answers with these failures, and with outputs for the rest. */
  failNext(failures: JobFailure[], times = 1): void {
    for (let i = 0; i < times; i++) this.#failures.push(failures);
  }

  /** The next preview of a clip writes its stills, and fails at the clip itself. */
  failNextClip(): void {
    this.#clipsFail = true;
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

  /**
   * Renders wait in the middle of their first clip until the returned gate is released: of a
   * preview, the stills are written by then. `held` tells of these too. With `before` they
   * wait before that clip has begun, as for another's to be done.
   */
  holdClips(opts: { before?: boolean } = {}): { release(): void } {
    this.#beforeClip = opts.before ?? false;
    let open: () => void = () => {};
    this.#clipGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    return {
      release: () => {
        this.#clipGate = null;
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
      if (!(await (item.kind === "video" ? looksLikeClip(file) : looksLikePicture(file)))) {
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
      if (item.kind === "video") {
        const { width, height } = this.#sizes.get(item.id) ?? { width: 1280, height: 720 };
        const { durationSec, hasAudio } = this.#clips.get(item.id) ?? { durationSec: 13, hasAudio: true };
        seen.push({ id: item.id, ok: true, kind: "video", width, height, snapshot, durationSec, hasAudio });
        continue;
      }
      const { width, height } = this.#sizes.get(item.id) ?? { width: 1280, height: 853 };
      seen.push({ id: item.id, ok: true, kind: "image", width, height, snapshot });
    }
    return seen;
  }

  #scouted = new Map<string, Partial<ScoutedClip> | Partial<ScoutedSound>>();

  /** What scouting reports of this file besides, or instead of, what it reports of every other. */
  scoutingOf(mediaId: string, found: Partial<ScoutedClip> | Partial<ScoutedSound>): void {
    this.#scouted.set(mediaId, found);
  }

  /** The seconds of footage each scouting was held to. */
  readonly scoutLimits: (number | undefined)[] = [];

  /** Like the real one: a clip in shots of about four seconds, each with a picture, and its speech as a file. */
  async scout(jobDir: string, media: MediaItem[], opts: ScoutOptions = {}): Promise<Scouting[]> {
    this.calls.push({ method: "scout", jobDir, media: media.map((m) => m.id) });
    this.scoutLimits.push(opts.maxSec);
    if (this.#gate) await this.#waitAt(this.#gate, opts.signal);
    if (opts.signal?.aborted) throw new JobCancelledError();
    const folder = path.join(jobDir, "work", "scout");
    await mkdir(folder, { recursive: true });
    const found: Scouting[] = [];
    const pictures = async (shots: Shot[]): Promise<void> => {
      for (const frame of shots.flatMap((shot) => shot.frames)) {
        await copyFile(tiny, path.join(jobDir, frame.file));
      }
    };
    for (const [index, item] of media.entries()) {
      const { id } = item;
      const file = path.join(jobDir, "input", item.file);
      const over = this.#scouted.get(id) ?? {};
      const reads =
        existsSync(file) &&
        (item.kind === "audio" ||
          (await (item.kind === "video" ? looksLikeClip(file) : looksLikePicture(file))));
      if (!reads) {
        found.push({
          id,
          ok: false,
          code: "corrupt",
          message: `media "${id}": "${item.file}" could not be read`,
        });
      } else if (item.kind === "image") {
        const { width, height } = this.#sizes.get(id) ?? { width: 1280, height: 853 };
        const shots = [{ ...shotOf(id, 1, 0, 0), motion: 0, shake: 0 }];
        await pictures(shots);
        found.push({ id, ok: true, kind: "image", width, height, shots });
      } else {
        const { durationSec, hasAudio } = this.#clips.get(id) ?? { durationSec: 13, hasAudio: true };
        const speech = [{ file: `work/scout/${id}-speech-1.mp3`, fromSec: 0, toSec: durationSec }];
        const sound = hasAudio
          ? { pauses: [] as [number, number][], loudness: -18, speech }
          : { pauses: [] as [number, number][], loudness: null, speech: [] };
        if (hasAudio) await writeFile(path.join(jobDir, speech[0]?.file as string), `speech of ${id}`);
        if (item.kind === "audio") {
          const beats = Array.from({ length: Math.floor(durationSec * 2) }, (_, i) => i / 2);
          const music = { id, ok: true, kind: "audio", durationSec, beats, pulse: 0.6, ...sound } as const;
          found.push({ ...music, ...(over as Partial<ScoutedSound>) });
        } else {
          const { width, height } = this.#sizes.get(id) ?? { width: 1280, height: 720 };
          const count = Math.max(1, Math.round(durationSec / 4));
          const shots = Array.from({ length: count }, (_, i) =>
            shotOf(id, i + 1, (durationSec * i) / count, (durationSec * (i + 1)) / count),
          );
          const fps = { num: 30, den: 1 };
          const clip = {
            id,
            ok: true,
            kind: "video",
            width,
            height,
            durationSec,
            hasAudio,
            fps,
            shots,
          } as const;
          const whole: ScoutedClip = { ...clip, ...sound, ...(over as Partial<ScoutedClip>) };
          await pictures(whole.shots);
          found.push(whole);
        }
      }
      opts.onProgress?.({ done: index + 1, total: media.length, part: (index + 1) / media.length });
    }
    return found;
  }

  /** Every sheet asked for, by the numbers on it. */
  readonly sheetsAsked: string[][] = [];

  async sheets(jobDir: string, cells: SheetCell[], name: string): Promise<Sheet[]> {
    const sheets: Sheet[] = [];
    for (let at = 0; at < cells.length; at += 12) {
      const file = `work/scout/${name}-${sheets.length + 1}.jpg`;
      await copyFile(tiny, path.join(jobDir, file));
      const labels = cells.slice(at, at + 12).map((cell) => cell.label);
      this.sheetsAsked.push(labels);
      sheets.push({ file, labels });
    }
    return sheets;
  }

  #kit = new Map<string, Partial<KitReading>>();

  /** What is found in the file of this name besides, or instead of, what is found in every other. */
  kitOf(file: string, found: Partial<KitReading>): void {
    this.#kit.set(file, found);
  }

  /** Every file of an identity it was given to read. */
  readonly kitAsked: KitFile[] = [];

  /** As the real one reads them: a see-through logo of one blue, and a typeface with every letter. */
  async kit(jobDir: string, files: KitFile[]): Promise<KitReading[]> {
    await mkdir(path.join(jobDir, "work", "kit"), { recursive: true });
    const readings: KitReading[] = [];
    for (const { id, kind, file } of files) {
      this.kitAsked.push({ id, kind, file });
      if (!existsSync(path.join(jobDir, "input", file))) throw new Error(`no ${file} in ${jobDir}/input`);
      const over = this.#kit.get(file) ?? {};
      if (kind === "font") {
        const font = { family: path.parse(file).name, latin: true, turkish: true, arabic: true };
        readings.push({ id, ok: true, kind, ...font, ...over } as KitReading);
        continue;
      }
      const written: Record<string, string> = {};
      for (const name of ["look.jpg", "logo.png", "white.png", "black.png"]) {
        const to = `work/kit/${id}-${name}`;
        // Each of its own bytes: what was kept can be told from what was not.
        await writeFile(
          path.join(jobDir, to),
          Buffer.concat([readFileSync(tiny), Buffer.from(`${file} ${name}`)]),
        );
        written[name] = to;
      }
      readings.push({
        id,
        ok: true,
        kind,
        width: 1200,
        height: 600,
        transparent: true,
        tone: "mixed",
        plain: true,
        colors: [{ hex: "#0057B8", share: 1 }],
        snapshot: written["look.jpg"],
        logo: written["logo.png"],
        white: written["white.png"],
        black: written["black.png"],
        ...over,
      } as KitReading);
    }
    return readings;
  }

  async render(jobDir: string, quality: Quality, opts: RenderOptions = {}): Promise<JobResult> {
    if (opts.signal?.aborted) throw new JobCancelledError();
    const spec = parseJobSpec(JSON.parse(await readFile(path.join(jobDir, "job.json"), "utf8")));
    this.calls.push({ method: "render", jobDir, quality });
    const brand = path.join(jobDir, "brand", "brand.json");
    this.renders.push({
      jobDir,
      quality,
      spec,
      ...(existsSync(brand) ? { brand: JSON.parse(readFileSync(brand, "utf8")) } : {}),
      ...(opts.maxFileBytes === undefined ? {} : { maxFileBytes: opts.maxFileBytes }),
    });

    if (this.#gate) await this.#waitAt(this.#gate, opts.signal);
    if (opts.signal?.aborted) throw new JobCancelledError();
    if (this.#error) {
      const error = this.#error;
      this.#error = null;
      throw error;
    }

    const failures: JobFailure[] = [...(this.#failures.shift() ?? [])];
    const failed = (pieceId: string, size: string): boolean =>
      failures.some((f) => f.pieceId === pieceId && (f.size === undefined || f.size === size));

    const outputRel = `output/${quality}`;
    await rm(path.join(jobDir, outputRel), { recursive: true, force: true });
    await mkdir(path.join(jobDir, outputRel), { recursive: true });
    const scale = quality === "final" ? this.imageScale : 1;
    const outputs: JobOutput[] = [];
    const final = quality === "final";
    const check = quality === "check";
    const manifests = new Map(this.#manifests);
    const own = path.join(jobDir, OWN_TEMPLATE_ID, "template.json");
    let ownProblem: string | undefined;
    if (existsSync(own)) {
      try {
        manifests.set(OWN_TEMPLATE_ID, parseManifest(JSON.parse(await readFile(own, "utf8"))));
      } catch (error) {
        ownProblem = error instanceof Error ? error.message : String(error);
      }
    }
    const cuts = new Map((spec.cuts ?? []).map((cut) => [cut.id, cut]));
    const clipIds = new Set([
      ...spec.media.filter((item) => item.kind === "video").map((item) => item.id),
      ...cuts.keys(),
    ]);
    /** How long a clip is, or the video a cut makes. */
    const lengthOf = (id: string): number => {
      const cut = cuts.get(id);
      return cut === undefined ? (this.#clips.get(id)?.durationSec ?? 13) : cutSec(cut);
    };
    /** The clip a piece is made over, when it has one. */
    const clipOf = (piece: JobSpec["pieces"][number]): string | undefined =>
      Object.values(piece.media)
        .flat()
        .map((placed) => placed.mediaId)
        .find((id) => clipIds.has(id));
    // A piece with a clip is previewed as its stills and one moving clip.
    const stepsOf = (piece: JobSpec["pieces"][number]): number =>
      piece.sizes.length + (!final && !check && clipOf(piece) !== undefined ? 1 : 0);
    const total = spec.pieces.reduce((n, piece) => n + stepsOf(piece), 0);
    let done = 0;
    const video = async (piece: JobSpec["pieces"][number], size: SizeId, clipId: string): Promise<void> => {
      const file = `${outputRel}/${piece.id}-${SIZES[size].slug}.mp4`;
      if (this.#clipGate && this.#beforeClip) await this.#waitAt(this.#clipGate, opts.signal);
      opts.onProgress?.({ done, total, part: 0.5 });
      if (this.#clipGate) await this.#waitAt(this.#clipGate, opts.signal);
      if (opts.signal?.aborted) throw new JobCancelledError();
      await copyFile(tinyClip, path.join(jobDir, file));
      const limited = final && this.#limited && opts.maxFileBytes !== undefined;
      outputs.push({
        pieceId: piece.id,
        size,
        file,
        width: SIZES[size].width,
        height: SIZES[size].height,
        lowResolution: this.#lowRes,
        kind: "video",
        durationSec: lengthOf(clipId),
        ...(limited ? { limited: true } : {}),
      });
    };
    const moving: { piece: JobSpec["pieces"][number]; clipId: string }[] = [];
    for (const piece of spec.pieces) {
      const manifest = manifests.get(piece.templateId);
      const issues = manifest ? validatePiece(piece, manifest, spec.media, spec.cuts) : [];
      if (!manifest || issues.length > 0) {
        failures.push(
          manifest
            ? {
                pieceId: piece.id,
                code: "invalid_piece",
                message: issues.map((i) => i.message).join("; "),
                details: issues,
              }
            : piece.templateId === OWN_TEMPLATE_ID && ownProblem !== undefined
              ? { pieceId: piece.id, code: "invalid_template", message: ownProblem }
              : {
                  pieceId: piece.id,
                  code: "unknown_template",
                  message: `there is no template "${piece.templateId}"`,
                },
        );
        for (let i = 0; i < stepsOf(piece); i++) opts.onProgress?.({ done: ++done, total });
        continue;
      }
      const clipId = clipOf(piece);
      if (clipId !== undefined && final) {
        for (const size of piece.sizes) {
          if (!failed(piece.id, size)) await video(piece, size, clipId);
          opts.onProgress?.({ done: ++done, total });
        }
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
            kind: "image",
          });
        }
        opts.onProgress?.({ done: ++done, total });
      }
      if (clipId !== undefined && !check) moving.push({ piece, clipId });
    }
    const wanted = spec.pieces.reduce((n, piece) => n + piece.sizes.length, 0);
    if (moving.length > 0 && outputs.length === wanted) {
      opts.onProgress?.({ done, total, stills: [...outputs] });
    }
    for (const { piece, clipId } of moving) {
      // The moving preview is of the first size. What stopped its still stops it too.
      const first = piece.sizes[0];
      if (first !== undefined && !failed(piece.id, first) && !this.#clipsFail) {
        await video(piece, first, clipId);
      }
      opts.onProgress?.({ done: ++done, total });
    }
    if (moving.length > 0 && this.#clipsFail) {
      this.#clipsFail = false;
      for (const { piece } of moving) {
        failures.push({ pieceId: piece.id, code: "internal", message: "the clip could not be made" });
      }
    }
    // Like the real one: piece by piece, a piece's stills and then its clip.
    const place = new Map(spec.pieces.map((piece, i) => [piece.id, i]));
    outputs.sort((a, b) => (place.get(a.pieceId) ?? 0) - (place.get(b.pieceId) ?? 0));
    const result: JobResult = { ok: failures.length === 0, quality, outputs, failures };
    await writeFile(path.join(jobDir, outputRel, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
    return result;
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  async #waitAt(gate: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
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
