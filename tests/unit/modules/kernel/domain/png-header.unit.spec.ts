import { encode } from 'fast-png';
import { describe, expect, it } from 'vitest';

import { readPngHeader } from '@/modules/kernel';

const png = (
  options: Partial<Parameters<typeof encode>[0]> & {
    width: number;
    height: number;
  }
) => {
  const depth = options.depth ?? 8;
  const channels = options.channels ?? 1;
  const length = options.width * options.height * channels;
  return encode({
    data: depth === 16 ? new Uint16Array(length) : new Uint8Array(length),
    channels,
    depth,
    ...options,
  });
};

/** JPEG magic bytes followed by padding. */
const jpegLike = () => {
  const bytes = new Uint8Array(44);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  return bytes;
};

/** A 33-byte header that claims a size without carrying any pixels. */
const headerClaiming = (width: number, height: number) => {
  const bytes = png({ width: 1, height: 1 }).slice(0, 33);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
};

describe('readPngHeader', () => {
  it.each([
    [{ width: 7, height: 3, channels: 1, depth: 8 }, 'grayscale', 8],
    [{ width: 2, height: 2, channels: 3, depth: 8 }, 'rgb', 8],
    [{ width: 2, height: 2, channels: 4, depth: 8 }, 'rgba', 8],
    [{ width: 2, height: 2, channels: 2, depth: 8 }, 'grayscale_alpha', 8],
    [{ width: 2, height: 2, channels: 1, depth: 16 }, 'grayscale', 16],
  ] as const)('reads %j', (options, colorType, bitDepth) => {
    expect(readPngHeader(png(options))).toEqual({
      type: 'png_header',
      width: options.width,
      height: options.height,
      bitDepth,
      colorType,
    });
  });

  it('reads low bit depths and palettes', () => {
    expect(
      readPngHeader(
        encode({
          width: 10,
          height: 2,
          data: new Uint8Array(4),
          channels: 1,
          depth: 1,
        })
      )
    ).toMatchObject({ bitDepth: 1, colorType: 'grayscale' });
    expect(
      readPngHeader(
        encode({
          width: 2,
          height: 2,
          data: new Uint8Array(4),
          channels: 1,
          depth: 8,
          palette: [
            [0, 0, 0],
            [255, 255, 255],
          ],
        })
      )
    ).toMatchObject({ bitDepth: 8, colorType: 'palette' });
  });

  it('reports the size a header claims without needing the pixels', () => {
    expect(readPngHeader(headerClaiming(60_000, 60_000))).toMatchObject({
      type: 'png_header',
      width: 60_000,
      height: 60_000,
    });
  });

  it.each([
    ['an empty file', new Uint8Array()],
    ['a truncated header', png({ width: 2, height: 2 }).slice(0, 32)],
    ['a JPEG', jpegLike()],
    [
      'text',
      new TextEncoder().encode(
        '<svg xmlns="http://www.w3.org/2000/svg"/>'.padEnd(64)
      ),
    ],
    ['a zero width', headerClaiming(0, 10)],
    ['a zero height', headerClaiming(10, 0)],
    ['a width past the PNG limit', headerClaiming(0x80000000, 10)],
  ])('rejects %s', (_label, bytes) => {
    expect(readPngHeader(bytes)).toEqual({ type: 'not_png' });
  });

  it('rejects a first chunk that is not IHDR', () => {
    const bytes = png({ width: 2, height: 2 }).slice();
    bytes[12] = 0x49; // I
    bytes[13] = 0x44; // D
    bytes[14] = 0x41; // A
    bytes[15] = 0x54; // T
    expect(readPngHeader(bytes)).toEqual({ type: 'not_png' });
  });

  it.each([
    ['an unknown colour type', 25, 5],
    ['a bit depth the colour type does not allow', 24, 4],
  ])('rejects %s', (_label, offset, value) => {
    const bytes = png({ width: 2, height: 2, channels: 3 }).slice();
    bytes[offset] = value;
    expect(readPngHeader(bytes)).toEqual({ type: 'not_png' });
  });
});
