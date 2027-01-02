import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { brandCss } from "../brand.ts";
import type { RenderDeps } from "../render-image.ts";
import { attachRouter, ORIGIN } from "../resources.ts";

/** One picture on a sheet, with what it is called by. */
export interface SheetCell {
  label: string;
  /** Relative to the job folder. */
  file: string;
  width: number;
  height: number;
}

/** A sheet's longer edge: what a model sees at full detail, and a phone shows whole. */
const EDGE = 1568;
const GAP = 8;
/** Twelve to a sheet: wide pictures four by three, upright ones six by two. */
const LAYOUTS = { wide: { columns: 4, rows: 3 }, upright: { columns: 6, rows: 2 } } as const;

export interface Sheet {
  /** Relative to the job folder. */
  file: string;
  labels: string[];
}

const safe = (text: string): string =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);

/**
 * Lays pictures out on sheets, each with its number in the corner: the same numbers for the
 * model and for the editor. Upright and wide pictures go on sheets of their own, in order.
 */
export async function drawSheets(
  deps: Pick<RenderDeps, "pool" | "brand" | "config">,
  jobDir: string,
  cells: readonly SheetCell[],
  name: string,
): Promise<Sheet[]> {
  const kinds = [
    { layout: LAYOUTS.wide, cells: cells.filter((cell) => cell.width >= cell.height) },
    { layout: LAYOUTS.upright, cells: cells.filter((cell) => cell.width < cell.height) },
  ];
  const plans = kinds.flatMap(({ layout, cells }) => {
    const pages: SheetCell[][] = [];
    const each = layout.columns * layout.rows;
    for (let at = 0; at < cells.length; at += each) pages.push(cells.slice(at, at + each));
    return pages.map((page) => ({ layout, page }));
  });
  await mkdir(path.join(jobDir, "work", "scout"), { recursive: true });
  return Promise.all(
    plans.map(async ({ layout, page: cellsOfPage }, index) => {
      const file = `work/scout/${name}-${index + 1}.jpg`;
      const columns = Math.min(layout.columns, cellsOfPage.length);
      const across = Math.floor((EDGE - GAP * (layout.columns + 1)) / layout.columns);
      // The page is as tall as its tallest picture needs.
      const down = Math.max(...cellsOfPage.map((cell) => Math.round((across * cell.height) / cell.width)));
      const rows = Math.ceil(cellsOfPage.length / layout.columns);
      const size = { width: columns * (across + GAP) + GAP, height: rows * (down + GAP) + GAP };
      const pictures = new Map<string, Buffer>(
        await Promise.all(
          cellsOfPage.map(
            async (cell, i) => [`${i}.jpg`, await readFile(path.join(jobDir, cell.file))] as const,
          ),
        ),
      );
      const html = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/sheet/brand.css"><style>
body{margin:0;background:#101010;width:${size.width}px;height:${size.height}px}
main{display:grid;grid-template-columns:repeat(${columns},${across}px);grid-auto-rows:${down}px;gap:${GAP}px;padding:${GAP}px;direction:ltr}
figure{margin:0;position:relative;overflow:hidden;background:#000}
img{width:100%;height:100%;object-fit:contain;display:block}
figcaption{position:absolute;left:0;top:0;min-width:34px;box-sizing:border-box;padding:3px 10px 1px;text-align:center;
font:900 34px/38px var(--font-heading);font-stretch:var(--font-heading-stretch);color:var(--brand-on-accent);background:var(--brand-accent)}
</style><main>${cellsOfPage
        .map(
          (cell, i) =>
            `<figure><img src="/sheet/${i}.jpg"><figcaption>${safe(cell.label)}</figcaption></figure>`,
        )
        .join("")}</main>`;
      const jpeg = await deps.pool.run(async (browser) => {
        const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1 });
        try {
          await attachRouter(context, [
            { prefix: "/brand/", dir: deps.config.brandDir },
            {
              prefix: "/sheet/",
              resolve: (rel) => {
                if (rel === "index.html") return { body: html, contentType: "text/html; charset=utf-8" };
                if (rel === "brand.css")
                  return { body: brandCss(deps.brand), contentType: "text/css; charset=utf-8" };
                const body = pictures.get(rel);
                return body === undefined ? undefined : { body, contentType: "image/jpeg" };
              },
            },
          ]);
          const page = await context.newPage();
          page.setDefaultTimeout(deps.config.pageTimeoutMs);
          await page.goto(`${ORIGIN}/sheet/index.html`, { waitUntil: "load" });
          await page.evaluate("document.fonts.ready.then(() => undefined)");
          return await page.screenshot({ type: "jpeg", quality: 84 });
        } finally {
          await context.close();
        }
      });
      await writeFile(path.join(jobDir, file), jpeg);
      return { file, labels: cellsOfPage.map((cell) => cell.label) };
    }),
  );
}
