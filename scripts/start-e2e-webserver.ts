import type { IncomingMessage, ServerResponse } from 'node:http';

import { runE2EWebserverCommand } from '../tests/server/e2e-webserver';

await runE2EWebserverCommand({
  viteConfig: {
    plugins: [
      {
        name: 'e2e-client-disconnect',
        configureServer(server) {
          return () => {
            server.middlewares.use(
              (
                error: unknown,
                request: IncomingMessage,
                _response: ServerResponse,
                next: (error?: unknown) => void
              ) => {
                // A closed request only belongs to the departing test.
                // Vite would broadcast its error overlay to the next document.
                if (
                  request.aborted &&
                  request.socket.destroyed &&
                  error instanceof Error &&
                  error.message === 'aborted' &&
                  'code' in error &&
                  error.code === 'ECONNRESET'
                ) {
                  server.config.logger.info(
                    'E2E client disconnected during its request.'
                  );
                  return;
                }
                next(error);
              }
            );
          };
        },
      },
    ],
  },
});
