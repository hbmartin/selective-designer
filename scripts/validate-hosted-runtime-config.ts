import { validateHostedRuntimeConfig } from '@/modules/kernel/backend';

try {
  validateHostedRuntimeConfig();
} catch (error) {
  console.error(
    error instanceof Error
      ? error.message
      : 'Invalid hosted runtime configuration'
  );
  process.exitCode = 1;
}
