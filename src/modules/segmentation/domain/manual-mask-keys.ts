import { REGION_MASK_FILENAME_PATTERN } from '@/modules/kernel/domain/upload-policy';

export const MANUAL_MASK_PREFIX = 'region-masks/manual-v2/';
const maskFilename = new RegExp(`^${REGION_MASK_FILENAME_PATTERN}$`, 'u');

export const manualMaskKeyId = (prefix: string, key: string) => {
  if (!key.startsWith(prefix)) return undefined;
  return maskFilename.exec(key.slice(prefix.length))?.[1];
};
