import { createFakeObjectStorage } from '@tests/support/fake-kernel-ports';
import { okValue } from '@tests/support/result';
import { decode, encode } from 'fast-png';
import { crc32 } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';

import { toObjectKey } from '@/modules/kernel/domain/ids';
import { unwrapParseResult } from '@/modules/kernel/testing';
import {
  createPngMaskCompositor,
  MAX_MASK_PIXELS,
  toBinaryMask,
} from '@/modules/rendering/testing';

const key = (value: string) => unwrapParseResult(toObjectKey(value));

/** JPEG magic bytes followed by padding. */
const jpegLike = () => {
  const bytes = new Uint8Array(68);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  return bytes;
};

const bitsOf = (bytes: Uint8Array) => [...toBinaryMask(decode(bytes)).bits];

describe('toBinaryMask', () => {
  it('unpacks 1-bit grayscale, whose rows are padded to a whole byte', () => {
    // 10 px wide: each row is two bytes, the last six bits unused.
    const png = encode({
      width: 10,
      height: 2,
      data: Uint8Array.of(0b1010_1010, 0b1100_0000, 0b0000_0000, 0b0100_0000),
      channels: 1,
      depth: 1,
    });

    expect(bitsOf(png)).toEqual([
      1, 0, 1, 0, 1, 0, 1, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
    ]);
  });

  it.each([
    [2, [0b00_01_10_11], [0, 0, 1, 1]],
    [4, [0b0000_0111, 0b1000_1111], [0, 0, 1, 1]],
  ] as const)('unpacks %i-bit grayscale', (depth, data, expected) => {
    const png = encode({
      width: 4,
      height: 1,
      data: Uint8Array.from(data),
      channels: 1,
      depth,
    });

    expect(bitsOf(png)).toEqual(expected);
  });

  it('leaves a transparent bright packed grayscale sample unselected', () => {
    const png = encode({
      width: 4,
      height: 1,
      data: Uint8Array.of(0b00_01_10_11),
      channels: 1,
      depth: 2,
    });
    // The encoder only emits transparency for palettes. Add a grayscale
    // tRNS chunk with a two-byte sample and CRC after the IHDR.
    const transparency = Buffer.alloc(14);
    transparency.writeUInt32BE(2);
    transparency.write('tRNS', 4);
    transparency.writeUInt16BE(3, 8);
    transparency.writeUInt32BE(crc32(transparency.subarray(4, 10)), 10);
    const withTransparency = Buffer.concat([
      png.subarray(0, 33),
      transparency,
      png.subarray(33),
    ]);
    expect(bitsOf(withTransparency)).toEqual([0, 0, 1, 0]);
  });

  it('reads palette indexes through the palette, not as brightness', () => {
    // Index 0 is white, index 1 is black: the opposite of the raw values.
    const png = encode({
      width: 2,
      height: 2,
      data: Uint8Array.of(0, 1, 1, 0),
      channels: 1,
      depth: 8,
      palette: [
        [255, 255, 255],
        [0, 0, 0],
      ],
    });

    expect(bitsOf(png)).toEqual([1, 0, 0, 1]);
  });

  it('reads a packed 1-bit palette and treats transparent entries as off', () => {
    const png = encode({
      width: 3,
      height: 1,
      data: Uint8Array.of(0b0110_0000),
      channels: 1,
      depth: 1,
      palette: [
        [255, 255, 255, 0],
        [255, 255, 255, 255],
      ],
    });

    expect(bitsOf(png)).toEqual([0, 1, 1]);
  });

  it('thresholds 16-bit samples at half of their own range', () => {
    const png = encode({
      width: 3,
      height: 1,
      data: Uint16Array.of(0, 32_767, 32_768),
      channels: 1,
      depth: 16,
    });

    expect(bitsOf(png)).toEqual([0, 0, 1]);
  });

  it('keeps reading 8-bit gray, RGB and RGBA', () => {
    expect(
      bitsOf(
        encode({
          width: 2,
          height: 1,
          data: Uint8Array.of(255, 0),
          channels: 1,
          depth: 8,
        })
      )
    ).toEqual([1, 0]);
    expect(
      bitsOf(
        encode({
          width: 2,
          height: 1,
          data: Uint8Array.of(0, 200, 0, 10, 10, 10),
          channels: 3,
          depth: 8,
        })
      )
    ).toEqual([1, 0]);
    expect(
      bitsOf(
        encode({
          width: 2,
          height: 1,
          data: Uint8Array.of(255, 255, 255, 255, 255, 255, 255, 0),
          channels: 4,
          depth: 8,
        })
      )
    ).toEqual([1, 0]);
  });
});

