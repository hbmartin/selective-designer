import type Konva from 'konva';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';

import type { MaskShape } from '@/platform/components/canvas';

import type { EditSet } from '@/modules/rendering/domain/edit-set';
import {
  EditorCanvas,
  type EditorCanvasProps,
} from '@/modules/rendering/presentation/editor/editor-canvas';
import type {
  EditorItem,
  EditorRegion,
} from '@/modules/rendering/presentation/editor/editor-types';

/** A real, decodable image without a network request. */
const pngDataUrl = (color: string) => {
  const canvas = document.createElement('canvas');
  canvas.width = 8;
  canvas.height = 8;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('no 2d context');
  context.fillStyle = color;
  context.fillRect(0, 0, 8, 8);
  return canvas.toDataURL('image/png');
};

// The canvas is 400 x 200 CSS pixels showing a 400 x 200 image: scale 1.
const SIZE = { width: 400, height: 200 };

const chair: EditorItem = {
  id: 'chair',
  name: 'Chair',
  kind: 'product',
  category: 'Seating',
  imageUrl: pngDataUrl('teal'),
  imageSize: { width: 8, height: 8 },
  ready: true,
};

const door: EditorRegion = {
  id: 'door',
  label: 'Front door',
  box: { x: 0.1, y: 0.1, width: 0.3, height: 0.5 },
  isSuggestion: false,
};

const placementSet: EditSet = {
  prompt: '',
  edits: [
    {
      kind: 'placement',
      id: 'e1',
      itemId: 'chair',
      box: { x: 0.25, y: 0.25, width: 0.25, height: 0.5 },
      rotationDeg: 0,
      note: '',
    },
  ],
};

/** Points to two decimals: the canvas border makes the scale just under 1. */
const rounded = (points: readonly number[]) =>
  points.map((value) => Math.round(value * 100) / 100);

const setup = async (overrides: Partial<EditorCanvasProps> = {}) => {
  const handlers = {
    onSelectEdit: vi.fn(),
    onPlacementChange: vi.fn(),
    onDropItem: vi.fn(),
    onClickPoint: vi.fn(),
    onLasso: vi.fn<(points: number[]) => void>(),
    onBrushStroke: vi.fn<(stroke: MaskShape) => void>(),
  };
  const props: EditorCanvasProps = {
    source: { url: pngDataUrl('gray'), ...SIZE },
    editSet: { edits: [], prompt: '' },
    items: new Map([[chair.id, chair]]),
    regions: new Map([[door.id, door]]),
    selectedEditId: null,
    highlightRegionId: null,
    tool: 'select',
    brushWidth: 0.05,
    brushStrokes: [],
    labels: { canvas: 'Editor', loading: 'Loading', failed: 'Failed' },
    ...handlers,
    ...overrides,
  };
  const screen = await render(
    <div style={{ width: SIZE.width }}>
      <EditorCanvas {...props} />
    </div>
  );
  const container = screen.container.querySelector<HTMLElement>(
    '[data-testid="editor-canvas"]'
  );
  if (!container) throw new Error('editor canvas missing');
  await expect
    .poll(() => container.querySelector('.konvajs-content'))
    .not.toBeNull();
  const content = container.querySelector<HTMLElement>('.konvajs-content');
  if (!content) throw new Error('stage missing');
  // The copy of Konva that react-konva draws with registers itself on window.
  const registry = (globalThis as unknown as { Konva?: typeof Konva }).Konva;
  const stage = registry?.stages.find((entry) => entry.content === content);
  if (!stage) throw new Error('konva stage missing');

  /** A mouse event at a point of the canvas, in canvas pixels. */
  const mouse = (
    type: 'mousedown' | 'mousemove' | 'mouseup',
    x: number,
    y: number,
    {
      target = content,
      buttons = type === 'mouseup' ? 0 : 1,
    }: {
      target?: EventTarget;
      /** Buttons held during the event: 1 while dragging, 0 otherwise. */
      buttons?: number;
    } = {}
  ) => {
    const rect = content.getBoundingClientRect();
    target.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons,
        clientX: rect.left + x,
        clientY: rect.top + y,
      })
    );
  };
  return { ...handlers, screen, container, content, stage, mouse };
};

afterEach(() => {
  document.documentElement.classList.remove('dark');
  document.documentElement.style.removeProperty('--background');
  document.documentElement.style.removeProperty('--foreground');
});

