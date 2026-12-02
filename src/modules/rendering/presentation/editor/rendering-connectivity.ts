import { onlineManager } from '@tanstack/react-query';

import { envClient } from '@/platform/env/client';
import { isLocalhostUrl } from '@/platform/env/url-security';

export const canReachRenderingServer = () =>
  onlineManager.isOnline() ||
  (envClient.VITE_RENDERING_ALLOW_OFFLINE_LOOPBACK &&
    typeof window !== 'undefined' &&
    isLocalhostUrl(window.location.origin));
