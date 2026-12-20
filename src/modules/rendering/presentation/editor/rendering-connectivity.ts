import { onlineManager } from '@tanstack/react-query';

import { isLocalhostUrl } from '@/platform/env/url-security';

export const canReachRenderingServer = (allowOfflineLoopback = false) =>
  onlineManager.isOnline() ||
  (allowOfflineLoopback &&
    typeof window !== 'undefined' &&
    isLocalhostUrl(window.location.origin));
