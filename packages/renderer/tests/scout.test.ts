import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MediaItem } from "@relspot/core";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { loadRendererConfig } from "../src/config.ts";
import { createLocalRenderer } from "../src/port.ts";
import { printDistance } from "../src/scout/picture.ts";
import { type Scouting, scoutFile, scoutSettings } from "../src/scout/scout.ts";
import { drawSheets, type SheetCell } from "../src/scout/sheets.ts";
import { makeClip } from "./helpers/clips.ts";
import { makeDeps } from "./helpers/deps.ts";
import { makeFootage, makeSound, scenePicture, speaking } from "./helpers/footage.ts";
import { tempDir } from "./helpers/temp.ts";

const settings = scoutSettings(loadRendererConfig({}));

async function scouted(
  make: (file: string) => Promise<void>,
  name: string,
  kind: MediaItem["kind"] = "video",
): Promise<{ dir: string; found: Scouting }> {
  const dir = await tempDir("relspot-scout-");
  await mkdir(path.join(dir, "input"));
  await make(path.join(dir, "input", name));
  return { dir, found: await scoutFile(dir, { id: "m1", kind, file: name }, settings) };
}
const video = (found: Scouting) => {
  if (!found.ok || found.kind !== "video") throw new Error(JSON.stringify(found));
  return found;
};

