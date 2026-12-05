import { Result } from '@bloodyowl/boxed';
import { unique } from 'remeda';

import {
  type BatchId,
  type DesignId,
  type ImageId,
  type ParseResult,
  type RenderId,
  type RenderResultId,
  toBatchId,
  toRenderId,
  toRenderResultId,
  type UserId,
} from '@/modules/kernel/domain/ids';

import {
  composeRenderRecipe,
  type RecipeInputs,
  type RecipeProblem,
  resolvePlacementOption,
  resolveRecipeInputs,
} from './resolve-recipe';
import {
  type ImageNotFound,
  type RenderingForbidden,
  type RenderingResult,
  type RenderingUseCaseDeps,
  SIGNED_VIEW_URL_SECONDS,
} from './types';
import type { NewRenderResult, SourceImage } from '../ports/ports';
import {
  type Edit,
  type EditSet,
  findBatchPlacement,
  MAX_EDITS,
  PROMPT_MAX_LENGTH,
} from '../../domain/edit-set';
import { enabledModels, type ModelSpec } from '../../domain/model-catalog';
import type { RenderRecipe } from '../../domain/recipe';
import type { Draft, Render, RenderResult } from '../../domain/render';
import { planRender, type RenderPlan } from '../../domain/render-plan';
import {
  isRenderRetryable,
  renderRetryCutoff,
} from '../../domain/render-retry-policy';

// ---- Access -------------------------------------------------------------

const loadOwnedSource = async (
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId; imageId: ImageId; action: 'read' | 'update' }
): Promise<
  RenderingResult<
    { type: 'ok'; source: SourceImage } | RenderingForbidden | ImageNotFound
  >
> => {
  const permission = await deps.permissionChecker.hasPermission(
    input.currentUserId,
    {
      design: [input.action],
    }
  );
  if (permission.isError()) return Result.Error(permission.getError());
  if (permission.get().type === 'permission_denied') {
    return Result.Ok({ type: 'rendering_forbidden' });
  }
  const found = await deps.renderInputs.sourceImage(input.imageId);
  if (found.isError()) return Result.Error(found.getError());
  const outcome = found.get();
  if (
    outcome.type === 'missing' ||
    outcome.image.ownerId !== input.currentUserId
  ) {
    return Result.Ok({ type: 'image_not_found' });
  }
  return Result.Ok({ type: 'ok', source: outcome.image });
};

const newId = <T>(
  deps: RenderingUseCaseDeps,
  parse: (value: string) => ParseResult<T>
): RenderingResult<T> => {
  const raw = deps.idGenerator.createId();
  if (raw.isError()) return Result.Error(raw.getError());
  const parsed = parse(raw.get());
  if (parsed.isError()) return Result.Error(parsed.getError());
  return Result.Ok(parsed.get());
};

// ---- Render sources ------------------------------------------------------

export type RenderSourceView = {
  imageId: ImageId;
  designId: DesignId;
  url: string;
  width: number;
  height: number;
};

export type RenderSourceOutcome =
  | { type: 'render_source'; source: RenderSourceView }
  | RenderingForbidden
  | ImageNotFound;

/** The image an editor works on (base image or a render result), signed. */
export async function getRenderSource(
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId; imageId: ImageId }
): Promise<RenderingResult<RenderSourceOutcome>> {
  const owned = await loadOwnedSource(deps, { ...input, action: 'read' });
  if (owned.isError()) return Result.Error(owned.getError());
  const outcome = owned.get();
  if (outcome.type !== 'ok') return Result.Ok(outcome);
  const signed = await deps.objectStorage.createSignedReadUrl({
    objectKey: outcome.source.workingKey,
    expiresInSeconds: SIGNED_VIEW_URL_SECONDS,
  });
  if (signed.isError()) return Result.Error(signed.getError());
  const { imageId, designId, width, height } = outcome.source;
  return Result.Ok({
    type: 'render_source',
    source: { imageId, designId, url: signed.get().url, width, height },
  });
}

// ---- Drafts -------------------------------------------------------------

const emptyDraft = (source: SourceImage, now: Date): Draft => ({
  designId: source.designId,
  renderSourceImageId: source.imageId,
  editSet: { edits: [], prompt: '' },
  revision: 0,
  updatedAt: now,
});

export type DraftOutcome =
  | { type: 'draft'; draft: Draft }
  | RenderingForbidden
  | ImageNotFound;

