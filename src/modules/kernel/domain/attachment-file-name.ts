/**
 * Longest download filename object-storage adapters keep. Callers that build
 * names from user text should truncate that text so meaningful suffixes
 * (kind, id, extension) survive.
 */
export const ATTACHMENT_FILE_NAME_MAX_LENGTH = 120;

/** ASCII safe for a quoted Content-Disposition filename. */
export const sanitizeAttachmentFileName = (fileName: string) =>
  fileName.replace(/[^A-Za-z0-9._-]+/gu, '-');
