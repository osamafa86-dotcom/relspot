import path from "node:path";
import type { JobBrand } from "@relspot/renderer";
import { removeTemplateFolder, writeTemplateFolder } from "../design-files.ts";
import { filesOf, type OutletProfile } from "./profile.ts";

/** An outlet as one request has it: its profile, and where the bytes of its files are. */
export interface OutletKit {
  profile: OutletProfile;
  /** The name of each file, and the number its bytes are kept under. */
  files: Record<string, string>;
}

/**
 * What an outlet changes of how designs look, as the renderer reads it from a request's own
 * folder. Undefined for one that changes nothing: its requests are drawn in the built-in brand.
 */
export function brandOf({ name, language, colors, fonts, logo }: OutletProfile): JobBrand | undefined {
  const set = {
    ...(language === null ? {} : { language }),
    ...(Object.keys(colors).length === 0 ? {} : { colors }),
    ...(fonts.heading === null && fonts.body === null
      ? {}
      : {
          fonts: {
            ...(fonts.heading === null ? {} : { heading: fonts.heading }),
            ...(fonts.body === null ? {} : { body: fonts.body }),
          },
        }),
    ...(logo === null ? {} : { logo }),
  };
  return Object.keys(set).length === 0 ? undefined : { name, ...set };
}

/**
 * Lays an outlet's brand out in a request's folder: a whole one or none, never a part of one.
 * It has to be there before the request's render begins, since a render that finds none draws
 * in the bot's own look. Without an outlet, or with one that changes nothing of how designs
 * look, the folder holds none.
 */
export async function layOutBrand(
  jobFolder: string,
  outlet: OutletKit | undefined,
  read: (sha: string) => Buffer | undefined,
): Promise<void> {
  const dir = path.join(jobFolder, "brand");
  const brand = outlet === undefined ? undefined : brandOf(outlet.profile);
  if (outlet === undefined || brand === undefined) return removeTemplateFolder(dir);
  const files = filesOf(outlet.profile).map((name) => {
    const bytes = read(outlet.files[name] ?? "");
    if (bytes === undefined) throw new Error(`the file "${name}" of the outlet is not kept`);
    return { name, base64: bytes.toString("base64") };
  });
  const json = Buffer.from(`${JSON.stringify(brand, null, 2)}\n`).toString("base64");
  await writeTemplateFolder(dir, [{ name: "brand.json", base64: json }, ...files]);
}
