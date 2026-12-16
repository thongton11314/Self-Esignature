// Send for signature: a request lives in the owner's own space. Shared by the
// browser app and the Node tests (scripts/icp-requests-test.mjs).
//
// Privacy model
// - The owner's browser encrypts the document and the request details (title,
//   signer names, field layout) with a fresh AES-256-GCM key.
// - The key only travels in the `#` part of the links. Browsers never send
//   that part to any server, so the canister and ICP nodes only see ciphertext.
// - Each signer's link also holds a random secret. The canister keeps only its
//   SHA-256, and binds the link to the first Internet Identity that uses it.
import { Actor, HttpAgent } from '@icp-sdk/core/agent';
import { idlFactory } from './idl.js';
import { bytesToHex, toRecord } from './log.js';

/** Must match CHUNK_BYTES in backend/src/requests.rs. */
export const CHUNK_BYTES = 1_048_576;
const PARALLEL = 4;
const NS_PER_DAY = 86_400_000_000_000n;

// ----------------------------------------------------------------- crypto
const subtle = () => {
  if (!globalThis.crypto?.subtle) throw new Error('Sending for signature needs the app to be opened over https.');
  return globalThis.crypto.subtle;
};
export const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
export const sha256 = async (bytes) => new Uint8Array(await subtle().digest('SHA-256', bytes));

export function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromB64url(text) {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

const importKey = (raw) => subtle().importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

/** iv (12 bytes) followed by the AES-GCM ciphertext. */
export async function encrypt(rawKey, bytes) {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv }, await importKey(rawKey), bytes));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}
export async function decrypt(rawKey, data) {
  try {
    return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: data.slice(0, 12) }, await importKey(rawKey), data.slice(12)));
  } catch {
    throw new Error('This link cannot open the document. It may be incomplete: copy the whole link and try again.');
  }
}
// Access codes. The canister keeps the document key wrapped under a key made
// from the link secret and the code, and only hands it out for the right code
// (5 tries). Node providers see the verifier and the wrapped key, but without
// the link secret they can't guess the code; someone holding a leaked link
// gets 5 guesses at a 6-digit code.
const te = new TextEncoder();
const normCode = (code) => String(code).replace(/\s+/g, '').toUpperCase();
const mix = (tag, secret, code) => {
  const t = te.encode(tag);
  const c = te.encode(normCode(code));
  const out = new Uint8Array(t.length + secret.length + c.length);
  out.set(t);
  out.set(secret, t.length);
  out.set(c, t.length + secret.length);
  return sha256(out);
};
export const codeVerifier = (secret, code) => mix('self-esign/code-verifier/v1:', secret, code);
const codeKek = (secret, code) => mix('self-esign/code-kek/v1:', secret, code);
/** A random 6-digit access code. */
export function newCode() {
  const n = new Uint32Array(1);
  globalThis.crypto.getRandomValues(n);
  return String(n[0] % 1_000_000).padStart(6, '0');
}
async function codeLock(secret, code, key) {
  return { verifier: await codeVerifier(secret, code), wrappedKey: await encrypt(await codeKek(secret, code), key) };
}

const encryptJson = async (key, value) => encrypt(key, new TextEncoder().encode(JSON.stringify(value)));
const decryptJson = async (key, data) => JSON.parse(new TextDecoder().decode(await decrypt(key, data)));

// ------------------------------------------------------------------ links
/**
 * A signer's link: #sign/<space>/<request>/<slot>/<secret>/<key>.
 * The owner's own link uses `owner` instead of the slot and secret.
 */