export async function getDraft(
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId; imageId: ImageId }
): Promise<RenderingResult<DraftOutcome>> {
  const owned = await loadOwnedSource(deps, { ...input, action: 'read' });
  if (owned.isError()) return Result.Error(owned.getError());
  const ownedOutcome = owned.get();
  if (ownedOutcome.type !== 'ok') return Result.Ok(ownedOutcome);
  const found = await deps.renderRepository.findDraft(input.imageId);
  if (found.isError()) return Result.Error(found.getError());
  const outcome = found.get();
  return Result.Ok({
    type: 'draft',
    draft:
      outcome.type === 'draft_found'
        ? outcome.draft
        : emptyDraft(ownedOutcome.source, deps.clock.now()),
  });
}

export type SaveDraftOutcome =
  | { type: 'draft_saved'; draft: Draft }
  | { type: 'draft_conflict'; draft: Draft }
  | RenderingForbidden
  | ImageNotFound;

/** Autosave; `revision` must match the stored draft (optimistic concurrency). */
export async function saveDraft(
  deps: RenderingUseCaseDeps,
  input: {
    currentUserId: UserId;
    imageId: ImageId;
    editSet: EditSet;
    revision: number;
  }
): Promise<RenderingResult<SaveDraftOutcome>> {
  const owned = await loadOwnedSource(deps, { ...input, action: 'update' });
  if (owned.isError()) return Result.Error(owned.getError());
  const ownedOutcome = owned.get();
  if (ownedOutcome.type !== 'ok') return Result.Ok(ownedOutcome);
  return deps.renderRepository.saveDraft({
    designId: ownedOutcome.source.designId,
    renderSourceImageId: input.imageId,
    editSet: input.editSet,
    expectedRevision: input.revision,
  });
}

// ---- Plan and submit ----------------------------------------------------

export type PlanOutcome =
  | { type: 'render_plan'; plan: RenderPlan }
  | RecipeProblem
  | RenderingForbidden
  | ImageNotFound;

/** Which models will run for the current draft, plus small-item warnings. */
export async function previewPlan(
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId; imageId: ImageId; editSet: EditSet }
): Promise<RenderingResult<PlanOutcome>> {
  const owned = await loadOwnedSource(deps, { ...input, action: 'read' });
  if (owned.isError()) return Result.Error(owned.getError());
  const ownedOutcome = owned.get();
  if (ownedOutcome.type !== 'ok') return Result.Ok(ownedOutcome);
  // Planning needs only shapes and references, not a composed mask.
  const planRecipe = {
    source: ownedOutcome.source,
    hasEditMask: input.editSet.edits.length > 0,
    edits: [] as RenderRecipe['edits'],
  };
  for (const edit of input.editSet.edits) {
    if (
      edit.kind === 'placement' ||
      edit.kind === 'replacement' ||
      (edit.kind === 'material' && edit.swatchItemId)
    ) {
      const itemId =
        edit.kind === 'material' ? (edit.swatchItemId as string) : edit.itemId;
      // oxlint-disable-next-line no-await-in-loop -- a handful of edits.
      const item = await deps.renderInputs.item(itemId);
      if (item.isError()) return Result.Error(item.getError());
      const itemOutcome = item.get();
      // Same rule as submit: only this design's items can be planned.
      if (
        itemOutcome.type === 'missing' ||
        itemOutcome.item.designId !== ownedOutcome.source.designId
      )
        return Result.Ok({ type: 'item_missing', editId: edit.id });
      const recipeItem = {
        itemId,
        itemVersionId: itemOutcome.item.itemVersionId,
        name: itemOutcome.item.name,
        kind: itemOutcome.item.kind,
        referenceKey: itemOutcome.item.referenceKey ?? '',
      };
      const region = {
        regionId: '',
        label: '',
        maskKey: '',
        box: { x: 0, y: 0, width: 1, height: 1 },
      };
      planRecipe.edits.push(
        edit.kind === 'placement'
          ? {
              kind: 'placement',
              id: edit.id,
              item: recipeItem,
              box: edit.box,
              rotationDeg: edit.rotationDeg,
              note: '',
            }
          : edit.kind === 'replacement'
            ? {
                kind: 'replacement',
                id: edit.id,
                item: recipeItem,
                region,
                note: '',
              }
            : {
                kind: 'material',
                id: edit.id,
                region,
                swatch: recipeItem,
                text: '',
              }
      );
    }
  }
  return Result.Ok({
    type: 'render_plan',
    plan: planRender(planRecipe, enabledModels(deps.enabledModelIds)),
  });
}

export type SubmitOutcome =
  | { type: 'render_submitted'; renderIds: RenderId[] }
  | { type: 'draft_out_of_date' }
  | { type: 'no_models_can_render' }
  | RecipeProblem
  | RenderingForbidden
  | ImageNotFound;

