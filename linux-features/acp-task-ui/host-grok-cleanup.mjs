import { createCredentialCleanupObligations } from './host-credential-cleanup.mjs';

// The Grok wrapper fixes the allowed credential names and launch-root shape.
export function createGrokCleanupObligations(options = {}) {
  return createCredentialCleanupObligations({ ...options, profile: 'grok' });
}
