// Talks to the `signatures` canister. Shared by the browser app and the Node smoke test.
import { Actor, HttpAgent } from '@icp-sdk/core/agent';
import { idlFactory } from './idl.js';

export const hexToBytes = (hex) => Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16)));
export const bytesToHex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

/** Plain JS view of a record returned by the canister. */
export function toRecord(r) {
  return {
    id: Number(r.id),
    signer: r.signer.toText(),
    documentHash: bytesToHex(r.documentHash),
    originalHash: r.originalHash.length ? bytesToHex(r.originalHash[0]) : null,
    time: new Date(Number(r.timestamp / 1_000_000n)),
  };
}

export class SignatureLog {
  /**
   * @param {object} o
   * @param {string} o.canisterId
   * @param {object} [o.agentOptions] passed to HttpAgent.create (rootKey, host)
   */
  constructor({ canisterId, agentOptions = {} }) {
    this.canisterId = canisterId;
    this.agentOptions = agentOptions;
    this.anon = null;
  }

  async actor(identity) {
    const agent = await HttpAgent.create({ ...this.agentOptions, ...(identity ? { identity } : {}) });
    return Actor.createActor(idlFactory, { agent, canisterId: this.canisterId });
  }

  async reader() {
    this.anon ??= this.actor(null);
    return this.anon;
  }

  /** Record that `identity` signed the file with this SHA-256. Throws with a readable message on failure. */
  async attest(identity, documentHashHex, originalHashHex) {
    const a = await this.actor(identity);
    const res = await a.attest(hexToBytes(documentHashHex), originalHashHex ? [hexToBytes(originalHashHex)] : []);
    if ('ok' in res) return toRecord(res.ok);
    const e = res.err;
    if ('anonymousCaller' in e) throw new Error('Sign in with Internet Identity first.');
    if ('notOwner' in e) throw new Error('This space belongs to someone else (not the owner).');
    if ('rateLimited' in e) throw new Error(`Too many signatures from this ID. Try again in ${Math.ceil(Number(e.rateLimited.retryAfterSeconds) / 60)} min.`);
    throw new Error(`The signature log refused this file: ${e.invalidHash}`);
  }

  async findByHash(hashHex) {
    const a = await this.reader();
    const out = [];
    for (let offset = 0; ; offset += 100) {
      const page = await a.findByHash(hexToBytes(hashHex), BigInt(offset), 100n);
      out.push(...page.map(toRecord));
      if (page.length < 100 || out.length >= 1000) return out;
    }
  }

  async whoami(identity) {
    return (await (await this.actor(identity)).whoami()).toText();
  }
}