export type BatchSubmitOutcome =
  | SubmitOutcome
  | { type: 'batch_placement_missing' };

/**
 * Ownership first, then a single draft read: a non-owner never learns whether
 * a draft exists or its revision, and the recipe is built from the revision
 * that was checked.
 */
const loadSubmittableDraft = async (
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId; imageId: ImageId; revision: number }
): Promise<
  RenderingResult<
    | { type: 'submittable'; source: SourceImage; draft: Draft | null }
    | { type: 'draft_out_of_date' }
    | RenderingForbidden
    | ImageNotFound
  >
> => {
  const owned = await loadOwnedSource(deps, { ...input, action: 'update' });
  if (owned.isError()) return Result.Error(owned.getError());
  const ownedOutcome = owned.get();
  if (ownedOutcome.type !== 'ok') return Result.Ok(ownedOutcome);
  const found = await deps.renderRepository.findDraft(input.imageId);
  if (found.isError()) return Result.Error(found.getError());
  const foundOutcome = found.get();
  const draft = foundOutcome.type === 'draft_found' ? foundOutcome.draft : null;
  if ((draft?.revision ?? 0) !== input.revision) {
    return Result.Ok({ type: 'draft_out_of_date' });
  }
  return Result.Ok({ type: 'submittable', source: ownedOutcome.source, draft });
};

type PlannedSubmission = {
  type: 'planned';
  inputs: RecipeInputs;
  plan: RenderPlan;
};

const planSubmission = (
  inputs: RecipeInputs,
  models: readonly ModelSpec[]
): PlannedSubmission | { type: 'no_models_can_render' } => {
  const plan = planRender(
    { ...inputs.recipe, hasEditMask: inputs.shapes.length > 0 },
    models
  );
  if (!plan.models.some((model) => model.decision === 'include')) {
    return { type: 'no_models_can_render' };
  }
  return { type: 'planned', inputs, plan };
};

const createAndSchedule = async (
  deps: RenderingUseCaseDeps,
  input: {
    source: SourceImage;
    plan: RenderPlan;
    recipe: RenderRecipe;
    batchId: BatchId | null;
    batchOptionItemId: string | null;
  }
): Promise<RenderingResult<RenderId>> => {
  const results: NewRenderResult[] = [];
  for (const model of input.plan.models) {
    const id = newId(deps, toRenderResultId);
    if (id.isError()) return Result.Error(id.getError());
    results.push({
      id: id.get(),
      modelId: model.modelId,
      status: model.decision === 'include' ? 'pending' : 'skipped',
      skipReason:
        model.decision === 'skip'
          ? `${model.reason}:${model.references}/${model.limit}`
          : null,
    });
  }
  const renderId = newId(deps, toRenderId);
  if (renderId.isError()) return Result.Error(renderId.getError());
  const created = await deps.renderRepository.createRender({
    id: renderId.get(),
    designId: input.source.designId,
    renderSourceImageId: input.source.imageId,
    batchId: input.batchId,
    batchOptionItemId: input.batchOptionItemId,
    recipe: input.recipe,
    results,
    attemptStartedAt: deps.clock.now(),
  });
  if (created.isError()) return Result.Error(created.getError());
  const scheduled = await deps.renderScheduler.scheduleRender({
    renderId: renderId.get(),
    attempts: created
      .get()
      .render.results.filter((r) => r.status === 'pending')
      .map((r) => ({ resultId: r.id, attempt: r.attempt })),
  });
  if (scheduled.isError()) return Result.Error(scheduled.getError());
  deps.logger.info({
    event: 'rendering.render.submitted',
    details: { renderId: renderId.get(), models: results.length },
  });
  return Result.Ok(renderId.get());
};

/**
 * Snapshot the draft into an immutable recipe and fan out to every enabled
 * model. `revision` guards against submitting a stale draft.
 */
export async function submitRender(
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId; imageId: ImageId; revision: number }
): Promise<RenderingResult<SubmitOutcome>> {
  const loaded = await loadSubmittableDraft(deps, input);
  if (loaded.isError()) return Result.Error(loaded.getError());
  const loadedOutcome = loaded.get();
  if (loadedOutcome.type !== 'submittable') return Result.Ok(loadedOutcome);
  const resolved = await resolveRecipeInputs(deps, {
    source: loadedOutcome.source,
    editSet: loadedOutcome.draft?.editSet ?? { edits: [], prompt: '' },
  });
  if (resolved.isError()) return Result.Error(resolved.getError());
  const inputs = resolved.get();
  if (inputs.type !== 'recipe_inputs') return Result.Ok(inputs);
  const submission = planSubmission(
    inputs,
    enabledModels(deps.enabledModelIds)
  );
  if (submission.type !== 'planned') return Result.Ok(submission);
  const recipe = await composeRenderRecipe(deps, submission.inputs);
  if (recipe.isError()) return Result.Error(recipe.getError());
  const created = await createAndSchedule(deps, {
    source: loadedOutcome.source,
    plan: submission.plan,
    recipe: recipe.get(),
    batchId: null,
    batchOptionItemId: null,
  });
  if (created.isError()) return Result.Error(created.getError());
  return Result.Ok({ type: 'render_submitted', renderIds: [created.get()] });
}

