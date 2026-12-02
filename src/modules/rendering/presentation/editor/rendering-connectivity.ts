import { onlineManager } from '@tanstack/react-query';

import { isLocalhostUrl } from '@/platform/env/url-security';

export const canReachRenderingServer = (allowOfflineLoopback = false) =>
  onlineManager.isOnline() ||
  (allowOfflineLoopback &&
    typeof window !== 'undefined' &&
    isLocalhostUrl(window.location.origin));

export const whileRenderingServerReachable = async <T>(
  canReachServer: () => boolean,
  action: () => Promise<T>
) => {
  const offline = { type: 'offline' } as const;
  if (!canReachServer()) return offline;
  let unsubscribe: (() => void) | undefined;
  const disconnected = new Promise<typeof offline>((resolve) => {
    unsubscribe = onlineManager.subscribe(() => {
      if (!canReachServer()) resolve(offline);
    });
  });
  try {
    return await Promise.race([disconnected, action()]);
  } finally {
    unsubscribe?.();
  }
};
