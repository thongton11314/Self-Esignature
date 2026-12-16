// Optional Internet Identity sign-in, on-chain signature records and a
// person's own space. Loaded on demand, only when the Internet Computer
// features are configured, so the plain no-login app never downloads this.
import { AuthClient } from '@icp-sdk/auth/client';
import { safeGetCanisterEnv } from '@icp-sdk/core/agent/canister-env';
import { Principal } from '@icp-sdk/core/principal';
import { SignatureLog } from './log.js';
import { Spaces, MIN_CREATE, LEDGER_FEE, CREATION_FEE, T } from './space.js';
import { Requests } from './requests.js';

const II_CANISTER = 'rdmx6-jaaaa-aaaaa-aaadq-cai';
const SPACE_KEY = 'self-esign:v1:space:';

export function createIcp() {
  const env = import.meta.env;
  const cookieEnv = safeGetCanisterEnv();
  // A build-time ID (any static host) wins; on an ICP-hosted copy the
  // certified-assets canister also hands it over in the ic_env cookie.
  const sharedId = env.VITE_SIGNATURES_CANISTER_ID || cookieEnv?.['PUBLIC_CANISTER_ID:signatures'] || null;
  const local = /^(localhost|127\.0\.0\.1|.*\.localhost)$/.test(location.hostname);
  if (!sharedId && !env.VITE_SPACES) return null;

  // No host: the agent picks the page origin on ICP gateways and localhost,
  // and https://icp-api.io anywhere else (GitHub Pages, Netlify, ...).
  const agentOptions = { rootKey: cookieEnv?.IC_ROOT_KEY };
  const shared = sharedId ? new SignatureLog({ canisterId: sharedId, agentOptions }) : null;
  const spaces = new Spaces({
    agentOptions,
    mainnet: !local,
    loadWasm: async () => {
      const res = await fetch(new URL('space/signatures.wasm.gz', document.baseURI));
      if (!res.ok) throw new Error('Could not load the signature code.');
      return new Uint8Array(await res.arrayBuffer());
    },
  });

  // Mainnet: the agent's built-in root key. Only a local network hands one over (cookie).
  if (!local) delete agentOptions.rootKey;

  const authOptions = { agentOptions };
  // Principals are per origin. Every copy of the app that should give a
  // person the same ID derives it from one fixed origin (see docs/icp.md).
  if (env.VITE_II_DERIVATION_ORIGIN) authOptions.derivationOrigin = env.VITE_II_DERIVATION_ORIGIN;
  if (env.VITE_II_AUTHORIZE_URL) authOptions.identityProvider = { authorizeUrl: env.VITE_II_AUTHORIZE_URL, canisterId: II_CANISTER };
  const auth = new AuthClient(authOptions);
  // A person's ID, and so control of their own space, depends on the sign-in origin. It
  // only stays the same across moves when a fixed derivation origin is set, or the app is
  // served from its own canister (ICP gateway) or locally.
  const stableOrigin = !!env.VITE_II_DERIVATION_ORIGIN || local || /\.(icp0\.io|ic0\.app|icp\.net)$/.test(location.hostname);

  let testIdentity = null;
  const listeners = new Set();
  const notify = () => listeners.forEach((fn) => fn());
  auth.subscribe(notify);

  const identity = async () => testIdentity ?? (await auth.getIdentity());
  const principal = () => {
    if (testIdentity) return testIdentity.getPrincipal().toText();
    return auth.isAuthenticated() ? auth.getPrincipal()?.toText() ?? null : null;
  };

  /** Where this person's signatures go: their own space, else the shared log. */
  const logFor = (spaceId) => new SignatureLog({ canisterId: spaceId, agentOptions });

  const api = {
    sharedId,
    spaces,
    stableOrigin,
    /** Send for signature (lives in the owner's space). */
    requests: new Requests({ agentOptions }),
    local,
    T,
    MIN_CREATE,
    LEDGER_FEE,
    CREATION_FEE,
    principal,
    identity,
    /**
     * Must be called straight from a click so the Internet Identity window may open.
     * @param {'google'|'apple'|'microsoft'|null} provider null shows every sign-in method
     */
    signIn(provider = null) {
      const client = provider ? new AuthClient({ ...authOptions, openIdProvider: provider }) : auth;
      return client.signIn().finally(() => {
        if (client !== auth) client.dispose();
        notify();
      });
    },
    async signOut() {
      testIdentity = null;
      await auth.signOut();
      notify();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    // ------------------------------------------------------------ space
    /** The signed-in person's space ID, from this device or the shared directory. */
    async findSpace() {
      const me = principal();
      if (!me) return null;
      const known = localStorage.getItem(SPACE_KEY + me);
      if (known) return known;
      if (!shared) return null;
      try {
        const [id] = await (await shared.actor(await identity())).mySpace();
        if (id) {
          localStorage.setItem(SPACE_KEY + me, id.toText());
          return id.toText();
        }
      } catch (err) {
        console.warn('Directory lookup failed', err);
      }
      return null;
    },
    rememberSpace(spaceId) {
      localStorage.setItem(SPACE_KEY + principal(), spaceId);
    },
    async createSpace(cycles, progress) {
      const id = await identity();
      const spaceId = await spaces.createSpace(id, cycles, progress);
      api.rememberSpace(spaceId);
      if (shared) {
        progress?.('Remembering it for your other devices…');
        try {
          await (await shared.actor(id)).registerSpace(Principal.fromText(spaceId));
        } catch (err) {
          console.warn('Could not register the space in the directory', err);
        }
      }
      return spaceId;
    },
    async walletBalance() {
      return spaces.walletBalance(await identity());
    },
    async spaceStatus(spaceId) {
      return spaces.status(await identity(), spaceId);
    },
    async upgradeSpace(spaceId, progress) {
      return spaces.upgradeSpace(await identity(), spaceId, progress);
    },
    spaceCodeHashes: () => spaces.codeHashes(),
    async addFunds(spaceId, cycles) {
      return spaces.addFunds(await identity(), spaceId, cycles);
    },
    async buyCycles(usdCents, canisterId = null) {
      return spaces.buyCycles(await identity(), usdCents, canisterId);
    },
    async orderStatus(orderId) {
      return spaces.orderStatus(await identity(), orderId);
    },
    usdPerT: () => spaces.usdPerT(),
    /** The free community canister: public balance and the caller's free uses left today. */
    async community() {
      if (!shared) return null;
      const [balance, quota] = await Promise.all([
        (await shared.reader()).balance(),
        (await shared.actor(await identity())).freeQuota(),
      ]);
      return {
        balance,
        signaturesLeft: Number(quota.signaturesLeft),
        requestsLeft: Number(quota.requestsLeft),
        resetsInSeconds: Number(quota.resetsInSeconds),
      };
    },
    rates: () => spaces.rates(),
    async setImage(spaceId, kind, dataUrl) {
      return spaces.setImage(await identity(), spaceId, kind, dataUrl);
    },
    async getImage(spaceId, kind) {
      return spaces.getImage(await identity(), spaceId, kind);
    },

    // ---------------------------------------------------------- records
    /** Record a signature in the person's space, or in the shared log without one. */
    async attest(documentHash, originalHash, spaceId) {
      const target = spaceId ? logFor(spaceId) : shared;
      if (!target) throw new Error('Set up your space first.');
      return target.attest(await identity(), documentHash, originalHash);
    },
    /** Look a fingerprint up in the given space and in the shared log. */
    async findByHash(hash, spaceId = null) {
      const out = [];
      const seen = new Set();
      for (const [where, log] of [[spaceId, spaceId ? logFor(spaceId) : null], [sharedId, shared]]) {
        if (!log || seen.has(where)) continue;
        seen.add(where);
        try {
          for (const r of await log.findByHash(hash)) out.push({ ...r, log: where });
        } catch (err) {
          if (where === spaceId) throw new Error(`Could not reach the signer's space ${spaceId}.`);
          console.warn(err);
        }
      }
      return out;
    },

    /** Dev builds only: sign with a throwaway local key instead of Internet Identity (automated tests). */
    useTestIdentity: import.meta.env.DEV
      ? async () => {
          const { Ed25519KeyIdentity } = await import('@icp-sdk/core/identity');
          testIdentity = Ed25519KeyIdentity.generate();
          notify();
          return testIdentity.getPrincipal().toText();
        }
      : undefined,
  };
  return api;
}
