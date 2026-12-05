import { createFileRoute } from '@tanstack/react-router';

import { handleLocalStorageRequest } from '@/modules/kernel/backend';

/**
 * Signed reads and uploads for the local filesystem object store. Each request
 * is authorised by the signature in its URL, never by the session, because
 * fake model providers fetch these URLs from the server without cookies.
 */
export const Route = createFileRoute('/api/local-storage')({
  server: {
    handlers: {
      GET: ({ request }) => handleLocalStorageRequest(request),
      PUT: ({ request }) => handleLocalStorageRequest(request),
    },
  },
});
