import { type Cut, cutSec, type Scene, sceneStarts } from "@relspot/core";
import { describe, expect, it } from "vitest";
import { snap } from "../src/montage/snap.ts";
import { clip, logOf, music, picture } from "./helpers/montage-log.ts";

const cutOf = (scenes: Omit<Scene, "id">[], over: Partial<Cut> = {}): Cut => ({
  id: "cut",
  fps: { num: 30, den: 1 },
  scenes: scenes.map((scene, index) => ({ id: `s${index + 1}`, ...scene })),
  ...over,
});
const line = (fromSec: number, toSec: number, text = "كلام") => ({
  fromSec,
  toSec,
  speaker: "speaker 1",
  text,
});
const scene = (cut: Cut, index: number): Scene => cut.scenes[index] as Scene;

describe("cutting beside words, not through them", () => {
  const talk = clip("m1", [0, 20], {
    pauses: [
      [2, 2.4],
      [6, 6.5],
      [12, 12.3],
    ],
  });
  const log = logOf([talk, clip("m2", [0, 9])], { m1: [line(2.4, 6), line(6.5, 12), line(12.3, 19)] });

  it("moves an edge inside a word to the pause beside it", () => {
    const cut = snap(cutOf([{ mediaId: "m1", inSec: 2.7, outSec: 5.8 }]), log);
    // Just before the first word, and just after the last one.
    expect(scene(cut, 0).inSec).toBeGreaterThanOrEqual(2);
    expect(scene(cut, 0).inSec).toBeLessThan(2.4);
    expect(scene(cut, 0).outSec).toBeGreaterThan(6);
    expect(scene(cut, 0).outSec).toBeLessThanOrEqual(6.5);
  });

  it("leaves an edge that is in a pause, and one that no pause is near", () => {
    const cut = snap(cutOf([{ mediaId: "m1", inSec: 2.2, outSec: 9.1 }]), log);
    expect(scene(cut, 0)).toMatchObject({ inSec: 2.2, outSec: 9.1 });
  });

  it("does not move the edges of a scene whose sound is not heard", () => {
    const cut = snap(cutOf([{ mediaId: "m1", inSec: 2.7, outSec: 5.8, sound: "off" }]), log);
    expect(scene(cut, 0)).toMatchObject({ inSec: 2.7, outSec: 5.8 });
  });

  it("does not leave the shot, and goes on into the next one only where that begins at the same second", () => {
    const shots = clip("m1", [0, 3, 8], { pauses: [[3.2, 3.5]] });
    const joined = logOf([shots], { m1: [line(0, 3.2)] });
    expect(scene(snap(cutOf([{ mediaId: "m1", inSec: 0, outSec: 3 }]), joined), 0).outSec).toBeGreaterThan(
      3.2,
    );
    const cutThere = {
      ...shots,
      shots: shots.shots.map((shot, index) => (index === 1 ? { ...shot, inSec: 3.1 } : shot)),
    };
    const apart = logOf([cutThere], { m1: [line(0, 3.2)] });
    expect(scene(snap(cutOf([{ mediaId: "m1", inSec: 0, outSec: 3 }]), apart), 0).outSec).toBe(3);
  });

  it("makes no scene under six tenths of a second", () => {
    const tight = logOf(
      [
        clip("m1", [0, 10], {
          pauses: [
            [1, 1.1],
            [1.5, 1.6],
          ],
        }),
      ],
      { m1: [line(0, 9)] },
    );
    const cut = snap(cutOf([{ mediaId: "m1", inSec: 1.2, outSec: 1.9 }]), tight);
    expect(scene(cut, 0).outSec - scene(cut, 0).inSec).toBeGreaterThanOrEqual(0.6);
  });

  it("keeps a voice whole while the picture changes under it", () => {
    // The speaker, something else while they go on, and the speaker again.
    const cut = snap(
      cutOf([
        { mediaId: "m1", inSec: 2.7, outSec: 4 },
        { mediaId: "m2", inSec: 1, outSec: 4, voice: { mediaId: "m1", inSec: 4.1 } },
        { mediaId: "m1", inSec: 7, outSec: 11.8 },
      ]),
      log,
    );
    const [first, over, back] = cut.scenes as [Scene, Scene, Scene];
    const fps = 30;
    const lasts = (one: Scene): number => Math.round((one.outSec - one.inSec) * fps) / fps;
    // No word is lost or said twice where the picture changes, and the lips fit again after it.
    expect(over.voice?.inSec).toBeCloseTo(first.inSec + lasts(first), 2);
    expect(back.inSec).toBeCloseTo((over.voice?.inSec as number) + lasts(over), 2);
    // Only the ends of what is heard were moved to pauses.
    expect(first.inSec).toBeLessThan(2.4);
    expect(back.outSec).toBeGreaterThan(12);
    expect(back.outSec).toBeLessThanOrEqual(12.3);
  });

  it("changes nothing the second time", () => {
    const first = snap(
      cutOf([
        { mediaId: "m1", inSec: 2.7, outSec: 4 },
        { mediaId: "m2", inSec: 1, outSec: 4, voice: { mediaId: "m1", inSec: 4.1 } },
        { mediaId: "m1", inSec: 7, outSec: 11.8 },
      ]),
      log,
    );
    expect(snap(first, log)).toEqual(first);
  });
});

describe("cutting on the beat", () => {
  const log = logOf([
    clip("m1", [0, 10], { hasAudio: false, loudness: null, speech: [] }),
    picture("m2"),
    music("m3", 0.5),
  ]);
  const scenes = [
    { mediaId: "m1", inSec: 1, outSec: 3.2 },
    { mediaId: "m2", inSec: 0, outSec: 2.9 },
    { mediaId: "m1", inSec: 5, outSec: 8 },
  ];

  it("moves a change of picture to the beat beside it", () => {
    const cut = snap(cutOf(scenes, { music: { mediaId: "m3", inSec: 0.25 } }), log);
    for (const start of sceneStarts(cut).slice(1)) {
      const inMusic = start + 0.25;
      expect(Math.abs(inMusic * 2 - Math.round(inMusic * 2)) / 2).toBeLessThan(0.03);
    }
    expect(snap(cut, log)).toEqual(cut);
    // No scene was made much longer or shorter for it.
    expect(Math.abs(cutSec(cut) - cutSec(cutOf(scenes)))).toBeLessThan(0.7);
  });

  it("leaves the changes alone without music, and under a recording that does not beat", () => {
    expect(snap(cutOf(scenes), log)).toEqual(cutOf(scenes));
    const talk = logOf([
      clip("m1", [0, 10], { hasAudio: false, loudness: null }),
      picture("m2"),
      music("m3", 0.5, { pulse: 0.05 }),
    ]);
    const cut = cutOf(scenes, { music: { mediaId: "m3" } });
    expect(snap(cut, talk)).toEqual(cut);
  });

  it("does not cut into a word for the sake of a beat", () => {
    const talk = clip("m1", [0, 20], { pauses: [[3, 3.3]] });
    const both = logOf([talk, picture("m2"), music("m3", 0.5)], { m1: [line(1, 3), line(3.3, 8)] });
    const cut = snap(
      cutOf(
        [
          { mediaId: "m1", inSec: 0, outSec: 3.2 },
          { mediaId: "m2", inSec: 0, outSec: 3 },
        ],
        { music: { mediaId: "m3" } },
      ),
      both,
    );
    expect(scene(cut, 0).outSec).toBeGreaterThanOrEqual(3);
    expect(scene(cut, 0).outSec).toBeLessThanOrEqual(3.3);
  });
});
