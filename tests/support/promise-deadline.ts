/** One absolute budget, including work already spent before joining a promise. */
export async function beforeDeadline<T>(
  pending: Promise<T>,
  deadline: number,
  /** Build a typed error or include diagnostics known only at expiry. */
  message: string | (() => string | Error)
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, deadline - performance.now()));
  }).then(() => {
    const failure = typeof message === 'function' ? message() : message;
    throw typeof failure === 'string' ? new Error(failure) : failure;
  });
  try {
    // Promise.race observes pending even when the deadline wins.
    return await Promise.race([pending, expired]);
  } finally {
    clearTimeout(timer);
  }
}
