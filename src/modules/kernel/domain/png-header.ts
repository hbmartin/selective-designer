/**
 * The first 33 bytes of a PNG: signature plus the IHDR chunk. Enough to learn
 * what an image claims to be without decoding (and so without inflating) it.
 */
export type PngHeaderOutcome =
  | {
      type: 'png_header';
      width: number;
      height: number;
      bitDepth: 1 | 2 | 4 | 8 | 16;
      colorType: 'grayscale' | 'rgb' | 'palette' | 'grayscale_alpha' | 'rgba';
    }
  | { type: 'not_png' };

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const IHDR = [0x49, 0x48, 0x44, 0x52] as const;
const IHDR_DATA_LENGTH = 13;
/** Signature, chunk length, chunk type, IHDR data, CRC. */
const HEADER_LENGTH = 8 + 4 + 4 + IHDR_DATA_LENGTH + 4;

/** Bit depths the PNG specification allows for each colour type. */
const COLOR_TYPES = {
  0: { name: 'grayscale', depths: [1, 2, 4, 8, 16] },
  2: { name: 'rgb', depths: [8, 16] },
  3: { name: 'palette', depths: [1, 2, 4, 8] },
  4: { name: 'grayscale_alpha', depths: [8, 16] },
  6: { name: 'rgba', depths: [8, 16] },
} as const;

const isColorTypeCode = (code: number): code is keyof typeof COLOR_TYPES =>
  Object.hasOwn(COLOR_TYPES, code);

const uint32 = (bytes: Uint8Array, offset: number) =>
  // `>>> 0` keeps the top bit as magnitude rather than sign.
  (((bytes[offset] ?? 0) << 24) |
    ((bytes[offset + 1] ?? 0) << 16) |
    ((bytes[offset + 2] ?? 0) << 8) |
    (bytes[offset + 3] ?? 0)) >>>
  0;

export const readPngHeader = (bytes: Uint8Array): PngHeaderOutcome => {
  if (bytes.byteLength < HEADER_LENGTH) return { type: 'not_png' };
  if (SIGNATURE.some((value, index) => bytes[index] !== value)) {
    return { type: 'not_png' };
  }
  if (
    uint32(bytes, 8) !== IHDR_DATA_LENGTH ||
    IHDR.some((value, index) => bytes[12 + index] !== value)
  ) {
    return { type: 'not_png' };
  }

  const width = uint32(bytes, 16);
  const height = uint32(bytes, 20);
  const bitDepth = bytes[24] ?? 0;
  const colorCode = bytes[25] ?? -1;
  // PNG caps each dimension at 2^31 - 1 and forbids zero.
  if (
    width === 0 ||
    height === 0 ||
    width > 0x7fffffff ||
    height > 0x7fffffff
  ) {
    return { type: 'not_png' };
  }
  if (!isColorTypeCode(colorCode)) return { type: 'not_png' };
  const colorType = COLOR_TYPES[colorCode];
  const depths: readonly number[] = colorType.depths;
  if (!depths.includes(bitDepth)) return { type: 'not_png' };

  return {
    type: 'png_header',
    width,
    height,
    bitDepth: bitDepth as 1 | 2 | 4 | 8 | 16,
    colorType: colorType.name,
  };
};
