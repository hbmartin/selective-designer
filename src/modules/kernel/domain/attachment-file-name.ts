/**
 * Longest download filename object-storage adapters keep. Callers that build
 * names from user text should truncate that text so meaningful suffixes
 * (kind, id, extension) survive.
 */
export const ATTACHMENT_FILE_NAME_MAX_LENGTH = 120;
