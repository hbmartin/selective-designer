export const MANUAL_MASK_PREFIX = 'region-masks/manual-v2/';

export const manualMaskKeyId = (prefix: string, key: string) => {
  if (!key.startsWith(prefix)) return undefined;
  return /^([A-Za-z0-9_-]+)\.png$/u.exec(key.slice(prefix.length))?.[1];
};
