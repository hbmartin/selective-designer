/** Formatting must never replace the original values retained by cleanup. */
export function verificationFailureMessage(value: unknown): string {
  try {
    if (value instanceof Error) {
      const message: unknown = value.message;
      if (typeof message === 'string') return message;
    }
    return String(value);
  } catch {
    return 'Unprintable failure';
  }
}