/**
 * A batch: one render per item option for one placement edit; every other
 * edit stays the same. Validate all options and finish all masks before
 * creating renders. Persistence and scheduling can still fail partway through.
 */
export async function submitBatch(
  deps: RenderingUseCaseDeps,
  input: {
    currentUserId: UserId;
    imageId: ImageId;
    revision: number;
    placementEditId: string;
    optionItemIds: string[];
  }
): Promise<RenderingResult<BatchSubmitOutcome>> {
  const loaded = await loadSubmittableDraft(deps, input);
  if (loaded.isError()) return Result.Error(loaded.getError());
  const loadedOutcome = loaded.get();
  if (loadedOutcome.type !== 'submittable') return Result.Ok(loadedOutcome);
  const { source, draft } = loadedOutcome;
  if (!draft) return Result.Ok({ type: 'draft_out_of_date' });

  const placement = findBatchPlacement(draft.editSet, input.placementEditId);
  if (!placement) {
    return Result.Ok({ type: 'batch_placement_missing' });
  }

  const models = enabledModels(deps.enabledModelIds);
  const submissions: { itemId: string; submission: PlannedSubmission }[] = [];
  let base: RecipeInputs | undefined;
  for (const itemId of input.optionItemIds) {
    const resolution = base
      ? resolvePlacementOption(deps, {
          source,
          base,
          placementEditId: placement.id,
          itemId,
        })
      : resolveRecipeInputs(deps, {
          source,
          editSet: {
            ...draft.editSet,
            edits: draft.editSet.edits.map((edit) =>
              edit === placement ? { ...placement, itemId } : edit
            ),
          },
        });
    // oxlint-disable-next-line no-await-in-loop -- pin the first option before resolving the rest.
    const resolved = await resolution;
    if (resolved.isError()) return Result.Error(resolved.getError());
    const inputs = resolved.get();
    if (inputs.type !== 'recipe_inputs') return Result.Ok(inputs);
    base ??= inputs;
    const submission = planSubmission(inputs, models);
    if (submission.type !== 'planned') return Result.Ok(submission);
    submissions.push({ itemId, submission });
  }

  const batchId = newId(deps, toBatchId);
  if (batchId.isError()) return Result.Error(batchId.getError());
  const prepared: { itemId: string; plan: RenderPlan; recipe: RenderRecipe }[] =
    [];
  for (const { itemId, submission } of submissions) {
    // oxlint-disable-next-line no-await-in-loop -- options are few and ordered.
    const recipe = await composeRenderRecipe(deps, submission.inputs);
    if (recipe.isError()) return Result.Error(recipe.getError());
    prepared.push({ itemId, plan: submission.plan, recipe: recipe.get() });
  }

  const renderIds: RenderId[] = [];
  for (const { itemId, plan, recipe } of prepared) {
    // oxlint-disable-next-line no-await-in-loop -- schedule in option order.
    const created = await createAndSchedule(deps, {
      source,
      plan,
      recipe,
      batchId: batchId.get(),
      batchOptionItemId: itemId,
    });
    if (created.isError()) return Result.Error(created.getError());
    renderIds.push(created.get());
  }
  return Result.Ok({ type: 'render_submitted', renderIds });
}

// ---- Reading renders ------------------------------------------------------

/** Provider request ids stay server-side. */
export type RenderResultView = Omit<
  RenderResult,
  'providerRequestId' | 'errorMessage'
> & {
  retryable: boolean;
  failure:
    | { type: 'recovery_failed' }
    | { type: 'render_failure'; message: string }
    | { type: 'none' };
  outputUrl: string | null;
  outputSize: { width: number; height: number } | null;
};
export type RenderView = Omit<Render, 'results'> & {
  results: RenderResultView[];
  /** Signed working image of the render source (tree thumbnails, compare). */
  sourceUrl: string | null;
  sourceSize: { width: number; height: number } | null;
  /** Signed combined edit mask (white = edit), for the change checker. */
  editMaskUrl: string | null;
};

type SignedImage = { url: string; size: { width: number; height: number } };

