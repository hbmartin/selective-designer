import { expect, test } from '@tests/e2e/utils';

test('a single-click brush stroke paints the exported PNG', async ({
  page,
}) => {
  await page.to('/login');
  const pixels = await page.evaluate(async () => {
    const modulePath = '/src/platform/components/canvas/rasterize-mask.ts';
    const { rasterizeMask } = (await import(
      modulePath
    )) as typeof import('@/platform/components/canvas/rasterize-mask');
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
    return [
      context.getImageData(16, 16, 1, 1).data[0],
      context.getImageData(0, 0, 1, 1).data[0],
    ];
  });
  expect(pixels).toEqual([255, 0]);
});
