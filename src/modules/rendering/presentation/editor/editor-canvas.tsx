import type Konva from 'konva';
import {
  type DragEvent,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import {
  Circle,
  Group,
  Image as KonvaImage,
  Label,
  Layer,
  Line,
  Rect,
  Stage,
  Tag,
  Text,
  Transformer,
} from 'react-konva';

import { cn } from '@/platform/lib/tailwind/utils';

import {
  hasPolygonArea,
  isBrushDot,
  type MaskShape,
  useCanvasColors,
  useContainerWidth,
  useHtmlImage,
} from '@/platform/components/canvas';

import {
  type EditorItem,
  type EditorRegion,
  type EditorTool,
  type FractionalPoint,
  ITEM_DRAG_TYPE,
} from './editor-types';
import type { Edit, EditSet, FractionalBox } from '../../domain/edit-set';

export type EditorCanvasProps = {
  source: { url: string; width: number; height: number };
  editSet: EditSet;
  items: ReadonlyMap<string, EditorItem>;
  regions: ReadonlyMap<string, EditorRegion>;
  selectedEditId: string | null;
  highlightRegionId: string | null;
  tool: EditorTool;
  brushWidth: number;
  brushStrokes: readonly MaskShape[];
  manualDrawingDisabled?: boolean;
  pendingLasso?: readonly number[] | null;
  labels: { canvas: string; loading: string; failed: string };
  onSelectEdit: (editId: string | null) => void;
  onPlacementChange: (
    editId: string,
    box: FractionalBox,
    rotationDeg: number
  ) => void;
  onDropItem: (itemId: string, point: FractionalPoint) => void;
  onClickPoint: (point: FractionalPoint) => void;
  onLasso: (points: number[]) => void;
  onBrushStroke: (stroke: MaskShape) => void;
};

const BrushPreview = (props: {
  points: number[];
  width: number;
  color: string;
}) => {
  if (isBrushDot(props.points)) {
    return (
      <Circle
        x={props.points[0]}
        y={props.points[1]}
        radius={props.width / 2}
        fill={props.color}
        opacity={0.5}
      />
    );
  }
  return (
    <Line
      points={props.points}
      stroke={props.color}
      opacity={0.5}
      strokeWidth={props.width}
      lineCap="round"
      lineJoin="round"
    />
  );
};

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

type Placement = Extract<Edit, { kind: 'placement' }>;

const PlacementNode = (props: {
  edit: Placement;
  item: EditorItem | undefined;
  size: { width: number; height: number };
  draggable: boolean;
  onSelect: () => void;
  onChange: (box: FractionalBox, rotationDeg: number) => void;
  register: (id: string, node: Konva.Image | null) => void;
}) => {
  const image = useHtmlImage(props.item?.imageUrl ?? null);
  const { edit, size, register } = props;
  // Stable, so React calls it when the node appears or goes, not every render.
  const attach = useCallback(
    (node: Konva.Image | null) => register(edit.id, node),
    [register, edit.id]
  );
  const width = edit.box.width * size.width;
  const height = edit.box.height * size.height;
  const commit = (node: Konva.Node) => {
    const nextWidth = Math.max(4, node.width() * node.scaleX());
    const nextHeight = Math.max(4, node.height() * node.scaleY());
    node.scaleX(1);
    node.scaleY(1);
    const x = clamp01((node.x() - nextWidth / 2) / size.width);
    const y = clamp01((node.y() - nextHeight / 2) / size.height);
    props.onChange(
      {
        x,
        y,
        width: Math.min(1, nextWidth / size.width),
        height: Math.min(1, nextHeight / size.height),
      },
      Math.round(node.rotation())
    );
  };
  if (image.status !== 'loaded') return null;
  return (
    <KonvaImage
      ref={attach}
      image={image.image}
      x={(edit.box.x + edit.box.width / 2) * size.width}
      y={(edit.box.y + edit.box.height / 2) * size.height}
      width={width}
      height={height}
      offsetX={width / 2}
      offsetY={height / 2}
      rotation={edit.rotationDeg}
      draggable={props.draggable}
      onMouseDown={props.onSelect}
      onTap={props.onSelect}
      onDragEnd={(event) => commit(event.target)}
      onTransformEnd={(event) => commit(event.target)}
    />
  );
};

/** Konva editor surface. Client-only: load it lazily. */
export const EditorCanvas = (props: EditorCanvasProps) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const width = useContainerWidth(containerRef);
  const colors = useCanvasColors();
  const sourceImage = useHtmlImage(props.source.url);
  const transformerRef = useRef<Konva.Transformer>(null);
  const nodes = useRef(new Map<string, Konva.Image>());
  /** The placement the transformer should hold, when it has a node. */
  const transformTargetRef = useRef<string | null>(null);
  const syncTransformer = useCallback(() => {
    const transformer = transformerRef.current;
    if (!transformer) return;
    const node = transformTargetRef.current
      ? nodes.current.get(transformTargetRef.current)
      : undefined;
    transformer.nodes(node ? [node] : []);
    transformer.getLayer()?.batchDraw();
  }, []);
  // A placement has no node until its image has loaded, which can be after it
  // was selected: attach the transformer when the node appears. This is done
  // directly, not through state. A state update from a ref callback runs
  // while React commits, including when the editor unmounts, and makes React
  // run pending effects early.
  const register = useCallback(
    (id: string, node: Konva.Image | null) => {
      if (node) nodes.current.set(id, node);
      else nodes.current.delete(id);
      if (id === transformTargetRef.current) syncTransformer();
    },
    [syncTransformer]
  );
  // The stroke being drawn. The ref is what the handlers read: a release can
  // arrive before the state from the last move has rendered.
  const drawingRef = useRef<number[] | null>(null);
  const [drawing, setDrawing] = useState<number[] | null>(null);
  const lasso = (props.tool === 'lasso' ? drawing : null) ?? props.pendingLasso;

  const size = { width: props.source.width, height: props.source.height };
  const scale = width > 0 ? width / size.width : 0;
  const placementsMovable = props.tool === 'select';
  const canvasAcceptsPoint =
    props.tool === 'click' ||
    (!placementsMovable && !props.manualDrawingDisabled);

  useEffect(() => {
    transformTargetRef.current =
      props.selectedEditId && placementsMovable ? props.selectedEditId : null;
    syncTransformer();
  }, [props.selectedEditId, placementsMovable, props.editSet, syncTransformer]);

  const setStroke = (points: number[] | null) => {
    drawingRef.current = points;
    setDrawing(points);
  };

  const finishStroke = () => {
    const points = drawingRef.current;
    if (!points) return;
    setStroke(null);
    if (props.tool === 'lasso' && hasPolygonArea(points)) props.onLasso(points);
    if (props.tool === 'brush') {
      props.onBrushStroke({
        kind: 'stroke',
        points,
        widthFraction: props.brushWidth,
      });
    }
  };

  // The stage only hears a release that happens over it. Listen on the window
  // while a stroke is in progress, or releasing outside the canvas would
  // leave the stroke following the pointer with no button held.
  const releaseAnywhere = useEffectEvent(finishStroke);
  const isDrawing = drawing !== null;
  useEffect(() => {
    if (!isDrawing) return;
    const release = () => releaseAnywhere();
    window.addEventListener('mouseup', release);
    window.addEventListener('touchend', release);
    window.addEventListener('touchcancel', release);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('mouseup', release);
      window.removeEventListener('touchend', release);
      window.removeEventListener('touchcancel', release);
      window.removeEventListener('blur', release);
    };
  }, [isDrawing]);

  const pointer = (stage: Konva.Stage | null): FractionalPoint | null => {
    const position = stage?.getPointerPosition();
    if (!position || scale === 0) return null;
    return {
      x: clamp01(position.x / scale / size.width),
      y: clamp01(position.y / scale / size.height),
    };
  };

  const onStageDown = (
    event: Konva.KonvaEventObject<MouseEvent | TouchEvent>
  ) => {
    const stage = event.target.getStage();
    const point = pointer(stage);
    if (!point) return;
    if (props.tool === 'select') {
      if (event.target === stage || event.target.name() === 'source')
        props.onSelectEdit(null);
      return;
    }
    if (props.tool === 'click') {
      props.onClickPoint(point);
      return;
    }
    if (!canvasAcceptsPoint) return;
    setStroke([point.x, point.y]);
  };
  const onStageMove = (
    event: Konva.KonvaEventObject<MouseEvent | TouchEvent>
  ) => {
    const points = drawingRef.current;
    if (!points) return;
    // A mouse that comes back with no button held was released elsewhere
    // (for example outside the browser window, where no event reaches us).
    if (event.evt instanceof MouseEvent && event.evt.buttons === 0) {
      finishStroke();
      return;
    }
    const point = pointer(event.target.getStage());
    if (point) setStroke([...points, point.x, point.y]);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    const itemId = event.dataTransfer.getData(ITEM_DRAG_TYPE);
    if (!itemId) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    props.onDropItem(itemId, {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01((event.clientY - rect.top) / rect.height),
    });
  };

  const toPixels = (points: readonly number[]) =>
    points.map(
      (value, index) => value * (index % 2 === 0 ? size.width : size.height)
    );

  const regionMarks = props.editSet.edits.flatMap((edit) =>
    edit.kind === 'placement'
      ? []
      : [{ edit, region: props.regions.get(edit.regionId) }]
  );
  const highlighted = props.highlightRegionId
    ? props.regions.get(props.highlightRegionId)
    : undefined;

  return (
    <div
      ref={containerRef}
      className={cn(
        'relative w-full overflow-hidden rounded-md border bg-muted',
        // Drawing with a finger must draw, not scroll the page.
        canvasAcceptsPoint && 'touch-none'
      )}
      style={{ aspectRatio: `${size.width} / ${size.height}` }}
      role="application"
      aria-label={props.labels.canvas}
      data-testid="editor-canvas"
      data-tool={props.tool}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes(ITEM_DRAG_TYPE))
          event.preventDefault();
      }}
      onDrop={onDrop}
    >
      {sourceImage.status !== 'loaded' && (
        <p className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
          {sourceImage.status === 'failed'
            ? props.labels.failed
            : props.labels.loading}
        </p>
      )}
      {scale > 0 && sourceImage.status === 'loaded' && (
        <Stage
          width={width}
          height={Math.round(size.height * scale)}
          scaleX={scale}
          scaleY={scale}
          onMouseDown={onStageDown}
          onTouchStart={onStageDown}
          onMouseMove={onStageMove}
          onTouchMove={onStageMove}
          onMouseUp={finishStroke}
          onTouchEnd={finishStroke}
          className={canvasAcceptsPoint ? 'cursor-crosshair' : undefined}
        >
          <Layer>
            <KonvaImage
              name="source"
              image={sourceImage.image}
              width={size.width}
              height={size.height}
            />
          </Layer>
          <Layer listening={false}>
            {regionMarks.map(({ edit, region }) =>
              region ? (
                <Group key={edit.id}>
                  <Rect
                    x={region.box.x * size.width}
                    y={region.box.y * size.height}
                    width={region.box.width * size.width}
                    height={region.box.height * size.height}
                    stroke={
                      edit.kind === 'removal' ? colors.danger : colors.highlight
                    }
                    strokeWidth={2 / scale}
                    dash={[8 / scale, 4 / scale]}
                  />
                  {/* A solid tag: text alone is unreadable on some images. */}
                  <Label
                    x={region.box.x * size.width + 4 / scale}
                    y={region.box.y * size.height + 4 / scale}
                    opacity={0.9}
                  >
                    <Tag
                      fill={colors.labelBackground}
                      cornerRadius={3 / scale}
                    />
                    <Text
                      text={region.label}
                      fontSize={13 / scale}
                      padding={3 / scale}
                      fill={colors.label}
                    />
                  </Label>
                </Group>
              ) : null
            )}
            {highlighted && (
              <Rect
                x={highlighted.box.x * size.width}
                y={highlighted.box.y * size.height}
                width={highlighted.box.width * size.width}
                height={highlighted.box.height * size.height}
                stroke={colors.accent}
                strokeWidth={3 / scale}
              />
            )}
            {props.brushStrokes.map((stroke, index) => (
              <BrushPreview
                // oxlint-disable-next-line react/no-array-index-key -- strokes are append-only.
                key={index}
                points={toPixels(stroke.points)}
                color={colors.accent}
                width={
                  stroke.kind === 'stroke'
                    ? stroke.widthFraction * size.width
                    : 1
                }
              />
            ))}
            {lasso && (
              <>
                <Line
                  points={toPixels(lasso)}
                  closed
                  fill={colors.accent}
                  opacity={0.25}
                  strokeEnabled={false}
                />
                <Line
                  points={toPixels(lasso)}
                  closed
                  fillEnabled={false}
                  stroke={colors.accent}
                  strokeWidth={2 / scale}
                  lineCap="round"
                  lineJoin="round"
                />
              </>
            )}
            {drawing && props.tool === 'brush' && (
              <BrushPreview
                points={toPixels(drawing)}
                color={colors.accent}
                width={props.brushWidth * size.width}
              />
            )}
          </Layer>
          <Layer listening={props.tool === 'select'}>
            {props.editSet.edits.map((edit) =>
              edit.kind === 'placement' ? (
                <PlacementNode
                  key={edit.id}
                  edit={edit}
                  item={props.items.get(edit.itemId)}
                  size={size}
                  draggable={placementsMovable}
                  onSelect={() => props.onSelectEdit(edit.id)}
                  onChange={(box, rotationDeg) =>
                    props.onPlacementChange(edit.id, box, rotationDeg)
                  }
                  register={register}
                />
              ) : null
            )}
            <Transformer
              ref={transformerRef}
              rotateEnabled
              keepRatio
              borderStroke={colors.accent}
              anchorStroke={colors.accent}
              anchorSize={9}
              rotationSnaps={[0, 90, 180, 270]}
            />
          </Layer>
        </Stage>
      )}
    </div>
  );
};
