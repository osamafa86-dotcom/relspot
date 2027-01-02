# Test pictures that cannot be made at test time

Both were encoded once, in an `ubuntu:26.04` container with `libheif-examples` and
`libheif-plugin-x265` (libheif 1.21.2), from pictures generated for them.

- `tiled.heic`: 512×512, four coloured quarters (red, green / blue, yellow), stored as a
  grid of four 256-pixel tiles, the way an iPhone stores a photo. A reader that takes one
  tile for the picture returns 256×256.

  ```bash
  heif-enc --cut-tiles 256 --tiling-method grid -q 90 quarters.png -o tiled.heic
  ```

- `sideways.heic`: the 400×200 picture of `makeImage(…, { orientation: 6 })`, stored the way
  an iPhone stores a portrait photo: sideways, with a rotation in the file and the same
  rotation in its EXIF. Read correctly it is 200×400 with blue at the top left; turned
  twice it is 400×200.

  ```bash
  heif-enc -q 95 sideways.jpg -o sideways.heic
  ```

- `fonts/blocks.ttf`: a typeface made for the tests with fontTools. Every Latin letter and
  digit is a full block, and it has no Arabic: what it draws cannot be mistaken for another's.
- `two.heic`: one file that holds two pictures, the 512×512 quarters first and the sideways
  picture second. libheif's tool writes one numbered file for each.

  ```bash
  heif-enc -q 90 quarters.png sideways.jpg -o two.heic
  ```
