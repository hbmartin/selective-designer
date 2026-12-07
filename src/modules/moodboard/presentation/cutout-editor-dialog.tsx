import { useMutation, useQueryClient } from '@tanstack/react-query';
import { EraserIcon, PaintbrushIcon } from 'lucide-react';
import {
  type PointerEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

import { Button } from '@/platform/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/platform/components/ui/dialog';
import { uploadFileToRoute } from '@/platform/components/upload/upload-file';

import { type ItemId, toObjectKey } from '@/modules/kernel/domain/ids';

import { canvasToPngFile, loadImage } from './image-tools';
import {
  type CutoutEditor,
  type CutoutSession,
  cutoutTriggerId,
} from './use-cutout-editor';
import { moodboardQueries } from './wired-queries';
import type { ItemView } from '../application/use-cases/item-view';

const MAX_EDGE = 2048;
type Mode = 'erase' | 'restore';

type Editor = {
  photo: HTMLImageElement;
  mask: HTMLCanvasElement;
  /** Reused for every redraw; a stroke redraws on each pointer move. */
  scratch: HTMLCanvasElement;
  width: number;
  height: number;
};

type Point = { x: number; y: number };

/** Free a canvas's pixel buffer now rather than at the next collection. */
const releaseCanvas = (canvas: HTMLCanvasElement) => {
  canvas.width = 0;
  canvas.height = 0;
};

/** Opens `editor` on `item`; `children` is the button to render. */
export const CutoutEditorTrigger = (props: {
  editor: CutoutEditor;
  item: ItemView;
  children: ReactElement;
}) => (
  <DialogTrigger
    handle={props.editor.handle}
    id={cutoutTriggerId(props.item.id)}
    onClick={() => props.editor.start(props.item)}
    render={props.children}
  />
);

/**
 * Erase/restore brush over an item's cut-out. The mask lives in an offscreen
 * canvas (alpha = kept pixels); saving uploads a new cut-out and mask, which
 * the server stores as a new item version.
 *
 * On close, focus returns to the item's trigger, or to `fallbackFocus` when a
 * refresh has removed the trigger.
 */
export const CutoutEditorDialog = (props: {
  editor: CutoutEditor;
  fallbackFocus?: (itemId: ItemId) => HTMLElement | null | undefined;
}) => {
  const { t } = useTranslation(['moodboard']);
  const queryClient = useQueryClient();
  const { open, session } = props.editor;
  const [mode, setMode] = useState<Mode>('erase');
  const [brush, setBrush] = useState(40);
  // The session being saved: another can open while an earlier save runs.
  const [savingSession, setSavingSession] = useState<CutoutSession | null>(
    null
  );
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const activePointer = useRef<number | null>(null);
  const lastPointRef = useRef<Point | null>(null);

  const correct = useMutation({
    ...moodboardQueries.correctCutout(),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: moodboardQueries.all() }),
  });

  const redraw = useCallback(() => {
    const editor = editorRef.current;
    const canvas = canvasRef.current;
    if (!editor || !canvas) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, editor.width, editor.height);
    context.globalAlpha = 0.25;
    context.drawImage(editor.photo, 0, 0, editor.width, editor.height);
    context.globalAlpha = 1;
    const layerContext = editor.scratch.getContext('2d');
    if (!layerContext) return;
    layerContext.globalCompositeOperation = 'source-over';
    layerContext.clearRect(0, 0, editor.width, editor.height);
    layerContext.drawImage(editor.photo, 0, 0, editor.width, editor.height);
    layerContext.globalCompositeOperation = 'destination-in';
    layerContext.drawImage(editor.mask, 0, 0);
    context.drawImage(editor.scratch, 0, 0);
  }, []);

  useEffect(() => {
    if (!open || !session) return;
    let cancelled = false;
    (async () => {
      const photo = await loadImage(session.photoUrl);
      const scale = Math.min(
        1,
        MAX_EDGE / Math.max(photo.naturalWidth, photo.naturalHeight)
      );
      const width = Math.round(photo.naturalWidth * scale);
      const height = Math.round(photo.naturalHeight * scale);
      const mask = document.createElement('canvas');
      mask.width = width;
      mask.height = height;
      const maskContext = mask.getContext('2d');
      if (!maskContext) return;
      if (session.cutoutUrl) {
        const cutout = await loadImage(session.cutoutUrl);
        maskContext.drawImage(cutout, 0, 0, width, height);
      } else {
        maskContext.fillStyle = 'white';
        maskContext.fillRect(0, 0, width, height);
      }
      if (cancelled || !canvasRef.current) {
        releaseCanvas(mask);
        return;
      }
      const scratch = document.createElement('canvas');
      scratch.width = width;
      scratch.height = height;
      canvasRef.current.width = width;
      canvasRef.current.height = height;
      editorRef.current = { photo, mask, scratch, width, height };
      redraw();
    })().catch(() => toast.error(t('moodboard:cutout.error')));
    return () => {
      cancelled = true;
      activePointer.current = null;
      lastPointRef.current = null;
      // Up to two 2048 px canvases: do not keep them after the dialog closes.
      const editor = editorRef.current;
      editorRef.current = null;
      if (editor) {
        releaseCanvas(editor.mask);
        releaseCanvas(editor.scratch);
      }
    };
  }, [open, session, redraw, t]);

  const endStroke = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerId !== activePointer.current) return;
    activePointer.current = null;
    lastPointRef.current = null;
  };

  const paint = (event: PointerEvent<HTMLCanvasElement>) => {
    const editor = editorRef.current;
    const canvas = canvasRef.current;
    if (!editor || !canvas || activePointer.current !== event.pointerId) return;
    const rect = canvas.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * editor.width;
    const y = ((event.clientY - rect.top) / rect.height) * editor.height;
    const radius = (brush / rect.width) * editor.width;
    const context = editor.mask.getContext('2d');
    if (!context) return;
    context.globalCompositeOperation =
      mode === 'erase' ? 'destination-out' : 'source-over';
    context.fillStyle = 'white';
    context.strokeStyle = 'white';
    // Pointer events arrive far apart during a fast stroke. Join each to the
    // previous one so the stroke is a line, not a row of separate dots.
    const from = lastPointRef.current;
    if (from) {
      context.lineWidth = radius * 2;
      context.lineCap = 'round';
      context.lineJoin = 'round';
      context.beginPath();
      context.moveTo(from.x, from.y);
      context.lineTo(x, y);
      context.stroke();
    }
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fill();
    lastPointRef.current = { x, y };
    redraw();
  };

  const save = async () => {
    const editor = editorRef.current;
    if (!editor || !session) return;
    setSavingSession(session);
    try {
      const cutout = document.createElement('canvas');
      cutout.width = editor.width;
      cutout.height = editor.height;
      const context = cutout.getContext('2d');
      if (!context) throw new Error('no context');
      context.drawImage(editor.photo, 0, 0, editor.width, editor.height);
      context.globalCompositeOperation = 'destination-in';
      context.drawImage(editor.mask, 0, 0);
      const [cutoutFile, maskFile] = await Promise.all([
        canvasToPngFile(cutout, 'cutout.png'),
        canvasToPngFile(editor.mask, 'mask.png'),
      ]);
      const [cutoutKey, maskKey] = await Promise.all([
        uploadFileToRoute({ file: cutoutFile, route: 'item_cutout' }),
        uploadFileToRoute({ file: maskFile, route: 'item_mask' }),
      ]);
      const parsedCutout = toObjectKey(cutoutKey);
      const parsedMask = toObjectKey(maskKey);
      if (parsedCutout.isError() || parsedMask.isError())
        throw new Error('bad key');
      await correct.mutateAsync({
        itemId: session.itemId,
        cutoutKey: parsedCutout.get(),
        maskKey: parsedMask.get(),
      });
      toast.success(t('moodboard:cutout.saved'));
      props.editor.close(session);
    } catch {
      // The editor stays open with its strokes, so the save can be retried.
      toast.error(t('moodboard:cutout.error'));
    } finally {
      setSavingSession((current) => (current === session ? null : current));
    }
  };

  return (
    // Controlled: a trigger opens the editor through its own click handler,
    // which records the item it is for.
    <Dialog
      handle={props.editor.handle}
      open={open}
      triggerId={session && cutoutTriggerId(session.itemId)}
      onOpenChange={(isOpen: boolean) => {
        if (!isOpen) props.editor.close();
      }}
    >
      <DialogContent
        className="sm:max-w-3xl"
        finalFocus={() =>
          (session &&
            (document.getElementById(cutoutTriggerId(session.itemId)) ??
              props.fallbackFocus?.(session.itemId))) ??
          true
        }
      >
        <DialogHeader>
          <DialogTitle>{t('moodboard:cutout.title')}</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={mode === 'erase' ? 'secondary' : 'ghost'}
              aria-pressed={mode === 'erase'}
              onClick={() => setMode('erase')}
            >
              <EraserIcon />
              {t('moodboard:cutout.erase')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={mode === 'restore' ? 'secondary' : 'ghost'}
              aria-pressed={mode === 'restore'}
              onClick={() => setMode('restore')}
            >
              <PaintbrushIcon />
              {t('moodboard:cutout.restore')}
            </Button>
            <label className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
              {t('moodboard:cutout.brushSize')}
              <input
                type="range"
                min={5}
                max={120}
                value={brush}
                onChange={(event) => setBrush(Number(event.target.value))}
              />
            </label>
          </div>
          <div className="overflow-hidden rounded-md border bg-transparency-grid">
            <canvas
              ref={canvasRef}
              data-testid="cutout-editor-canvas"
              className="block h-auto w-full cursor-crosshair touch-none"
              onPointerDown={(event) => {
                if (event.pointerType === 'mouse' && event.button !== 0) return;
                if (activePointer.current !== null) return;
                activePointer.current = event.pointerId;
                lastPointRef.current = null;
                event.currentTarget.setPointerCapture(event.pointerId);
                paint(event);
              }}
              onPointerMove={paint}
              onPointerUp={endStroke}
              // A call, a system gesture or a lost capture ends the stroke
              // without a pointer-up; without these the brush stays down.
              onPointerCancel={endStroke}
              onLostPointerCapture={endStroke}
            />
          </div>
        </DialogBody>
        <DialogFooter>
          <Button
            className="w-full"
            focusableWhenDisabled
            loading={session !== null && savingSession === session}
            onClick={save}
          >
            {t('moodboard:cutout.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
