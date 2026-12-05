/**
 * Props for an element whose own text depends on the current time, such as
 * "3 seconds ago": `<p {...timeDependentText}>…</p>`.
 *
 * The server and the browser produce that text at different moments, so the
 * two rarely agree. Without this, React treats the difference as a failed
 * hydration, throws away the server-rendered tree around it and reports an
 * error. With it React keeps the server's text until the next render, when
 * it shows the current value. The text must be a direct child of the
 * element: the allowance does not reach nested elements.
 */
export const timeDependentText = { suppressHydrationWarning: true } as const;