type SignedRenderImages = {
  /** Signed view of each image that still exists, by image id. */
  images: ReadonlyMap<string, SignedImage>;
  /** Signed URL of each edit mask, by object key. */
  masks: ReadonlyMap<string, string>;
};

/**
 * Signed URLs for every image and mask that `renders` show: one image lookup
 * for all of them, then signing in parallel. A design's history shows the
 * same source image many times; each image is looked up and signed once.
 */
const signRenderImages = async (
  deps: RenderingUseCaseDeps,
  renders: readonly Render[]
): Promise<RenderingResult<SignedRenderImages>> => {
  const imageIds = unique(
    renders.flatMap((render) => [
      render.renderSourceImageId,
      ...render.results.flatMap((result) =>
        result.outputImageId ? [result.outputImageId] : []
      ),
    ])
  );
  const maskKeys = unique(
    renders.flatMap((render) =>
      render.recipe.editMaskKey ? [render.recipe.editMaskKey] : []
    )
  );
  const found = await deps.renderInputs.sourceImages(imageIds);
  if (found.isError()) return Result.Error(found.getError());

  const sign = (objectKey: string) =>
    deps.objectStorage.createSignedReadUrl({
      objectKey,
      expiresInSeconds: SIGNED_VIEW_URL_SECONDS,
    });
  const [signedImages, signedMasks] = await Promise.all([
    Promise.all(found.get().images.map((image) => sign(image.workingKey))),
    Promise.all(maskKeys.map((maskKey) => sign(maskKey))),
  ]);

  const images = new Map<string, SignedImage>();
  for (const [index, image] of found.get().images.entries()) {
    const signed = signedImages[index];
    if (!signed) continue;
    if (signed.isError()) return Result.Error(signed.getError());
    images.set(image.imageId, {
      url: signed.get().url,
      size: { width: image.width, height: image.height },
    });
  }
  const masks = new Map<string, string>();
  for (const [index, maskKey] of maskKeys.entries()) {
    const signed = signedMasks[index];
    if (!signed) continue;
    if (signed.isError()) return Result.Error(signed.getError());
    masks.set(maskKey, signed.get().url);
  }
  return Result.Ok({ images, masks });
};

const toRenderView = (
  deps: RenderingUseCaseDeps,
  render: Render,
  signed: SignedRenderImages
): RenderView => {
  const cutoff = renderRetryCutoff(deps.clock.now());
  const results = render.results.map((result): RenderResultView => {
    const output = result.outputImageId
      ? signed.images.get(result.outputImageId)
      : undefined;
    const {
      providerRequestId: _providerRequestId,
      errorMessage: _errorMessage,
      ...visible
    } = result;
    return {
      ...visible,
      retryable: isRenderRetryable(result, cutoff),
      failure:
        result.status !== 'failed'
          ? { type: 'none' }
          : result.errorMessage === 'submission_recovery_failed' ||
              result.errorMessage?.startsWith('PROVIDER_RECEIPT_') ||
              result.errorMessage === 'RENDER_ACCOUNTING_IDENTITY_MISSING' ||
              result.errorMessage === 'RENDER_SUBMISSION_DEADLINE_INVALID'
            ? { type: 'recovery_failed' }
            : { type: 'render_failure', message: result.errorMessage ?? '' },
      outputUrl: output?.url ?? null,
      outputSize: output?.size ?? null,
    };
  });
  const source = signed.images.get(render.renderSourceImageId);
  return {
    ...render,
    results,
    sourceUrl: source?.url ?? null,
    sourceSize: source?.size ?? null,
    editMaskUrl: render.recipe.editMaskKey
      ? (signed.masks.get(render.recipe.editMaskKey) ?? null)
      : null,
  };
};

/** One render with signed URLs for its images. */
const viewOfRender = async (
  deps: RenderingUseCaseDeps,
  render: Render
): Promise<RenderingResult<RenderView>> => {
  const signed = await signRenderImages(deps, [render]);
  if (signed.isError()) return Result.Error(signed.getError());
  return Result.Ok(toRenderView(deps, render, signed.get()));
};

export type ListRendersOutcome =
  | { type: 'renders_listed'; renders: RenderView[] }
  | RenderingForbidden
  | ImageNotFound;

