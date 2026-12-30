import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { ArchiveError, createS3Archive } from "../src/archive.ts";
import { tempDir } from "./helpers/temp.ts";

// Runs against an S3-compatible server when one is named:
//   RELSPOT_TEST_S3_ENDPOINT, RELSPOT_TEST_S3_ACCESS_KEY_ID, RELSPOT_TEST_S3_SECRET_ACCESS_KEY
// CI starts one for it. The keys are those of that throwaway server, never of a real one.
const endpoint = process.env.RELSPOT_TEST_S3_ENDPOINT ?? "";
const accessKeyId = process.env.RELSPOT_TEST_S3_ACCESS_KEY_ID ?? "";
const secretAccessKey = process.env.RELSPOT_TEST_S3_SECRET_ACCESS_KEY ?? "";
const bucket = `relspot-test-${randomBytes(4).toString("hex")}`;
const settings = {
  endpoint,
  region: "us-east-1",
  bucket,
  prefix: "team/",
  accessKeyId,
  secretAccessKey,
  pathStyle: true,
};

describe("the archive and a storage that breaks off", () => {
  it("leaves nothing at the destination when the download breaks off half-way", async () => {
    // A storage that announces a thousand bytes, sends a hundred and hangs up.
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": "1000" });
      response.write(Buffer.alloc(100, 1), () => response.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const { port } = server.address() as AddressInfo;
    const archive = createS3Archive({
      endpoint: `http://127.0.0.1:${port}`,
      region: "us-east-1",
      bucket: "team-archive",
      prefix: "",
      accessKeyId: "AKIATEST",
      secretAccessKey: "a-secret-of-no-real-store",
      pathStyle: true,
    });
    const dir = await tempDir();
    const dest = path.join(dir, "input", "m1.jpg");
    const error = await archive.get("jobs/1/input/m1.jpg", dest).catch((e) => e);
    expect(error).toBeInstanceOf(ArchiveError);
    expect((error as Error).message).toContain(
      'getting "jobs/1/input/m1.jpg" from the bucket "team-archive" failed',
    );
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(path.join(dir, "input"))).toEqual([]);
  });
});

describe("the archive and a storage that goes silent", () => {
  it("gives up on a storage that takes the request and never answers", async () => {
    const open = new Set<Socket>();
    const server = http.createServer(() => {
      // Never answered.
    });
    server.on("connection", (socket) => {
      open.add(socket);
      socket.on("close", () => open.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      for (const socket of open) socket.destroy();
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    const archive = createS3Archive(
      {
        endpoint: `http://127.0.0.1:${port}`,
        region: "us-east-1",
        bucket: "team-archive",
        prefix: "",
        accessKeyId: "AKIATEST",
        secretAccessKey: "a-secret-of-no-real-store",
        pathStyle: true,
      },
      { silenceMs: 200 },
    );
    const started = Date.now();
    await expect(archive.list("jobs/")).rejects.toThrow(/the bucket "team-archive" failed/);
    // A few tries, each given up after the silence: seconds, not the test's whole time.
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe.skipIf(endpoint === "")("the archive on an S3-compatible server", () => {
  beforeAll(async () => {
    const client = new S3Client({
      endpoint,
      region: settings.region,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    });
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    client.destroy();
  });

  it("puts, lists and gets a file larger than one part, byte for byte", async () => {
    const dir = await tempDir();
    // Larger than one part of an upload (5 MiB is the smallest S3 allows), and not a whole number of parts.
    const large = randomBytes(11 * 1024 * 1024 + 123);
    const small = Buffer.from("صغير");
    await writeFile(path.join(dir, "large.bin"), large);
    await writeFile(path.join(dir, "small.txt"), small);
    const archive = createS3Archive(settings);

    await archive.put("jobs/1/input/large.bin", path.join(dir, "large.bin"));
    await archive.put("jobs/1/input/small.txt", path.join(dir, "small.txt"));
    await archive.put("jobs/2/input/other.txt", path.join(dir, "small.txt"));

    expect(await archive.list("jobs/1/")).toEqual([
      { key: "jobs/1/input/large.bin", bytes: large.length },
      { key: "jobs/1/input/small.txt", bytes: small.length },
    ]);
    await archive.get("jobs/1/input/large.bin", path.join(dir, "back/large.bin"));
    expect((await readFile(path.join(dir, "back/large.bin"))).equals(large)).toBe(true);
    await archive.get("jobs/1/input/small.txt", path.join(dir, "back/small.txt"));
    expect(await readFile(path.join(dir, "back/small.txt"))).toEqual(small);

    // Put again, it is the newer bytes; what is not there leaves nothing behind.
    await writeFile(path.join(dir, "small.txt"), "أحدث");
    await archive.put("jobs/1/input/small.txt", path.join(dir, "small.txt"));
    await archive.get("jobs/1/input/small.txt", path.join(dir, "back/small.txt"));
    expect(await readFile(path.join(dir, "back/small.txt"), "utf8")).toBe("أحدث");
    await expect(archive.get("jobs/1/input/none.txt", path.join(dir, "back/none.txt"))).rejects.toThrow(
      ArchiveError,
    );
    expect(existsSync(path.join(dir, "back/none.txt"))).toBe(false);
  });

  it("lists more keys than one page holds", async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, "one.txt"), "1");
    const archive = createS3Archive({ ...settings, prefix: "many/" }, { pageSize: 2 });
    for (const name of ["a", "b", "c", "d", "e"])
      await archive.put(`jobs/9/input/${name}.txt`, path.join(dir, "one.txt"));
    expect((await archive.list("jobs/9/input/")).map((entry) => entry.key)).toEqual(
      ["a", "b", "c", "d", "e"].map((name) => `jobs/9/input/${name}.txt`),
    );
  });

  it("names the bucket when the keys are refused", async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, "small.txt"), "x");
    const secret = "a-secret-that-is-wrong-0123456789";
    const archive = createS3Archive({ ...settings, secretAccessKey: secret });
    const error = await archive.put("jobs/1/input/small.txt", path.join(dir, "small.txt")).catch((e) => e);
    expect(error).toBeInstanceOf(ArchiveError);
    expect((error as Error).message).toContain(`the bucket "${bucket}"`);
    expect((error as Error).message).toMatch(/refused|denied|signature/i);
    expect((error as Error).message).not.toContain(secret);
    await expect(archive.list("jobs/")).rejects.toThrow(`the bucket "${bucket}"`);

    const missing = createS3Archive({ ...settings, bucket: `${bucket}-none` });
    await expect(missing.list("jobs/")).rejects.toThrow(`the bucket "${bucket}-none"`);
  });
});