describe('editor canvas', () => {
  it('shows resize handles on a selected placement whose image loads after it was selected', async () => {
    // The placement is already selected when the canvas mounts; its image
    // finishes loading afterwards.
    const { stage } = await setup({
      editSet: placementSet,
      selectedEditId: 'e1',
    });

    await expect
      .poll(() => stage.findOne<Konva.Transformer>('Transformer')?.nodes())
      .toHaveLength(1);
  });

  it('ends a brush stroke when the button is released outside the canvas', async () => {
    const { mouse, onBrushStroke, stage } = await setup({ tool: 'brush' });

    mouse('mousedown', 40, 40);
    mouse('mousemove', 80, 60);
    await expect
      .poll(() => stage.find<Konva.Line>('Line').length)
      .toBeGreaterThan(0);
    // Released over the page, not the canvas.
    mouse('mouseup', -50, -50, { target: document.body });
    await expect.poll(() => onBrushStroke.mock.calls.length).toBe(1);
    // The pointer comes back with no button held.
    mouse('mousemove', 120, 90, { buttons: 0 });
    mouse('mousemove', 160, 120, { buttons: 0 });

    expect(onBrushStroke).toHaveBeenCalledTimes(1);
    const stroke = onBrushStroke.mock.calls[0]![0];
    expect(stroke).toMatchObject({ kind: 'stroke', widthFraction: 0.05 });
    expect(rounded(stroke.points)).toEqual([0.1, 0.2, 0.2, 0.3]);
  });

  it('ends a stroke when the mouse returns with no button held', async () => {
    // Released outside the browser window: no release event arrives at all.
    const { mouse, onBrushStroke } = await setup({ tool: 'brush' });

    mouse('mousedown', 40, 40);
    mouse('mousemove', 80, 60);
    mouse('mousemove', 120, 90, { buttons: 0 });
    mouse('mousemove', 160, 120, { buttons: 0 });

    expect(onBrushStroke).toHaveBeenCalledTimes(1);
    expect(rounded(onBrushStroke.mock.calls[0]![0].points)).toEqual([
      0.1, 0.2, 0.2, 0.3,
    ]);
  });

  it('paints a dot for a single click with the brush', async () => {
    const { mouse, onBrushStroke } = await setup({ tool: 'brush' });

    mouse('mousedown', 100, 50);
    mouse('mouseup', 100, 50);

    expect(onBrushStroke).toHaveBeenCalledTimes(1);
    expect(rounded(onBrushStroke.mock.calls[0]![0].points)).toEqual([
      0.25, 0.25,
    ]);
  });

  it.each(['brush', 'lasso'] as const)(
    'pauses %s drawing while another manual selection is pending',
    async (tool) => {
      const { mouse, container, onBrushStroke, onLasso } = await setup({
        tool,
        manualDrawingDisabled: true,
      });

      mouse('mousedown', 40, 40);
      mouse('mousemove', 120, 40);
      mouse('mousemove', 120, 120);
      mouse('mouseup', 120, 120);

      expect(onBrushStroke).not.toHaveBeenCalled();
      expect(onLasso).not.toHaveBeenCalled();
      expect(getComputedStyle(container).touchAction).toBe('auto');
    }
  );

  it('needs three points for a lasso, and keeps the image visible while drawing one', async () => {
    const { mouse, onLasso, stage } = await setup({ tool: 'lasso' });

    mouse('mousedown', 40, 40);
    mouse('mouseup', 40, 40);
    expect(onLasso).not.toHaveBeenCalled();

    mouse('mousedown', 40, 40);
    mouse('mousemove', 120, 40);
    mouse('mousemove', 120, 120);
    await expect
      .poll(() => stage.find<Konva.Line>('Line').length)
      .toBeGreaterThan(0);
    const filled = stage
      .find<Konva.Line>('Line')
      .filter((line) => line.closed() && line.fillEnabled());
    expect(filled.length).toBeGreaterThan(0);
    for (const line of filled) expect(line.opacity()).toBeLessThan(0.5);

    mouse('mouseup', 120, 120);
    expect(onLasso).toHaveBeenCalledTimes(1);
    expect(rounded(onLasso.mock.calls[0]![0])).toEqual([
      0.1, 0.2, 0.3, 0.2, 0.3, 0.6,
    ]);
  });

  it.each([
    ['select', false],
    ['click', true],
    ['lasso', true],
    ['brush', true],
  ] as const)(
    'with the %s tool, touch drawing does not scroll the page: %s',
    async (tool, blocksScrolling) => {
      const { container } = await setup({ tool });

      expect(getComputedStyle(container).touchAction).toBe(
        blocksScrolling ? 'none' : 'auto'
      );
    }
  );

  it('labels a marked region on a solid tag in both themes', async () => {
    const root = document.documentElement;
    root.style.setProperty('--background', 'rgb(250, 250, 250)');
    root.style.setProperty('--foreground', 'rgb(20, 20, 20)');
    const { stage } = await setup({
      editSet: {
        prompt: '',
        edits: [{ kind: 'removal', id: 'e1', regionId: 'door', note: '' }],
      },
    });
    const label = () => ({
      text: stage.findOne<Konva.Text>('Text')?.fill(),
      tag: stage.findOne<Konva.Tag>('Tag')?.fill(),
    });

    await expect.poll(label).toEqual({
      text: 'rgb(250, 250, 250)',
      tag: 'rgb(20, 20, 20)',
    });
    expect(stage.findOne<Konva.Text>('Text')?.text()).toBe('Front door');

    // Switching theme swaps the tokens; the canvas must follow.
    root.style.setProperty('--background', 'rgb(10, 10, 10)');
    root.style.setProperty('--foreground', 'rgb(240, 240, 240)');
    root.classList.add('dark');

    await expect.poll(label).toEqual({
      text: 'rgb(10, 10, 10)',
      tag: 'rgb(240, 240, 240)',
    });
  });
});

it('ignores straight and repeated samples and immediately accepts a drawable lasso', async () => {
  const { mouse, onLasso } = await setup({ tool: 'lasso' });
  const draw = ([first, ...rest]: [number, number][]) => {
    if (!first) throw new Error('No start point');
    mouse('mousedown', ...first);
    for (const point of rest) mouse('mousemove', ...point);
    mouse('mouseup', ...(rest.at(-1) ?? first));
  };
  draw([
    [30, 60],
    [60, 60],
    [90, 60],
  ]);
  draw([
    [30, 60],
    [30, 90],
    [30, 120],
  ]);
  draw([
    [30, 60],
    [60, 90],
    [90, 120],
  ]);
  draw([
    [30, 60],
    [30, 60],
    [60, 90],
  ]);
  expect(onLasso).not.toHaveBeenCalled();
  draw([
    [30, 30],
    [90, 90],
    [30, 90],
    [90, 30],
  ]);
  expect(onLasso).toHaveBeenCalledTimes(1);
});
