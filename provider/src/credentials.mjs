// AWS credentials for a long-lived provider process.
//
// The SDK caches credentials until their known expiration. Temporary keys
// written to ~/.aws/credentials carry no expiration, so a provider started
// before the file was refreshed would keep sending the expired keys forever
// ("The security token included in the request is expired"). Re-resolving the
// default chain every few minutes picks up refreshed files and env.
import { defaultProvider } from '@aws-sdk/credential-provider-node';

const REFRESH_MS = 5 * 60_000;

export function refreshingCredentials({ resolve = () => defaultProvider()(), now = () => Date.now() } = {}) {
  return async () => {
    const credentials = await resolve();
    const cap = new Date(now() + REFRESH_MS);
    const expiration = credentials.expiration && credentials.expiration < cap ? credentials.expiration : cap;
    return { ...credentials, expiration };
  };
}