describe('PNG mask compositor', () => {
  const setup = () => {
    const storage = createFakeObjectStorage();
    const compositor = createPngMaskCompositor({
      objectStorage: storage.storage,
    });
    const put = (objectKey: string, body: Uint8Array) =>
      storage.storage.putObject({
        objectKey,
        body,
        contentType: 'image/png',
      });
    return { storage, compositor, put };
  };

  const compose = (
    compositor: ReturnType<typeof setup>['compositor'],
    maskKey: string
  ) =>
    compositor.composeEditMask({
      objectKey: key('edit-masks/out.png'),
      size: { width: 4, height: 4 },
      shapes: [{ kind: 'region', maskKey: key(maskKey) }],
    });

  it('refuses a mask whose header claims too many pixels, without decoding it', async () => {
    const { compositor, put } = setup();
    // A tiny file that claims 60,000 x 60,000 pixels.
    const bomb = encode({
      width: 1,
      height: 1,
      data: Uint8Array.of(255),
      channels: 1,
      depth: 8,
    }).slice();
    const view = new DataView(bomb.buffer);
    view.setUint32(16, 60_000);
    view.setUint32(20, 60_000);
    expect(60_000 * 60_000).toBeGreaterThan(MAX_MASK_PIXELS);
    // A working image is at most 2048 px on its long edge; the limit must
    // leave real masks alone.
    expect(2048 * 2048).toBeLessThan(MAX_MASK_PIXELS);
    await put('region-masks/bomb.png', bomb);

    const result = await compose(compositor, 'region-masks/bomb.png');

    expect(result.isError() && result.getError().code).toBe('MASK_TOO_LARGE');
  });

  it.each([
    ['a JPEG', jpegLike()],
    ['an empty object', new Uint8Array()],
  ])('refuses %s as a mask', async (_label, bytes) => {
    const { compositor, put } = setup();
    await put('region-masks/not-png.png', bytes);

    const result = await compose(compositor, 'region-masks/not-png.png');

    expect(result.isError() && result.getError().code).toBe(
      'MASK_DECODE_FAILED'
    );
  });

  it('reports a truncated PNG as a decode failure', async () => {
    const { compositor, put } = setup();
    const whole = encode({
      width: 4,
      height: 4,
      data: new Uint8Array(16).fill(255),
      channels: 1,
      depth: 8,
    });
    await put('region-masks/cut.png', whole.slice(0, 40));

    const result = await compose(compositor, 'region-masks/cut.png');

    expect(result.isError() && result.getError().code).toBe(
      'MASK_DECODE_FAILED'
    );
  });

  it('composes a 1-bit mask into the edit mask', async () => {
    const { compositor, put, storage } = setup();
    // Left half on, right half off, at 4x4.
    await put(
      'region-masks/one-bit.png',
      encode({
        width: 4,
        height: 4,
        data: Uint8Array.of(0b1100_0000, 0b1100_0000, 0b1100_0000, 0b1100_0000),
        channels: 1,
        depth: 1,
      })
    );

    okValue(
      await compositor.composeEditMask({
        objectKey: key('edit-masks/out.png'),
        // Large enough that the 6 px dilation does not fill the whole image.
        size: { width: 40, height: 40 },
        shapes: [{ kind: 'region', maskKey: key('region-masks/one-bit.png') }],
      })
    );

    const out = decode(storage.objects.get('edit-masks/out.png')!.bytes);
    const at = (x: number, y: number) => out.data[y * 40 + x];
    expect(at(2, 20)).toBe(255);
    // 20 px is the edge; dilation reaches 6 px past it and no further.
    expect(at(25, 20)).toBe(255);
    expect(at(30, 20)).toBe(0);
  });

  it('checks for an existing model mask without downloading it', async () => {
    const { compositor, put, storage } = setup();
    await put(
      'model-masks/ready.png',
      encode({
        width: 1,
        height: 1,
        data: Uint8Array.of(255),
        channels: 1,
        depth: 8,
      })
    );
    const download = vi.spyOn(storage.storage, 'getObjectBytes');

    expect(
      okValue(
        await compositor.maskForModel({
          objectKey: key('model-masks/ready.png'),
          editMaskKey: key('edit-masks/unused.png'),
          polarity: 'white_edits',
        })
      )
    ).toEqual({
      type: 'model_mask_ready',
      objectKey: 'model-masks/ready.png',
    });
    expect(download).not.toHaveBeenCalled();
  });
});
