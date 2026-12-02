export const notifyDraftRecovery = (notify: () => void) => {
  try {
    notify();
  } catch {
    // Diagnostics and notifications must leave the draft's recovery outcome intact.
  }
};
