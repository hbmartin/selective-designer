import { envClient } from '@/platform/env/client';

export const allowRenderingOfflineLoopback = () =>
  envClient.VITE_RENDERING_ALLOW_OFFLINE_LOOPBACK;
