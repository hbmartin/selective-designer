type DraftBase = {
  revision: number;
  loadVersion: number;
};

export type DraftSaveAcknowledgment = {
  base: DraftBase;
  /** The local version whose contents were confirmed, possibly from an earlier attempt. */
  version: number;
  revision: number;
};

export const matchesDraftBase = (current: DraftBase, base: DraftBase) =>
  current.revision === base.revision &&
  current.loadVersion === base.loadVersion;

/** A reload invalidates old writes even when it loads the same server revision. */
export const acknowledgeDraftSave = (
  current: DraftBase & { version: number; savedVersion: number },
  saved: DraftSaveAcknowledgment
) => {
  if (!matchesDraftBase(current, saved.base) || saved.version > current.version)
    return current;

  return {
    revision: saved.revision,
    savedVersion: Math.max(current.savedVersion, saved.version),
  };
};
