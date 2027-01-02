import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDrive,
  type DriveError,
  type DriveFile,
  driveLinks,
  readDriveCredentials,
  withoutDriveLinks,
} from "../src/drive.ts";
import {
  ACCOUNT,
  API_KEY,
  driveFile,
  type FakeEntry,
  fakeDrive,
  folder,
  shortcut,
} from "./helpers/fake-drive.ts";
import { tempDir } from "./helpers/temp.ts";

const ROOT = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const DOC = "application/vnd.google-apps.document";

async function drive(entries: FakeEntry[], credentials?: string) {
  const server = await fakeDrive(entries);
  const given = readDriveCredentials(credentials ?? server.account);
  if (given === undefined) throw new Error("no credentials");
  return {
    server,
    drive: createDrive({ credentials: given, baseUrl: server.url, pause: async () => undefined }),
  };
}
const link = (id: string, resourceKey?: string) => ({
  id,
  ...(resourceKey === undefined ? {} : { resourceKey }),
});
const codeOf = async (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "nothing went wrong",
    (error: DriveError) => error.code,
  );

describe("links to Drive in a message", () => {
  it("reads folders, files and documents, each once, with their resource keys", () => {
    const text = `المادة هنا https://drive.google.com/drive/folders/${ROOT}?usp=sharing
      و https://drive.google.com/drive/u/1/folders/${ROOT}a?resourcekey=0-Ab_c-1&usp=drive_link،
      والملف (https://drive.google.com/file/d/${ROOT}b/view?usp=sharing) وهذا drive.google.com/open?id=${ROOT}c
      https://docs.google.com/document/d/${ROOT}d/edit?tab=t.0 https://drive.google.com/uc?export=download&id=${ROOT}e
      ومرة ثانية https://drive.google.com/drive/folders/${ROOT}`;
    expect(driveLinks(text)).toEqual([
      link(ROOT),
      link(`${ROOT}a`, "0-Ab_c-1"),
      link(`${ROOT}b`),
      link(`${ROOT}c`),
      link(`${ROOT}d`),
      link(`${ROOT}e`),
    ]);
  });

  it("leaves the rest of a text as it is without them", () => {
    const text = `قصة الميناء  https://drive.google.com/drive/folders/${ROOT}?usp=sharing بثلاثين ثانية\n\nhttps://drive.google.com/file/d/${ROOT}b/view\n\nالمصدر: https://example.com/a  وكالة`;
    expect(withoutDriveLinks(text)).toBe("قصة الميناء بثلاثين ثانية\n\nالمصدر: https://example.com/a وكالة");
    expect(withoutDriveLinks(text, new Set([ROOT]))).toContain(`/file/d/${ROOT}b/view`);
    expect(withoutDriveLinks(text, new Set([ROOT]))).not.toContain("folders");
  });

  it("takes nothing else for one", () => {
    expect(
      driveLinks(
        "https://example.com/drive.google.com/drive/folders/abcdefghijklmnop https://docs.google.com/forms/d/e/xyz1234567890/viewform لا رابط",
      ),
    ).toEqual([]);
    expect(
      driveLinks(
        "https://drive.google.com/drive/my-drive https://notdrive.google.com/open?id=abcdefghijklmnop",
      ),
    ).toEqual([]);
  });
});

describe("what is in a folder", () => {
  const entries = [
    folder(ROOT, "مواد السوق"),
    driveFile("v10", "clip 10.mov", "video/quicktime", ROOT),
    driveFile("v2", "clip 2.MP4", "application/octet-stream", ROOT),
    driveFile("p1", "a.jpg", "image/jpeg", ROOT),
    folder("sub", "b صور", ROOT),
    driveFile("p2", "z.heic", "image/heif", "sub"),
    driveFile("s1", "music.mp3", "audio/mpeg", ROOT),
    { ...driveFile("d1", "النص", DOC, ROOT), text: "نص المادة" },
    driveFile("x1", "project.prproj", "application/octet-stream", ROOT),
    shortcut("c1", "مختصر", "v10", ROOT),
    shortcut("c2", "إلى أعلى", ROOT, "sub"),
  ] as FakeEntry[];

  it("lists its files and its folders' files in the order of their names, each once", async () => {
    const { drive: google } = await drive(entries);
    const found = await google.list(link(ROOT));
    expect(found.name).toBe("مواد السوق");
    expect(found.files.map((file) => [file.name, file.kind])).toEqual([
      ["النص", "text"],
      ["a.jpg", "image"],
      ["clip 2.MP4", "video"],
      ["clip 10.mov", "video"],
      ["music.mp3", "audio"],
      ["z.heic", "image"],
    ]);
    expect(found.files[1]?.bytes).toBe(Buffer.byteLength("the bytes of a.jpg"));
    // What it has no use for is counted, so that the editor can be told.
    expect(found.others).toBe(1);
  });

  it("takes a link to a single file, and one that needs its resource key", async () => {
    const { drive: google } = await drive([
      driveFile("f1", "one.mp4", "video/mp4", undefined, { resourceKey: "0-key" }),
    ]);
    expect(await codeOf(google.list(link("f1")))).toBe("not_shared");
    expect((await google.list(link("f1", "0-key"))).files.map((file) => file.name)).toEqual(["one.mp4"]);
  });

  it("goes by an API key as well as by a service account, and shows neither in an address", async () => {
    const { drive: google, server } = await drive(entries, API_KEY);
    expect((await google.list(link(ROOT))).files).toHaveLength(6);
    expect(google.account).toBeUndefined();
    expect(JSON.stringify(server.calls.map((call) => [call.path, call.query]))).not.toContain(API_KEY);
    const other = await drive(entries);
    await other.drive.list(link(ROOT));
    expect(other.drive.account).toBe(ACCOUNT);
    // One token serves many requests.
    expect(other.server.calls.filter((call) => call.path === "/token")).toHaveLength(1);
  });
});

