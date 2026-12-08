import {
  type QueryKey,
  useMutation,
  useMutationState,
  useQueryClient,
} from '@tanstack/react-query';

import { uploadFileToRoute } from '@/platform/components/upload/upload-file';

import { isServerFnError } from '@/modules/kernel/client';
import { type ItemId, toObjectKey } from '@/modules/kernel/domain/ids';

import { canvasToPngFile, releaseCanvas } from './image-tools';
import { moodboardQueries } from './wired-queries';
import type { ItemView } from '../application/use-cases/item-view';

type CutoutSave = {
  itemId: ItemId;
  cutout: HTMLCanvasElement;
  mask: HTMLCanvasElement;
};

type CutoutSaveResult =
  | { type: 'saved'; item: ItemView }
  | { type: 'item_missing' };

const saveItemId = (variables: unknown) =>
  typeof variables === 'object' && variables && 'itemId' in variables
    ? variables.itemId
    : undefined;

const encode = async ({ cutout, mask }: CutoutSave) => {
  try {
    return await Promise.all([
      canvasToPngFile(cutout, 'cutout.png'),
      canvasToPngFile(mask, 'mask.png'),
    ]);
  } finally {
    releaseCanvas(cutout);
    releaseCanvas(mask);
  }
};

export const useCutoutSave = (boardKey: QueryKey) => {
  const queryClient = useQueryClient();
  const mutationKey = [...boardKey, 'saveCutout'];
  const filters = { mutationKey, exact: true };
  const board = { queryKey: boardKey, exact: true };
  const pendingItems = useMutationState({
    filters: { ...filters, status: 'pending' },
    select: (mutation) => saveItemId(mutation.state.variables),
  });

  const save = useMutation({
    mutationKey,
    networkMode: 'always',
    retry: false,
    mutationFn: async (input: CutoutSave): Promise<CutoutSaveResult> => {
      const [cutoutFile, maskFile] = await encode(input);
      const [cutoutKey, maskKey] = await Promise.all([
        uploadFileToRoute({ file: cutoutFile, route: 'item_cutout' }),
        uploadFileToRoute({ file: maskFile, route: 'item_mask' }),
      ]);
      const parsedCutout = toObjectKey(cutoutKey);
      const parsedMask = toObjectKey(maskKey);
      if (parsedCutout.isError() || parsedMask.isError())
        throw new Error('Invalid cut-out upload key');

      try {
        const item = await moodboardQueries.correctCutout().mutationFn({
          itemId: input.itemId,
          cutoutKey: parsedCutout.get(),
          maskKey: parsedMask.get(),
        });
        return { type: 'saved', item };
      } catch (error) {
        if (isServerFnError(error) && error.code === 'NOT_FOUND') {
          return { type: 'item_missing' };
        }
        throw error;
      }
    },
    onSuccess: async (outcome, { itemId }) => {
      // A read started before the correction can still carry the old version.
      await queryClient.cancelQueries(board);
      queryClient.setQueryData<ItemView[]>(boardKey, (items) => {
        if (outcome.type === 'item_missing') {
          return items?.filter((item) => item.id !== itemId);
        }
        const saved = outcome.item;
        return items?.map((item) =>
          item.id === itemId &&
          item.currentVersion.number < saved.currentVersion.number
            ? {
                ...item,
                currentVersion: saved.currentVersion,
                photoUrl: saved.photoUrl,
                cutoutUrl: saved.cutoutUrl,
                cutoutRetryable: saved.cutoutRetryable,
              }
            : item
        );
      });
      // The cache already holds the saved version: the save is done. Waiting
      // for the refetch, which retries and pauses offline, would keep the
      // item locked.
      void queryClient.invalidateQueries(board);
    },
    // The server may have stored the version even though the reply was lost.
    onError: () => void queryClient.invalidateQueries(board),
  });

  return {
    pendingItems,
    isPending: (itemId: ItemId) =>
      queryClient.isMutating({
        ...filters,
        predicate: (mutation) =>
          saveItemId(mutation.state.variables) === itemId,
      }) > 0,
    save: save.mutateAsync,
  };
};
