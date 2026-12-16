// Optional Internet Identity sign-in and on-chain signature records.
// Loaded on demand, only when a `signatures` canister is configured, so the
// plain no-login app never downloads any of this.
import { AuthClient } from '@icp-sdk/auth/client';
import { safeGetCanisterEnv } from '@icp-sdk/core/agent/canister-env';
import { SignatureLog } from './log.js';

const II_CANISTER = 'rdmx6-jaaaa-aaaaa-aaadq-cai';

export function createIcp() {
  const env = import.meta.env;
  const cookieEnv = safeGetCanisterEnv();
  // A build-time ID (any static host) wins; on an ICP-hosted copy the
  // certified-assets canister also hands it over in the ic_env cookie.
  const canisterId = env.VITE_SIGNATURES_CANISTER_ID || cookieEnv?.['PUBLIC_CANISTER_ID:signatures'];
  if (!canisterId) return null;

  // No host: the agent picks the page origin on ICP gateways and localhost,
  // and https://icp-api.io anywhere else (GitHub Pages, Netlify, ...).
  const agentOptions = { rootKey: cookieEnv?.IC_ROOT_KEY };
  const log = new SignatureLog({ canisterId, agentOptions });

  const authOptions = { agentOptions };
  // Principals are per origin. Every copy of the app that should give a
  // person the same ID derives it from one fixed origin (see docs/icp.md).
  if (env.VITE_II_DERIVATION_ORIGIN) authOptions.derivationOrigin = env.VITE_II_DERIVATION_ORIGIN;
  if (env.VITE_II_AUTHORIZE_URL) authOptions.identityProvider = { authorizeUrl: env.VITE_II_AUTHORIZE_URL, canisterId: II_CANISTER };
  const auth = new AuthClient(authOptions);

  let testIdentity = null;

  return {
    canisterId,
    /** Principal text when signed in, else null. */
    principal() {
      if (testIdentity) return testIdentity.getPrincipal().toText();
      return auth.isAuthenticated() ? auth.getPrincipal()?.toText() ?? null : null;
    },
    /** Must be called straight from a click so the Internet Identity window may open. */
    signIn() {
      return auth.signIn();
    },
    async signOut() {
      testIdentity = null;
      await auth.signOut();
    },
    subscribe(fn) {
      return auth.subscribe(fn);
    },
    async attest(documentHash, originalHash) {
      const identity = testIdentity ?? (await auth.getIdentity());
      return log.attest(identity, documentHash, originalHash);
    },
    findByHash: (hash) => log.findByHash(hash),
    /** Dev builds only: sign with a throwaway local key instead of Internet Identity (automated tests). */
    useTestIdentity: import.meta.env.DEV
      ? async () => {
          const { Ed25519KeyIdentity } = await import('@icp-sdk/core/identity');
          testIdentity = Ed25519KeyIdentity.generate();
          return testIdentity.getPrincipal().toText();
        }
      : undefined,
  };
}
