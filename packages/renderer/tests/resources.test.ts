import { once } from "node:events";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { attachRouter, type Mount, ORIGIN, resolveMounted } from "../src/resources.ts";
import { testBrowser } from "./helpers/browser.ts";
import { tempDir } from "./helpers/temp.ts";

let tpl: string;
let mounts: Mount[];

beforeAll(async () => {
  const root = await realpath(await tempDir());
  tpl = path.join(root, "tpl");
  await mkdir(path.join(tpl, "assets"), { recursive: true });
  await writeFile(path.join(root, "secret.txt"), "secret");
  await writeFile(
    path.join(tpl, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8">
     <link rel="stylesheet" href="a.css"><link rel="stylesheet" href="/brand/brand.css">
     <link rel="stylesheet" href="gone.css"></head>
     <body><img src="https://example.com/a.png"><img src="assets/dot.svg">
     <script>
       fetch("https://example.org/x").catch(() => {});
       fetch("/template/a.css", { method: "POST", body: "x" }).catch(() => {});
       window.socketResult = new Promise((done) => {
         const ws = new WebSocket("wss://example.net/live");
         ws.onopen = () => done("open");
         ws.onerror = () => done("error");
         ws.onclose = () => done("closed");
       });
     </script></body></html>`,
  );
  await writeFile(path.join(tpl, "a.css"), "body{color:rgb(1,2,3)}");
  await writeFile(
    path.join(tpl, "assets", "dot.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><title>dot</title><rect width="4" height="4"/></svg>',
  );
  await symlink("../secret.txt", path.join(tpl, "out"));
  mounts = [
    { prefix: "/template/", dir: tpl },
    {
      prefix: "/brand/",
      resolve: (p) => (p === "brand.css" ? { body: "body{margin:7px}", contentType: "text/css" } : undefined),
    },
    {
      prefix: "/media/",
      resolve: (id) => (id === "m1" ? { file: path.join(tpl, "assets", "dot.svg") } : undefined),
    },
  ];
});

describe("resolveMounted", () => {
  const r = (p: string) => resolveMounted(mounts, p);

  it("serves files under a mounted folder, in subfolders too", async () => {
    expect(await r("/template/index.html")).toEqual({ file: path.join(tpl, "index.html") });
    expect(await r("/template/assets/dot.svg")).toEqual({ file: path.join(tpl, "assets", "dot.svg") });
    expect(await r("/template/a%2Ecss")).toEqual({ file: path.join(tpl, "a.css") });
  });

  it("serves virtual entries, as content or as a file elsewhere", async () => {
    expect(await r("/brand/brand.css")).toEqual({ body: "body{margin:7px}", contentType: "text/css" });
    expect(await r("/media/m1")).toEqual({ file: path.join(tpl, "assets", "dot.svg") });
    expect(await r("/media/m2")).toBeUndefined();
  });

  it("serves nothing outside the mounts", async () => {
    for (const p of [
      "/template/../secret.txt",
      "/template/%2e%2e/secret.txt",
      "/template/%2E%2E%2Fsecret.txt",
      "/template/..%5Csecret.txt",
      "/template/assets/../../secret.txt",
      "/template//etc/passwd",
      "/template/./a.css",
      "/template/a.css%00.png",
      "/template/%E0%A4%A",
      "/template/out",
      "/template/nope.css",
      "/template/assets",
      "/template/",
      "/template",
      "/other/x",
      "/",
    ]) {
      expect(await r(p), p).toBeUndefined();
    }
  });
});

describe("attachRouter", () => {
  it("fails a request at once for a file that is gone, and leaves no page waiting", async () => {
    const context = await (await testBrowser()).newContext();
    try {
      const gone = { prefix: "/media/", resolve: () => ({ file: path.join(tpl, "gone.png") }) };
      await attachRouter(context, [gone, ...mounts]);
      const page = await context.newPage();
      await page.goto(`${ORIGIN}/template/index.html`);
      const end = page.evaluate(() =>
        fetch("/media/gone").then(
          () => "came",
          () => "failed",
        ),
      );
      const waited = new Promise((done) => setTimeout(done, 5_000, "waits"));
      expect(await Promise.race([end, waited])).toBe("failed");
    } finally {
      await context.close();
    }
  });

  it("serves the mounts and refuses everything else", async () => {
    const context = await (await testBrowser()).newContext();
    try {
      const report = await attachRouter(context, mounts);
      const page = await context.newPage();
      await page.goto(`${ORIGIN}/template/index.html`);

      const style = await page.evaluate(() => {
        const s = getComputedStyle(document.body);
        return { color: s.color, margin: s.marginTop };
      });
      expect(style).toEqual({ color: "rgb(1, 2, 3)", margin: "7px" });
      expect(await page.evaluate(() => document.querySelectorAll("img")[1]?.naturalWidth)).toBe(4);

      expect(
        await page.evaluate(() => (window as unknown as { socketResult: Promise<string> }).socketResult),
      ).not.toBe("open");
      expect(report.blocked).toEqual(
        expect.arrayContaining([
          "https://example.com/a.png",
          "https://example.org/x",
          "wss://example.net/live",
          `POST ${ORIGIN}/template/a.css`,
        ]),
      );
      expect(report.missing).toEqual(["/template/gone.css"]);
    } finally {
      await context.close();
    }
  });

  it("answers with the right content type for each kind of file", async () => {
    const context = await (await testBrowser()).newContext();
    try {
      await attachRouter(context, mounts);
      const page = await context.newPage();
      await page.goto(`${ORIGIN}/template/index.html`);
      const types = await page.evaluate(async () => {
        const type = async (url: string) => (await fetch(url)).headers.get("content-type");
        return [
          await type("/template/a.css"),
          await type("/template/assets/dot.svg"),
          await type("/media/m1"),
        ];
      });
      expect(types).toEqual(["text/css; charset=utf-8", "image/svg+xml", "image/svg+xml"]);
    } finally {
      await context.close();
    }
  });
});

describe("launchChromium", () => {
  it("cannot reach a host by name even where no router is attached", async () => {
    const server = createServer((_request, response) => response.end("reached")).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const context = await (await testBrowser()).newContext();
    try {
      const page = await context.newPage();
      const outcome = await page.goto(`http://localhost:${port}/`, { timeout: 10000 }).then(
        () => "loaded",
        (e: Error) => e.message,
      );
      expect(outcome).toMatch(/ERR_NAME_NOT_RESOLVED/);
    } finally {
      await context.close();
      server.close();
    }
  });
});
