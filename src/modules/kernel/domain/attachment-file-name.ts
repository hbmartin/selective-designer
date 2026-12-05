/**
 * Longest download filename object-storage adapters keep. Callers that build
 * names from user text should truncate that text so meaningful suffixes
 * (kind, id, extension) survive.
 */
export const ATTACHMENT_FILE_NAME_MAX_LENGTH = 120;

/** ASCII safe for a quoted Content-Disposition filename. */
export const sanitizeAttachmentFileName = (fileName: string) =>
  fileName.replace(/[^A-Za-z0-9._-]+/gu, '-');

const ATTACHMENT_EXTENSION = /\.[A-Za-z0-9]{1,5}$/u;

/**
 * RFC 6266 filename: ASCII only, no quotes or path separators. Truncation
 * cuts the stem so the extension survives.
 */
export const safeAttachmentFileName = (fileName: string) => {
  const safe = sanitizeAttachmentFileName(fileName);
  if (safe.length <= ATTACHMENT_FILE_NAME_MAX_LENGTH) return safe || 'download';
  const extension = ATTACHMENT_EXTENSION.exec(safe)?.[0] ?? '';
  return (
    safe.slice(0, ATTACHMENT_FILE_NAME_MAX_LENGTH - extension.length) +
    extension
  );
};