export function signLink(base, { space, id, slot, secret, key }) {
  // With an access code the key is not in the link at all: '~' marks that.
  return `${base}#sign/${space}/${id}/${slot}/${b64url(secret)}/${key ? b64url(key) : '~'}`;
}
export function ownerLink(base, { space, id, key }) {
  return `${base}#request/${space}/${id}/${b64url(key)}`;
}
/** Reads a link's `#` part. Returns null when it is not a request link. */
export function parseLink(hash) {
  const p = hash.replace(/^#/, '').split('/');
  try {
    if (p[0] === 'sign' && p.length === 6) {
      const key = p[5] === '~' ? null : fromB64url(p[5]);
      return { role: 'signer', space: p[1], id: BigInt(p[2]), slot: Number(p[3]), secret: fromB64url(p[4]), key, needsCode: !key };
    }
    if (p[0] === 'request' && p.length === 4) {
      return { role: 'owner', space: p[1], id: BigInt(p[2]), key: fromB64url(p[3]) };
    }
  } catch { /* malformed */ }
  return null;
}

// ----------------------------------------------------------------- errors
export function requestError(e) {
  const k = Object.keys(e)[0];
  const v = e[k];
  const msg = {
    notOwner: 'Only the owner of this space can do that.',
    notFound: 'This signing request does not exist.',
    badLink: 'This signing link is not valid, or it was replaced by a newer one.',
    expired: 'This signing link has expired. Ask the sender for a new one.',
    closed: 'This signing request is closed.',
    notYourTurn: 'It is not your turn yet: someone before you still has to sign.',
    alreadySigned: 'This has already been signed.',
    wrongSigner: 'This link belongs to another signer. Sign in with the ID that opened it first.',
    signInRequired: 'Sign in with Internet Identity to sign.',
    staleVersion: 'Someone else just signed. Reloading the latest version…',
    incomplete: `The upload is incomplete (${v?.missing} part(s) missing). Try again.`,
    tooLarge: `Too large: the limit is ${Math.round(Number(v?.maxBytes ?? 0) / 1_048_576)} MB.`,
    rateLimited: `Too many actions on this link. Try again in ${Math.ceil(Number(v?.retryAfterSeconds ?? 60) / 60)} min.`,
    invalid: `Refused: ${v}`,
    wrongCode: `That access code is wrong. ${v?.attemptsLeft} tries left.`,
    codeLocked: 'Too many wrong access codes. Ask the sender for a new link.',
    mailFailed: `The email could not be sent: ${v}`,
  }[k];
  const err = new Error(msg || `Refused: ${k}`);
  err.code = k;
  return err;
}
const unwrap = (res) => {
  if ('ok' in res) return res.ok;
  throw requestError(res.err);
};
const opt = (x) => (x === undefined || x === null ? [] : [x]);
const auth = (link) => (link ? [{ slot: BigInt(link.slot), secret: link.secret }] : []);

/** Plain JS view of a request. */
export function toView(v) {
  return {
    id: v.id,
    status: Object.keys(v.status)[0],
    createdAt: new Date(Number(v.createdAt / 1_000_000n)),
    expiresAt: new Date(Number(v.expiresAt / 1_000_000n)),
    originalHash: bytesToHex(v.originalHash),
    currentHash: bytesToHex(v.currentHash),
    version: Number(v.version),
    size: Number(v.size),
    chunkCount: Number(v.chunkCount),
    hasDocument: v.hasDocument,
    meta: v.meta,
    signers: v.signers.map((s) => ({
      slot: Number(s.slot),
      order: Number(s.order),
      state: Object.keys(s.state)[0],
      at: s.at.length ? new Date(Number(s.at[0] / 1_000_000n)) : null,
      by: s.by.length ? s.by[0].toText() : null,
      hash: s.hash.length ? bytesToHex(s.hash[0]) : null,
      boundTo: s.boundTo.length ? s.boundTo[0].toText() : null,
      opened: s.opened,
      hasCode: s.hasCode,
      codeLocked: s.codeLocked,
    })),
    you: v.you.length ? Number(v.you[0]) : null,
    yourTurn: v.yourTurn,
  };
}

export function toEvent(e) {
  return {
    at: new Date(Number(e.at / 1_000_000n)),
    atNs: e.at,
    kind: Object.keys(e.kind)[0],
    slot: e.slot.length ? Number(e.slot[0]) : null,
    by: e.by.length ? e.by[0].toText() : null,
    hash: e.hash.length ? bytesToHex(e.hash[0]) : null,
    version: Number(e.version),
  };
}

async function inParallel(n, fn) {
  let next = 0;
  const worker = async () => {
    while (next < n) {
      const i = next++;
      await fn(i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, n) }, worker));
}

// ----------------------------------------------------------------- client
export class Requests {
  /** @param {{ agentOptions?: object }} o */
  constructor({ agentOptions = {} } = {}) {
    this.agentOptions = agentOptions;
    this.agents = new Map();
  }

  async actor(identity, space) {
    const who = identity ? identity.getPrincipal().toText() : 'anonymous';
    let agent = this.agents.get(who);
    if (!agent) {
      agent = HttpAgent.create({ ...this.agentOptions, ...(identity ? { identity } : {}) });
      this.agents.set(who, agent);
    }
    return Actor.createActor(idlFactory, { agent: await agent, canisterId: space });
  }

