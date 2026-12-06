export const MANUAL_MASK_PREFIX = 'region-masks/manual-v2/';
export const MANUAL_MASK_FILENAME = '([A-Za-z0-9_-]+)\\.png';
const maskFilename = new RegExp(`^${MANUAL_MASK_FILENAME}$`, 'u');

export const manualMaskKeyId = (prefix: string, key: string) => {
  if (!key.startsWith(prefix)) return undefined;
  return maskFilename.exec(key.slice(prefix.length))?.[1];
};