describe("scouting a clip", () => {
  it("finds its shots, and tells the shaky, the dark, the blurred and the repeated", async () => {
    const { dir, found } = await scouted(
      (file) =>
        makeFootage(file, [
          { scene: 1, seconds: 3 },
          { scene: 2, seconds: 2.5, camera: "pan" },
          { scene: 3, seconds: 3, camera: "hand" },
          { scene: 4, seconds: 2, spoilt: "dark" },
          { scene: 5, seconds: 2, spoilt: "blurred" },
          { scene: 1, seconds: 2 },
        ]),
      "a.mp4",
    );
    const { shots, ...rest } = video(found);
    expect(rest).toMatchObject({
      width: 1280,
      height: 720,
      hasAudio: false,
      pauses: [],
      loudness: null,
      speech: [],
    });
    expect(rest.durationSec).toBeCloseTo(14.5, 1);

    // The cuts are where they were made, to a frame, with a frame's distance kept on each side.
    const cuts = [0, 3, 5.5, 8.5, 10.5, 12.5, 14.5];
    expect(shots).toHaveLength(6);
    shots.forEach((shot, i) => {
      const from = cuts[i] as number;
      const to = cuts[i + 1] as number;
      expect(shot.inSec).toBeGreaterThanOrEqual(i === 0 ? 0 : from + 0.01);
      expect(shot.inSec).toBeLessThan(from + 0.08);
      expect(shot.outSec).toBeLessThanOrEqual(i === 5 ? to + 0.04 : to - 0.01);
      expect(shot.outSec).toBeGreaterThan(to - 0.08);
    });
    const [still, pan, hand, dark, blurred, again] = shots as [
      (typeof shots)[0],
      (typeof shots)[0],
      (typeof shots)[0],
      (typeof shots)[0],
      (typeof shots)[0],
      (typeof shots)[0],
    ];
    // Held by hand the picture jitters; a pan moves as far and does not.
    expect(still.shake).toBeLessThan(0.1);
    expect(pan.shake).toBeLessThan(0.25);
    expect(hand.shake).toBeGreaterThan(0.6);
    expect(pan.motion).toBeGreaterThan(still.motion + 0.5);
    expect(dark.light).toBeLessThan(0.08);
    expect(still.light).toBeGreaterThan(0.2);
    expect(blurred.sharpness).toBeLessThan(0.3);
    expect(still.sharpness).toBeGreaterThan(0.45);
    expect(printDistance(still.print, again.print)).toBeLessThanOrEqual(3);
    expect(printDistance(still.print, pan.print)).toBeGreaterThan(12);

    // Each has its picture, from inside it. The pan ends on another view than it began on.
    for (const shot of shots) {
      for (const frame of shot.frames) {
        expect(frame.atSec).toBeGreaterThanOrEqual(shot.inSec);
        expect(frame.atSec).toBeLessThan(shot.outSec);
        const meta = await sharp(await readFile(path.join(dir, frame.file))).metadata();
        expect([meta.width, meta.height, meta.format]).toEqual([640, 360, "jpeg"]);
      }
    }
    expect(still.frames).toHaveLength(1);
  });

  it("parts a long shot where nobody speaks", async () => {
    const { dir, found } = await scouted(
      (file) =>
        makeFootage(file, [{ scene: 7, seconds: 24 }], {
          width: 640,
          height: 360,
          sound: speaking([
            [0.5, 6.8],
            [7.4, 15],
            [15.5, 23.5],
          ]),
        }),
      "talk.mp4",
    );
    const { shots, pauses, loudness, speech, hasAudio } = video(found);
    expect(hasAudio).toBe(true);
    expect(pauses).toHaveLength(4);
    expect(pauses[1]?.[0]).toBeCloseTo(6.8, 1);
    expect(pauses[1]?.[1]).toBeCloseTo(7.4, 1);
    expect(loudness).toBeGreaterThan(-25);
    expect(loudness).toBeLessThan(-8);
    expect(shots).toHaveLength(3);
    expect(shots[0]?.outSec).toBeGreaterThan(6.8);
    expect(shots[0]?.outSec).toBeLessThan(7.4);
    expect(shots[1]?.inSec).toBe(shots[0]?.outSec);
    expect(shots[1]?.outSec).toBeGreaterThan(15);
    expect(shots[1]?.outSec).toBeLessThan(15.5);
    // Its sound goes along, small, for whoever writes speech out.
    expect(speech).toEqual([
      { file: "work/scout/m1-speech-1.mp3", fromSec: 0, toSec: expect.closeTo(24, 1) },
    ]);
    expect((await readFile(path.join(dir, "work/scout/m1-speech-1.mp3"))).length).toBeLessThan(110_000);
  });

  it("only hears a clip when asked to: its words' sound and its pauses, and no picture of it", async () => {
    const dir = await tempDir("relspot-scout-");
    await mkdir(path.join(dir, "input"));
    const sound = speaking([
      [0.5, 3],
      [4, 7.5],
    ]);
    await makeFootage(path.join(dir, "input", "talk.mp4"), [{ scene: 7, seconds: 8 }], { sound });
    await makeClip(path.join(dir, "input", "mute.mp4"), { audio: false, seconds: 1 });
    const progress: number[] = [];
    const renderer = await createLocalRenderer(loadRendererConfig({}));
    const media: MediaItem[] = [
      { id: "m1", kind: "video", file: "talk.mp4" },
      { id: "m2", kind: "video", file: "mute.mp4" },
    ];
    const [talk, mute] = await renderer.scout(dir, media, {
      soundOnly: true,
      onProgress: ({ part }) => progress.push(part),
    });
    await renderer.close();
    if (!talk || !mute) throw new Error("no answer");
    const { pauses, speech, ...facts } = video(talk);
    expect(facts).toMatchObject({ width: 1280, height: 720, hasAudio: true, shots: [] });
    expect(facts.durationSec).toBeCloseTo(8, 1);
    expect(pauses.some(([from, to]) => Math.abs(from - 3) < 0.15 && Math.abs(to - 4) < 0.15)).toBe(true);
    expect(speech).toEqual([{ file: "work/scout/m1-speech-1.mp3", fromSec: 0, toSec: expect.closeTo(8, 1) }]);
    expect(video(mute)).toMatchObject({ hasAudio: false, loudness: null, speech: [], shots: [] });
    expect((await readdir(path.join(dir, "work", "scout"))).sort()).toEqual(["m1-speech-1.mp3"]);
    expect(progress.at(-1)).toBe(1);
  });

  it("reads a clip turned on its side, one of uneven frames, one in HDR colours and one of silence", async () => {
    const turned = video((await scouted((f) => makeClip(f, { rotate: 90, seconds: 1 }), "a.mp4")).found);
    expect([turned.width, turned.height]).toEqual([1080, 1920]);
    expect(turned.shots[0]?.frames[0]).toMatchObject({ width: 360, height: 640 });
    const uneven = video((await scouted((f) => makeClip(f, { uneven: true, seconds: 2 }), "b.mp4")).found);
    expect(uneven.shots).toHaveLength(1);
    const hdr = video((await scouted((f) => makeClip(f, { hdr: true, seconds: 1 }), "c.mp4")).found);
    expect(hdr.shots[0]?.light).toBeGreaterThan(0.1);
    const silent = video((await scouted((f) => makeClip(f, { audio: "silent", seconds: 1 }), "d.mp4")).found);
    expect(silent).toMatchObject({ hasAudio: true, loudness: null, pauses: [], speech: [] });
    // A clip of a few frames is still one shot with its picture.
    const short = video((await scouted((f) => makeClip(f, { seconds: 0.2 }), "e.mp4")).found);
    expect(short.shots).toHaveLength(1);
    expect(short.shots[0]?.frames).toHaveLength(1);
  });

  it("answers for a file that cannot be read", async () => {
    const { found } = await scouted((file) => writeFile(file, "not a clip"), "a.mp4");
    expect(found).toMatchObject({ id: "m1", ok: false, code: "corrupt" });
    const sheet = await scouted((file) => writeFile(file, "a,b\n1,2\n"), "a.csv");
    expect(sheet.found).toMatchObject({ ok: false, code: "unsupported" });
    const mute = await scouted((file) => makeClip(file, { audio: false, seconds: 1 }), "a.mp4", "audio");
    expect(mute.found).toMatchObject({ ok: false });
  });
});