/** Every render of the design that the base image belongs to (history/tree). */
export async function listRenders(
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId; imageId: ImageId }
): Promise<RenderingResult<ListRendersOutcome>> {
  const owned = await loadOwnedSource(deps, { ...input, action: 'read' });
  if (owned.isError()) return Result.Error(owned.getError());
  const ownedOutcome = owned.get();
  if (ownedOutcome.type !== 'ok') return Result.Ok(ownedOutcome);
  const listed = await deps.renderRepository.listRenders(
    ownedOutcome.source.designId
  );
  if (listed.isError()) return Result.Error(listed.getError());
  const { renders } = listed.get();
  const signed = await signRenderImages(deps, renders);
  if (signed.isError()) return Result.Error(signed.getError());
  return Result.Ok({
    type: 'renders_listed',
    renders: renders.map((render) => toRenderView(deps, render, signed.get())),
  });
}

type ResultMutationOutcome =
  | { type: 'render_updated'; render: RenderView }
  | { type: 'result_not_found' }
  | { type: 'result_not_retryable' }
  | { type: 'result_not_ready' }
  | RenderingForbidden;

const loadOwnedResult = async (
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId; resultId: RenderResultId }
): Promise<
  RenderingResult<
    | { type: 'ok'; render: Render; result: RenderResult }
    | { type: 'result_not_found' }
    | RenderingForbidden
  >
> => {
  const found = await deps.renderRepository.findResult(input.resultId);
  if (found.isError()) return Result.Error(found.getError());
  const outcome = found.get();
  if (outcome.type === 'result_not_found') return Result.Ok(outcome);
  const owned = await loadOwnedSource(deps, {
    currentUserId: input.currentUserId,
    imageId: outcome.render.renderSourceImageId,
    action: 'update',
  });
  if (owned.isError()) return Result.Error(owned.getError());
  const ownedOutcome = owned.get();
  if (ownedOutcome.type === 'image_not_found')
    return Result.Ok({ type: 'result_not_found' });
  if (ownedOutcome.type === 'rendering_forbidden')
    return Result.Ok(ownedOutcome);
  return Result.Ok({
    type: 'ok',
    render: outcome.render,
    result: outcome.result,
  });
};

const reloadView = async (
  deps: RenderingUseCaseDeps,
  renderId: RenderId
): Promise<RenderingResult<ResultMutationOutcome>> => {
  const render = await deps.renderRepository.findRender(renderId);
  if (render.isError()) return Result.Error(render.getError());
  const renderOutcome = render.get();
  if (renderOutcome.type === 'render_not_found')
    return Result.Ok({ type: 'result_not_found' });
  const view = await viewOfRender(deps, renderOutcome.render);
  if (view.isError()) return Result.Error(view.getError());
  return Result.Ok({ type: 'render_updated', render: view.get() });
};

/** Start a fresh attempt for a failed or expired result. */
export async function retryResult(
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId; resultId: RenderResultId }
): Promise<RenderingResult<ResultMutationOutcome>> {
  const owned = await loadOwnedResult(deps, input);
  if (owned.isError()) return Result.Error(owned.getError());
  const ownedOutcome = owned.get();
  if (ownedOutcome.type !== 'ok') return Result.Ok(ownedOutcome);
  const startedAt = deps.clock.now();
  const expiredBeforeMs = renderRetryCutoff(startedAt);
  if (!isRenderRetryable(ownedOutcome.result, expiredBeforeMs))
    return Result.Ok({ type: 'result_not_retryable' });
  const reset = await deps.renderRepository.retryAttempt({
    resultId: input.resultId,
    expectedAttempt: ownedOutcome.result.attempt,
    startedAt,
    expiredBeforeMs,
  });
  if (reset.isError()) return Result.Error(reset.getError());
  const claimed = reset.get();
  if (claimed.type === 'result_attempt_superseded')
    return Result.Ok({ type: 'result_not_retryable' });
  const scheduled = await deps.renderScheduler.scheduleResult({
    resultId: input.resultId,
    attempt: claimed.attempt,
    ...(claimed.cleanupId ? { cleanupId: claimed.cleanupId } : {}),
  });
  if (scheduled.isError()) return Result.Error(scheduled.getError());
  return reloadView(deps, ownedOutcome.render.id);
}

/** Mark (or clear) the one preferred result of a render. */
export async function markPreferredResult(
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId; resultId: RenderResultId; preferred: boolean }
): Promise<RenderingResult<ResultMutationOutcome>> {
  const owned = await loadOwnedResult(deps, input);
  if (owned.isError()) return Result.Error(owned.getError());
  const ownedOutcome = owned.get();
  if (ownedOutcome.type !== 'ok') return Result.Ok(ownedOutcome);
  if (ownedOutcome.result.status !== 'succeeded')
    return Result.Ok({ type: 'result_not_ready' });
  const saved = await deps.renderRepository.setPreferredResult({
    renderId: ownedOutcome.render.id,
    resultId: input.preferred ? input.resultId : null,
  });
  if (saved.isError()) return Result.Error(saved.getError());
  return reloadView(deps, ownedOutcome.render.id);
}

