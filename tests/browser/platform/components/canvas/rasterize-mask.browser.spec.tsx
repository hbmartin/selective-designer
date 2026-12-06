import { expect, it } from 'vitest';

import { rasterizeMask } from '@/platform/components/canvas';

it('paints a single-click brush dot in the exported PNG', async () => {
  const mask = await rasterizeMask(
    [{ kind: 'stroke', points: [0.5, 0.5], widthFraction: 0.25 }],
    { width: 32, height: 32 }
  );
  if (!mask) throw new Error('No brush mask');
  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 32;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No canvas context');
  const bitmap = await createImageBitmap(mask.blob);
  context.drawImage(bitmap, 0, 0);
  bitmap.close();

  expect(context.getImageData(16, 16, 1, 1).data[0]).toBe(255);
  expect(context.getImageData(0, 0, 1, 1).data[0]).toBe(0);
});