describe("scouting more than may be read", () => {
  it("leaves out the clips that go beyond the limit, in the order sent, and reads the rest", async () => {
    const dir = await tempDir("relspot-scout-");
    await mkdir(path.join(dir, "input"));
    for (const [name, seconds] of [
      ["a.mp4", 2],
      ["b.mp4", 3],
      ["c.mp4", 1],
    ] as const) {
      await makeClip(path.join(dir, "input", name), { seconds });
    }
    const renderer = await createLocalRenderer(loadRendererConfig({}));
    try {
      const media: MediaItem[] = ["a", "b", "c"].map((id) => ({ id, kind: "video", file: `${id}.mp4` }));
      const seen: number[] = [];
      const found = await renderer.scout(dir, media, {
        maxSec: 4,
        onProgress: ({ done, total }) => seen.push(done / total),
      });
      expect(found.map((one) => (one.ok ? one.id : [one.id, one.code]))).toEqual([
        "a",
        ["b", "left_out"],
        "c",
      ]);
      expect(seen.at(-1)).toBe(1);
    } finally {
      await renderer.close();
    }
  });
});

describe("scouting a picture", () => {
  it("is one shot with its measures", async () => {
    const { found } = await scouted(
      async (file) =>
        void (await sharp(await scenePicture(3, 1500, 2000))
          .jpeg()
          .toFile(file)),
      "p.jpg",
      "image",
    );
    expect(found).toMatchObject({ ok: true, kind: "image", width: 1500, height: 2000 });
    if (!found.ok || found.kind !== "image") throw new Error("not a picture");
    expect(found.shots).toHaveLength(1);
    expect(found.shots[0]).toMatchObject({ inSec: 0, outSec: 0, motion: 0, shake: 0 });
    expect(found.shots[0]?.frames).toEqual([
      { atSec: 0, file: "work/scout/m1-1-1.jpg", width: 480, height: 640 },
    ]);
  });
});

describe("scouting music", () => {
  it("finds its beat", async () => {
    // A click with a short tail twice a second, over a held chord.
    const clicks = "0.05*sin(2*PI*220*t)+0.05*sin(2*PI*277*t)+0.8*exp(-60*mod(t\\,0.5))*sin(2*PI*1800*t)";
    const { found } = await scouted((file) => makeSound(file, 12, clicks), "music.mp3", "audio");
    if (!found.ok || found.kind !== "audio") throw new Error(JSON.stringify(found));
    expect(found.durationSec).toBeCloseTo(12, 0);
    expect(found.pulse).toBeGreaterThan(0.3);
    const inner = found.beats.filter((at) => at > 1 && at < 11);
    expect(inner.length).toBeGreaterThanOrEqual(19);
    expect(inner.length).toBeLessThanOrEqual(21);
    for (const at of inner) {
      const off = Math.abs(at - Math.round(at * 2) / 2);
      expect(off, String(at)).toBeLessThan(0.04);
    }
  });

  it("finds none in noise that has none", async () => {
    const { found } = await scouted(
      (file) => makeSound(file, 6, "0.2*(random(0)-0.5)"),
      "noise.wav",
      "audio",
    );
    if (!found.ok || found.kind !== "audio") throw new Error(JSON.stringify(found));
    expect(found.pulse).toBeLessThan(0.3);
  });
});

describe("the sheets", () => {
  it("show every picture with its number, upright ones apart from wide ones", async () => {
    const deps = await makeDeps();
    const dir = await tempDir("relspot-sheets-");
    const cells: SheetCell[] = [];
    for (let i = 0; i < 15; i++) {
      const upright = i >= 13;
      const size = upright ? { width: 360, height: 640 } : { width: 640, height: 360 };
      await writeFile(
        path.join(dir, `${i}.jpg`),
        await sharp(await scenePicture(i, size.width, size.height))
          .jpeg()
          .toBuffer(),
      );
      cells.push({ label: i === 3 ? "3b" : String(i), file: `${i}.jpg`, ...size });
    }
    const sheets = await drawSheets(deps, dir, cells, "sheet");
    expect(sheets.map((sheet) => sheet.labels)).toEqual([
      ["0", "1", "2", "3b", "4", "5", "6", "7", "8", "9", "10", "11"],
      ["12"],
      ["13", "14"],
    ]);
    expect(sheets.map((sheet) => sheet.file)).toEqual([1, 2, 3].map((n) => `work/scout/sheet-${n}.jpg`));
    const full = await sharp(path.join(dir, sheets[0]?.file as string)).metadata();
    expect(full.width).toBe(1568);
    expect(full.height).toBeGreaterThan(600);
    const pair = await sharp(path.join(dir, sheets[2]?.file as string)).metadata();
    expect(pair.width).toBeLessThan(600);
    // The number stands on the brand's red in the corner of its picture.
    const corner = await sharp(path.join(dir, sheets[0]?.file as string))
      .extract({ left: 10, top: 10, width: 5, height: 5 })
      .raw()
      .toBuffer();
    expect(corner[0]).toBeGreaterThan(220);
    expect(corner[2]).toBeLessThan(90);
  });
});