/** Name a result as a scheme (or clear the name). */
export async function nameScheme(
  deps: RenderingUseCaseDeps,
  input: {
    currentUserId: UserId;
    resultId: RenderResultId;
    name: string | null;
  }
): Promise<RenderingResult<ResultMutationOutcome>> {
  const owned = await loadOwnedResult(deps, input);
  if (owned.isError()) return Result.Error(owned.getError());
  const ownedOutcome = owned.get();
  if (ownedOutcome.type !== 'ok') return Result.Ok(ownedOutcome);
  const saved = await deps.renderRepository.setSchemeName({
    designId: ownedOutcome.render.designId,
    resultId: input.resultId,
    name: input.name?.trim() ? input.name.trim().slice(0, 120) : null,
  });
  if (saved.isError()) return Result.Error(saved.getError());
  return reloadView(deps, ownedOutcome.render.id);
}

// ---- Review -------------------------------------------------------------

export type GetRenderOutcome =
  | { type: 'render_found'; render: RenderView }
  | { type: 'render_not_found' }
  | RenderingForbidden;

/** One render with its results (results grid, compare, checker). */
export async function getRender(
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId; renderId: RenderId }
): Promise<RenderingResult<GetRenderOutcome>> {
  const found = await deps.renderRepository.findRender(input.renderId);
  if (found.isError()) return Result.Error(found.getError());
  const outcome = found.get();
  if (outcome.type === 'render_not_found') return Result.Ok(outcome);
  const owned = await loadOwnedSource(deps, {
    currentUserId: input.currentUserId,
    imageId: outcome.render.renderSourceImageId,
    action: 'read',
  });
  if (owned.isError()) return Result.Error(owned.getError());
  const ownedOutcome = owned.get();
  if (ownedOutcome.type === 'image_not_found')
    return Result.Ok({ type: 'render_not_found' });
  if (ownedOutcome.type === 'rendering_forbidden')
    return Result.Ok(ownedOutcome);
  const view = await viewOfRender(deps, outcome.render);
  if (view.isError()) return Result.Error(view.getError());
  return Result.Ok({ type: 'render_found', render: view.get() });
}

export type ScorecardRow = {
  modelId: string;
  /** Finished results. */
  succeeded: number;
  /** Times this model's result was the preferred one. */
  preferred: number;
  /** Finished results in renders that have a preferred result. */
  contested: number;
};

export type ScorecardOutcome =
  | { type: 'scorecard'; rows: ScorecardRow[] }
  | RenderingForbidden;

/** How often each model's result was preferred, across the user's designs. */
export async function getScorecard(
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId }
): Promise<RenderingResult<ScorecardOutcome>> {
  const permission = await deps.permissionChecker.hasPermission(
    input.currentUserId,
    {
      design: ['read'],
    }
  );
  if (permission.isError()) return Result.Error(permission.getError());
  if (permission.get().type === 'permission_denied') {
    return Result.Ok({ type: 'rendering_forbidden' });
  }
  const rows = await deps.renderRepository.scorecard(input.currentUserId);
  if (rows.isError()) return Result.Error(rows.getError());
  return Result.Ok({
    type: 'scorecard',
    rows: rows.get().rows.map((row) => ({
      modelId: row.modelId,
      succeeded: row.succeeded,
      preferred: row.preferred,
      contested: row.rendersWithPreference,
    })),
  });
}

const MAX_LINEAGE = 50;

export type DraftFromOriginalOutcome =
  | {
      type: 'draft_rebuilt';
      baseImageId: ImageId;
      edits: number;
      /** Edits that could not be mapped onto the base image (reported, not hidden). */
      omitted: { unmappableRegion: number; editLimit: number };
    }
  | { type: 'draft_conflict' }
  | { type: 'render_not_found' }
  | RenderingForbidden;

/**
 * "Compare from original": combine the edits of a render and every render
 * it continued from into one editable draft on the base image. Regions made
 * on results map back through region carry-over; others are reported.
 */
