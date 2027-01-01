import { readFileSync } from "node:fs";
import { type OutletProfile, plainProfile } from "../../src/outlets/profile.ts";
import type { OutletAnswer } from "../../src/outlets/schemas.ts";
import type { OutletRow, Store } from "../../src/store/store.ts";
import { tiny } from "./paths.ts";

/** An outlet made up for the tests: a page with a logo, two colours and a name in two spellings. */
export const northProfile = (over: Partial<OutletProfile> = {}): OutletProfile => ({
  ...plainProfile("الشمال بوست"),
  aliases: ["الشمال", "North Post"],
  colors: { primary: "#062B1C", accent: "#0A7A4B" },
  logo: { file: "logo.png", fileOnDark: "logo-on-dark.png" },
  ...over,
});

export const northFiles = (): Record<string, Buffer> => ({
  "logo.png": Buffer.from("the north's logo"),
  "logo-on-dark.png": Buffer.from("the north's logo on dark"),
});

/** Adds the made-up outlet beside what the store has. */
export const addNorth = (
  store: Store,
  over: Partial<OutletProfile> = {},
  files: Record<string, Buffer> = northFiles(),
): OutletRow => store.addOutlet({ profile: northProfile(over), files, by: 1001 }, 1000);

/** The made-up outlet as the one page there is: every request is for it. */
export function onlyNorth(
  store: Store,
  over: Partial<OutletProfile> = {},
  files?: Record<string, Buffer>,
): OutletRow {
  const north = addNorth(store, over, files);
  for (const { id } of store.outlets()) if (id !== north.id) store.deleteOutlet(id, 1000);
  return north;
}

/** The two made-up outlets as the pages there are, with pictures for logos. */
export function northAndSouth(
  store: Store,
  over: { north?: Partial<OutletProfile>; south?: Partial<OutletProfile> } = {},
): { north: OutletRow; south: OutletRow } {
  const logo = readFileSync(tiny);
  const north = onlyNorth(store, over.north, { "logo.png": logo, "logo-on-dark.png": logo });
  return { north, south: addSouth(store, over.south) };
}

/** What a model answers when it is asked for a page's identity: a whole one, with no files. */
export const identityAnswer = (over: Partial<OutletAnswer> = {}): OutletAnswer => ({
  name: "الشمال بوست",
  aliases: ["الشمال"],
  language: "ar",
  primary: "#062B1C",
  onPrimary: "#FFFFFF",
  accent: "#0A7A4B",
  onAccent: "#FFFFFF",
  background: "#FFFFFF",
  text: "#111111",
  muted: "#6B6B6B",
  headingFont: "",
  headingWeight: 0,
  bodyFont: "",
  bodyWeight: 0,
  logo: "",
  logoOnDark: "",
  templates: [],
  sizes: [],
  networks: [],
  headlineMax: 0,
  sourceRequired: false,
  banned: [],
  maxVideoSec: 0,
  notes: "",
  style: "عناوين قصيرة تبدأ بالفعل.",
  hashtags: [],
  signature: "",
  subtitles: "",
  said: ["name", "language"],
  remarks: [],
  ...over,
});

/** A second one, with nothing of the first's. */
export const addSouth = (store: Store, over: Partial<OutletProfile> = {}): OutletRow =>
  store.addOutlet(
    {
      profile: {
        ...plainProfile("الجنوب"),
        aliases: ["South"],
        colors: { primary: "#2B0606", accent: "#C8102E" },
        logo: { file: "logo.png", fileOnDark: "logo.png" },
        ...over,
      },
      files: { "logo.png": readFileSync(tiny) },
      by: 1001,
    },
    2000,
  );