  /**
   * Encrypts and uploads the document, then opens the request.
   * @param {object} identity the owner
   * @param {string} space the owner's space
   * @param {object} o
   * @param {Uint8Array} o.bytes the PDF as it should be signed
   * @param {object} o.meta title, signer names and field layout (encrypted too)
   * @param {{order:number, expected?:import('@icp-sdk/core/principal').Principal, code?:string}[]} o.signers
   *   code: an access code the signer needs besides the link; the key then stays out of their link
   * @param {number} o.days how long the links work
   */
  async create(identity, space, { bytes, meta, signers, days = 14 }, progress = () => {}) {
    const a = await this.actor(identity, space);
    const key = randomBytes(32);
    const secrets = signers.map(() => randomBytes(24));
    const cipher = await encrypt(key, bytes);
    const chunkCount = Math.ceil(cipher.length / CHUNK_BYTES);
    const id = unwrap(
      await a.createRequest({
        originalHash: await sha256(bytes),
        size: BigInt(cipher.length),
        chunkCount: BigInt(chunkCount),
        meta: await encryptJson(key, meta),
        expiresAt: BigInt(Date.now()) * 1_000_000n + BigInt(days) * NS_PER_DAY,
        signers: await Promise.all(
          signers.map(async (s, i) => ({
            order: BigInt(s.order),
            secretHash: await sha256(secrets[i]),
            expected: opt(s.expected),
            code: s.code ? [await codeLock(secrets[i], s.code, key)] : [],
          })),
        ),
      }),
    );
    let done = 0;
    await inParallel(chunkCount, async (i) => {
      unwrap(await a.putChunk(id, [], BigInt(i), BigInt(chunkCount), cipher.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES)));
      progress(`Uploading the encrypted document… ${Math.round((++done / chunkCount) * 100)}%`);
    });
    const view = toView(unwrap(await a.sendRequest(id)));
    return { id, key, view, links: secrets.map((secret, slot) => ({ slot, secret, code: signers[slot].code || null })) };
  }

  /** The request as the owner (link null) or a signer sees it, with its details decrypted. Free (query). */
  async open(identity, space, id, link, key) {
    const view = toView(unwrap(await (await this.actor(identity, space)).openRequest(BigInt(id), auth(link))));
    view.details = await decryptJson(key, view.meta);
    return view;
  }

  /** Gets the document key for a link that needs an access code. */
  async unlock(identity, space, id, link, code) {
    const a = await this.actor(identity, space);
    const wrapped = unwrap(await a.unlockKey(BigInt(id), auth(link)[0], await codeVerifier(link.secret, code)));
    return decrypt(await codeKek(link.secret, code), wrapped);
  }

  /** Logs that the signer opened the link and binds it to them if signed in. */
  async recordOpen(identity, space, id, link, key) {
    const view = toView(unwrap(await (await this.actor(identity, space)).recordOpen(BigInt(id), auth(link)[0])));
    view.details = await decryptJson(key, view.meta);
    return view;
  }

  /**
   * Downloads and decrypts the current version. Free (queries).
   * `expectedHash` (hex, the request's currentHash) is checked against the decrypted file:
   * every signer holds the same key, so the fingerprint on record is what proves which
   * version this is.
   */
  async download(identity, space, id, link, key, chunkCount, expectedHash, progress = () => {}) {
    if (!expectedHash) throw new Error('download needs the expected fingerprint');
    const a = await this.actor(identity, space);
    const parts = new Array(chunkCount);
    let done = 0;
    await inParallel(chunkCount, async (i) => {
      parts[i] = unwrap(await a.getChunk(BigInt(id), auth(link), BigInt(i)));
      progress(`Downloading… ${Math.round((++done / chunkCount) * 100)}%`);
    });
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    const plain = await decrypt(key, all);
    if (bytesToHex(await sha256(plain)) !== expectedHash.toLowerCase()) {
      const err = new Error('This copy does not match the fingerprint recorded on the Internet Computer. Do not sign it; tell the sender.');
      err.code = 'hashMismatch';
      throw err;
    }
    return plain;
  }

  /**
   * Uploads the signed version and records the signature.
   * Throws with code 'staleVersion' when someone else signed first: reload and redo.
   */
  async sign(identity, space, id, link, key, { baseVersion, bytes }, progress = () => {}) {
    const a = await this.actor(identity, space);
    const cipher = await encrypt(key, bytes);
    const total = Math.ceil(cipher.length / CHUNK_BYTES);
    const l = auth(link);
    const part = (i) => cipher.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
    // Chunk 0 starts the upload, so it goes first.
    unwrap(await a.putChunk(BigInt(id), l, 0n, BigInt(total), part(0)));
    let done = 1;
    await inParallel(total - 1, async (j) => {
      unwrap(await a.putChunk(BigInt(id), l, BigInt(j + 1), BigInt(total), part(j + 1)));
      progress(`Uploading your signed copy… ${Math.round((++done / total) * 100)}%`);
    });
    const hash = await sha256(bytes);
    return toRecord(unwrap(await a.signRequest(BigInt(id), l[0], BigInt(baseVersion), hash)));
  }

  async decline(identity, space, id, link) {
    unwrap(await (await this.actor(identity, space)).declineRequest(BigInt(id), auth(link)[0]));
  }

  /** The audit trail, oldest first. Free (query). */
  async audit(identity, space, id, link = null) {
    return unwrap(await (await this.actor(identity, space)).auditTrail(BigInt(id), auth(link))).map(toEvent);
  }

  /** The owner's requests, newest first, with details decrypted where the key is known. */
  async list(identity, space, keyFor = () => null) {
    const rows = await (await this.actor(identity, space)).listRequests(0n, 100n);
    return Promise.all(
      rows.map(async (r) => {
        const key = keyFor(r.id);
        let details = null;
        if (key) try { details = await decryptJson(key, r.meta); } catch { /* wrong key */ }
        return {
          id: r.id,
          status: Object.keys(r.status)[0],
          createdAt: new Date(Number(r.createdAt / 1_000_000n)),
          expiresAt: new Date(Number(r.expiresAt / 1_000_000n)),
          signed: Number(r.signed),
          signers: Number(r.signers),
          details,
        };
      }),
    );
  }

  async revoke(identity, space, id) {
    unwrap(await (await this.actor(identity, space)).revokeRequest(BigInt(id)));
  }

  /** Issues a new link for one signer; the old one stops working. */
  async replaceLink(identity, space, id, slot, { key = null, code = null } = {}) {
    const secret = randomBytes(24);
    const lock = code ? [await codeLock(secret, code, key)] : [];
    unwrap(await (await this.actor(identity, space)).replaceLink(BigInt(id), BigInt(slot), await sha256(secret), lock));
    return { slot, secret, code };
  }

  /** Email settings of a space or the community canister (never includes the key). */
  async mailer(space) {
    const m = (await (await this.actor(null, space)).mailer())[0];
    return m ? { kind: Object.keys(m.kind)[0], url: m.url, from: m.from, appUrl: m.appUrl[0] ?? null } : null;
  }

  /** Owner of a space: set or clear the email service. */
  async setMailer(identity, space, cfg) {
    const arg = cfg ? [{ kind: { [cfg.kind]: null }, url: cfg.url, apiKey: cfg.apiKey, from: cfg.from, appUrl: opt(cfg.appUrl) }] : [];
    unwrap(await (await this.actor(identity, space)).setMailer(arg));
  }

  /**
   * Emails one signer their link. The text must hold that signer's own keyless (access-code)
   * link, starting with the app address set with the mailer. The community canister sends
   * its own fixed text around the link instead of `subject` and `text`.
   */
  async sendInvite(identity, space, id, slot, { to, subject, text }) {
    unwrap(await (await this.actor(identity, space)).sendInvite(BigInt(id), BigInt(slot), { to, subject, text }));
  }

  async extend(identity, space, id, days) {
    unwrap(await (await this.actor(identity, space)).extendRequest(BigInt(id), BigInt(Date.now()) * 1_000_000n + BigInt(days) * NS_PER_DAY));
  }

  async deleteDocument(identity, space, id) {
    unwrap(await (await this.actor(identity, space)).deleteDocument(BigInt(id)));
  }

  async callCosts(space) {
    return (await (await this.actor(null, space)).callCosts()).map((c) => ({
      method: c.method,
      calls: Number(c.calls),
      avg: Math.round(Number(c.totalInstructions) / Math.max(1, Number(c.calls))),
      max: Number(c.maxInstructions),
    }));
  }
}