export async function draftFromOriginal(
  deps: RenderingUseCaseDeps,
  input: { currentUserId: UserId; renderId: RenderId }
): Promise<RenderingResult<DraftFromOriginalOutcome>> {
  const found = await deps.renderRepository.findRender(input.renderId);
  if (found.isError()) return Result.Error(found.getError());
  const start = found.get();
  if (start.type === 'render_not_found') return Result.Ok(start);

  // Check the caller may edit this render's design before following its
  // lineage: the walk below reads other renders and must not run for a
  // render id that someone merely guessed.
  const startOwned = await loadOwnedSource(deps, {
    currentUserId: input.currentUserId,
    imageId: start.render.renderSourceImageId,
    action: 'update',
  });
  if (startOwned.isError()) return Result.Error(startOwned.getError());
  const startOutcome = startOwned.get();
  if (startOutcome.type === 'image_not_found')
    return Result.Ok({ type: 'render_not_found' });
  if (startOutcome.type === 'rendering_forbidden')
    return Result.Ok(startOutcome);

  const chain: Render[] = [start.render];
  let baseImageId = start.render.renderSourceImageId;
  for (let hop = 0; hop < MAX_LINEAGE; hop += 1) {
    // oxlint-disable-next-line no-await-in-loop -- walks a short lineage.
    const parent =
      await deps.renderRepository.findRenderByOutputImage(baseImageId);
    if (parent.isError()) return Result.Error(parent.getError());
    const parentOutcome = parent.get();
    if (parentOutcome.type === 'render_not_found') break;
    chain.unshift(parentOutcome.render);
    baseImageId = parentOutcome.render.renderSourceImageId;
  }

  const owned = await loadOwnedSource(deps, {
    currentUserId: input.currentUserId,
    imageId: baseImageId,
    action: 'update',
  });
  if (owned.isError()) return Result.Error(owned.getError());
  const ownedOutcome = owned.get();
  if (ownedOutcome.type === 'image_not_found')
    return Result.Ok({ type: 'render_not_found' });
  if (ownedOutcome.type === 'rendering_forbidden')
    return Result.Ok(ownedOutcome);

  const toBaseRegion = async (
    regionId: string
  ): Promise<RenderingResult<string | null>> => {
    let current = regionId;
    for (let hop = 0; hop < MAX_LINEAGE; hop += 1) {
      // oxlint-disable-next-line no-await-in-loop -- follows carry-over links.
      const region = await deps.renderInputs.region(current);
      if (region.isError()) return Result.Error(region.getError());
      const outcome = region.get();
      if (outcome.type === 'missing') return Result.Ok(null);
      if (outcome.region.imageId === baseImageId)
        return Result.Ok(outcome.region.regionId);
      if (!outcome.region.carriedFromRegionId) return Result.Ok(null);
      current = outcome.region.carriedFromRegionId;
    }
    return Result.Ok(null);
  };

  const edits: Edit[] = [];
  let unmappableRegion = 0;
  for (const [index, render] of chain.entries()) {
    for (const edit of render.recipe.edits) {
      const id = `r${index}-${edit.id}`.slice(0, 64);
      if (edit.kind === 'placement') {
        edits.push({
          kind: 'placement',
          id,
          itemId: edit.item.itemId,
          box: edit.box,
          rotationDeg: edit.rotationDeg,
          note: edit.note,
        });
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- a handful of edits.
      const mapped = await toBaseRegion(edit.region.regionId);
      if (mapped.isError()) return Result.Error(mapped.getError());
      const regionId = mapped.get();
      if (!regionId) {
        unmappableRegion += 1;
        continue;
      }
      if (edit.kind === 'removal')
        edits.push({ kind: 'removal', id, regionId, note: edit.note });
      else if (edit.kind === 'replacement') {
        edits.push({
          kind: 'replacement',
          id,
          regionId,
          itemId: edit.item.itemId,
          note: edit.note,
        });
      } else {
        edits.push({
          kind: 'material',
          id,
          regionId,
          swatchItemId: edit.swatch?.itemId ?? null,
          text: edit.text,
        });
      }
    }
  }
  const kept = edits.slice(0, MAX_EDITS);
  const prompt = [
    ...new Set(
      chain.map((render) => render.recipe.prompt.trim()).filter(Boolean)
    ),
  ]
    .join('\n')
    .slice(0, PROMPT_MAX_LENGTH);

  const current = await deps.renderRepository.findDraft(baseImageId);
  if (current.isError()) return Result.Error(current.getError());
  const currentOutcome = current.get();
  const saved = await deps.renderRepository.saveDraft({
    designId: ownedOutcome.source.designId,
    renderSourceImageId: baseImageId,
    editSet: { edits: kept, prompt },
    expectedRevision:
      currentOutcome.type === 'draft_found' ? currentOutcome.draft.revision : 0,
  });
  if (saved.isError()) return Result.Error(saved.getError());
  if (saved.get().type === 'draft_conflict')
    return Result.Ok({ type: 'draft_conflict' });
  return Result.Ok({
    type: 'draft_rebuilt',
    baseImageId,
    edits: kept.length,
    omitted: { unmappableRegion, editLimit: edits.length - kept.length },
  });
}
