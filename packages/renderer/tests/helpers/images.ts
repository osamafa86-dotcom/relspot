import sharp from "sharp";

/**
 * Writes a test picture: four coloured quarters (red, green / blue, white) so that
 * a rotation or a crop shows up in the pixels. The file extension picks the format.
 */
export async function makeImage(
  file: string,
  width: number,
  height: number,
  opts: { orientation?: number; alpha?: boolean } = {},
): Promise<void> {
  const channels = opts.alpha ? 4 : 3;
  const pixels = Buffer.alloc(width * height * channels);
  const quarters = [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
    [255, 255, 255],
  ] as const;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const quarter = quarters[(y < height / 2 ? 0 : 2) + (x < width / 2 ? 0 : 1)] ?? quarters[0];
      const at = (y * width + x) * channels;
      pixels[at] = quarter[0];
      pixels[at + 1] = quarter[1];
      pixels[at + 2] = quarter[2];
      if (opts.alpha) pixels[at + 3] = x < width / 2 ? 255 : 128;
    }
  }
  let image = sharp(pixels, { raw: { width, height, channels } });
  if (opts.orientation) image = image.withMetadata({ orientation: opts.orientation });
  await image.toFile(file);
}