describe("what goes wrong", () => {
  const entries = [folder(ROOT, "مواد"), driveFile("v1", "a.mp4", "video/mp4", ROOT)];

  it("tells a folder that is not shared from credentials that are refused, and both from a service that is down", async () => {
    const { drive: google, server } = await drive(entries);
    expect(await codeOf(google.list(link("someone-elses-folder")))).toBe("not_shared");
    server.fail({ status: 403, reason: "accessNotConfigured" });
    expect(await codeOf(google.list(link(ROOT)))).toBe("setup");
    server.fail(...Array.from({ length: 10 }, () => ({ status: 503, reason: "backendError" })));
    expect(await codeOf(google.list(link(ROOT)))).toBe("unavailable");
    server.fail();
    server.revoke();
    expect(await codeOf(google.list(link(ROOT)))).toBe("auth");
    const keyed = await drive(entries, API_KEY);
    keyed.server.revoke();
    const error = await keyed.drive.list(link(ROOT)).catch((e: unknown) => e as DriveError);
    expect(error).toMatchObject({ code: "auth" });
    expect(String((error as Error).message)).not.toContain(API_KEY);
  });

  it("asks again when Google is busy for a moment", async () => {
    const { drive: google, server } = await drive(entries);
    server.fail({ status: 403, reason: "userRateLimitExceeded" }, { status: 500, reason: "internalError" });
    expect((await google.list(link(ROOT))).files).toHaveLength(1);
  });

  it("does not take words that are no credentials, and does not repeat them", () => {
    expect(readDriveCredentials("")).toBeUndefined();
    for (const wrong of [
      "secret words",
      Buffer.from('{"type":"authorized_user"}').toString("base64"),
      "{broken",
    ]) {
      let said = "";
      try {
        readDriveCredentials(wrong);
      } catch (error) {
        said = String(error);
      }
      expect(said).toMatch(/GOOGLE_DRIVE_KEY/);
      expect(said).not.toContain(wrong);
    }
  });
});

describe("fetching a file", () => {
  const big = Buffer.alloc(300_000, "0123456789");
  const entries = [driveFile("v1", "a.mp4", "video/mp4", undefined, { content: big })];

  it("goes on from where a download broke off", async () => {
    const { drive: google, server } = await drive(entries);
    server.breakAfter(100_000, 50_000);
    const [file] = (await google.list(link("v1"))).files;
    const dest = path.join(await tempDir(), "m1.mp4");
    const seen: number[] = [];
    await google.fetch(file as never, dest, { onBytes: (bytes) => void seen.push(bytes) });
    expect(readFileSync(dest).equals(big)).toBe(true);
    expect(seen.at(-1)).toBe(big.length);
    const ranges = server.calls.filter((call) => call.query.alt === "media").map((call) => call.range);
    expect(ranges).toHaveLength(3);
    expect(ranges[0]).toBeUndefined();
    expect(ranges[2]).toMatch(/^bytes=\d+-$/);
  });

  it("leaves nothing behind when it fails or is called off", async () => {
    const { drive: google, server } = await drive([
      ...entries,
      driveFile("v2", "b.mp4", "video/mp4", undefined, { locked: true }),
    ]);
    const dir = await tempDir();
    const dest = path.join(dir, "m1.mp4");
    const locked = (await google.list(link("v2"))).files[0];
    expect(await codeOf(google.fetch(locked as never, dest))).toBe("locked");
    server.breakAfter(...Array.from({ length: 50 }, () => 10));
    const file = (await google.list(link("v1"))).files[0];
    expect(await codeOf(google.fetch(file as never, dest))).toBe("unavailable");
    await expect(google.fetch(file as never, dest, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("does not take in a document larger than any article, whatever its size was said to be", async () => {
    const { drive: google, server } = await drive([
      driveFile("t1", "notes.txt", "text/plain", undefined, { content: Buffer.alloc(41_000_000, "a") }),
    ]);
    const file = (await google.list(link("t1"))).files[0] as DriveFile;
    const asked = server.calls.length;
    expect(await google.text(file)).toBeUndefined();
    expect(server.calls).toHaveLength(asked);
    const { bytes: _, ...unsized } = file;
    expect(await google.text(unsized)).toBeUndefined();
    // Once: nothing about it changes by asking again.
    expect(server.calls).toHaveLength(asked + 1);
  });

  it("reads a document of Google's as text, and a text file", async () => {
    const { drive: google } = await drive([
      { ...driveFile("d1", "النص", DOC), text: "\ufeffنص المادة\r\nسطر ثان" },
      driveFile("t1", "notes.txt", "text/plain", undefined, { content: Buffer.from("ملاحظات") }),
    ]);
    expect(await google.text((await google.list(link("d1"))).files[0] as never)).toBe("نص المادة\nسطر ثان");
    expect(await google.text((await google.list(link("t1"))).files[0] as never)).toBe("ملاحظات");
  });
});
