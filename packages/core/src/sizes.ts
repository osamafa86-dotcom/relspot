export const SIZE_IDS = ["9:16", "1:1", "4:5", "16:9"] as const;
export type SizeId = (typeof SIZE_IDS)[number];

/** Base dimensions in CSS pixels. Outputs are rendered at a multiple of these. */
export const SIZES: Record<SizeId, { width: number; height: number; slug: string }> = {
  "9:16": { width: 1080, height: 1920, slug: "9x16" },
  "1:1": { width: 1080, height: 1080, slug: "1x1" },
  "4:5": { width: 1080, height: 1350, slug: "4x5" },
  "16:9": { width: 1920, height: 1080, slug: "16x9" },
};
