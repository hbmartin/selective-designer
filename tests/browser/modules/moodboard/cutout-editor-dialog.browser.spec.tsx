import { queryOptions, useQuery } from '@tanstack/react-query';
import { page, render, setupUser } from '@tests/utils';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('@/modules/moodboard/presentation/wired-queries', () => ({
  moodboardQueries: {
    all: () => ['moodboard-test'] as const,
    correctCutout: () => ({ mutationFn: vi.fn() }),
  },
}));

import type { ItemView } from '@/modules/moodboard';
import {
  CutoutEditorDialog,
  CutoutEditorTrigger,
} from '@/modules/moodboard/presentation/cutout-editor-dialog';
import { useCutoutEditor } from '@/modules/moodboard/presentation/use-cutout-editor';

/** A solid 200 x 200 photo: every kept pixel is opaque. */
const photoUrl = () => {
  const canvas = document.createElement('canvas');
  canvas.width = 200;
  canvas.height = 200;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('no 2d context');
  context.fillStyle = 'rgb(200, 40, 40)';
  context.fillRect(0, 0, 200, 200);
  return canvas.toDataURL('image/png');
};

const item = {
  id: 'item-1',
  photoUrl: photoUrl(),
  cutoutUrl: null,
  currentVersion: { cutoutStatus: 'ready' },
} as unknown as ItemView;

const Editor = () => {
  const options = queryOptions({
    queryKey: ['moodboard-test'],
    queryFn: async () => [item],
    initialData: [item],
  });
  const { data } = useQuery(options);
  const editor = useCutoutEditor(options.queryKey, data);
  return (
    <>
      <CutoutEditorTrigger editor={editor} itemId={item.id}>
        <button type="button">Edit cut-out</button>
      </CutoutEditorTrigger>
      <CutoutEditorDialog editor={editor} />
    </>
  );
};

const open = async () => {
  const user = setupUser();
  render(<Editor />);
  await user.click(page.getByRole('button', { name: 'Edit cut-out' }));
  await expect
    .poll(
      () =>
        document.querySelector<HTMLCanvasElement>(
          '[data-testid="cutout-editor-canvas"]'
        )?.width
    )
    .toBe(200);
  const canvas = document.querySelector<HTMLCanvasElement>(
    '[data-testid="cutout-editor-canvas"]'
  );
  if (!canvas) throw new Error('canvas missing');

  /** A pointer event at a point of the photo, in photo pixels. */
  const pointer = (type: string, x: number, y: number, pointerId = 1) => {
    const rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId,
        pointerType: 'mouse',
        button: 0,
        clientX: rect.left + (x / 200) * rect.width,
        clientY: rect.top + (y / 200) * rect.height,
      })
    );
  };
  /** Opacity of the shown cut-out at a photo pixel: 255 kept, ~64 erased. */
  const alphaAt = (x: number, y: number) =>
    canvas.getContext('2d')?.getImageData(x, y, 1, 1).data[3] ?? -1;
  return { canvas, pointer, alphaAt };
};

beforeEach(() => {
  // A synthetic pointer is not one the browser can capture.
  vi.spyOn(HTMLCanvasElement.prototype, 'setPointerCapture').mockImplementation(
    () => {}
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('erases a continuous line between two pointer positions that are far apart', async () => {
  const { pointer, alphaAt } = await open();
  expect(alphaAt(100, 100)).toBe(255);

  // A fast stroke: the browser reports only its two ends.
  pointer('pointerdown', 20, 100);
  pointer('pointermove', 180, 100);
  pointer('pointerup', 180, 100);

  // The middle of the stroke is erased, not only a dot at each end.
  for (const x of [20, 60, 100, 140, 180]) {
    expect(alphaAt(x, 100)).toBeLessThan(100);
  }
  // Away from the stroke nothing changed.
  expect(alphaAt(100, 20)).toBe(255);
});

test('starts a new stroke from where it begins, not from the end of the last one', async () => {
  const { pointer, alphaAt } = await open();

  pointer('pointerdown', 20, 20);
  pointer('pointerup', 20, 20);
  pointer('pointerdown', 180, 180);
  pointer('pointerup', 180, 180);

  expect(alphaAt(20, 20)).toBeLessThan(100);
  expect(alphaAt(180, 180)).toBeLessThan(100);
  // No line joining the two clicks.
  expect(alphaAt(100, 100)).toBe(255);
});

test.each(['pointercancel', 'lostpointercapture'])(
  'stops erasing after %s',
  async (ending) => {
    const { pointer, alphaAt } = await open();

    pointer('pointerdown', 20, 20);
    pointer(ending, 20, 20);
    // The pointer keeps moving with nothing held.
    pointer('pointermove', 100, 100);
    pointer('pointermove', 180, 180);

    expect(alphaAt(20, 20)).toBeLessThan(100);
    expect(alphaAt(100, 100)).toBe(255);
    expect(alphaAt(180, 180)).toBe(255);
  }
);

test('a second pointer cannot paint or end the first stroke', async () => {
  const { pointer, alphaAt } = await open();
  pointer('pointerdown', 20, 100);
  pointer('pointerdown', 180, 180, 2);
  pointer('pointermove', 180, 180, 2);
  pointer('pointerup', 180, 180, 2);
  pointer('pointermove', 180, 100);
  pointer('pointerup', 180, 100);

  expect(alphaAt(100, 100)).toBeLessThan(100);
  expect(alphaAt(180, 180)).toBe(255);
});
