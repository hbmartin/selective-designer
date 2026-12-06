import { useEffect, useState } from 'react';

export function LiveStatus({
  message,
  revision,
}: {
  message: string;
  revision?: number;
}) {
  const [announced, setAnnounced] = useState<{
    message: string;
    revision: number;
  }>();

  useEffect(() => {
    if (revision === undefined) return;
    // Let assistive technology register the empty region before updating it.
    const timer = setTimeout(() => setAnnounced({ message, revision }), 0);
    return () => clearTimeout(timer);
  }, [message, revision]);

  return (
    <p className="sr-only" role="status" aria-atomic="true">
      {announced?.revision === revision && announced?.message === message
        ? message
        : ''}
    </p>
  );
}
