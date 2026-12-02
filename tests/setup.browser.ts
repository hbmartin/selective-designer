import { afterEach, vi } from 'vitest';
import { cleanup } from 'vitest-browser-react';

import '@/platform/styles/app.css';

vi.mock('@/platform/env/client', () => ({
  envClient: {
    VITE_BASE_URL: 'http://localhost:3000',
    VITE_ENV_COLOR: 'gold',
    VITE_ENV_EMOJI: undefined,
    VITE_ENV_NAME: 'TEST',
    VITE_VISUAL_TEST: false,
    get VITE_RENDERING_ALLOW_OFFLINE_LOOPBACK() {
      return false;
    },
    VITE_S3_BUCKET_URL: 'http://127.0.0.1:9000/default',
  },
}));

afterEach(cleanup);
