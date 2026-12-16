// A person's own "space": a canister they create, pay for and control, running
// the same signatures code in owner mode. Everything here runs in the browser
// as the signed-in person; the app's developer is not involved and pays nothing.
import { Actor, HttpAgent } from '@icp-sdk/core/agent';
import { Principal } from '@icp-sdk/core/principal';
import { idlFactory } from './idl.js';
import { cyclesLedgerIdl, managementIdl, cyclePayIdl, cmcIdl } from './system-idl.js';

export const CYCLES_LEDGER = 'um5iw-rqaaa-aaaaq-qaaba-cai';
export const CYCLEPAY = '2bwus-iiaaa-aaaac-bee3a-cai';
export const CMC = 'rkp4c-7iaaa-aaaaa-aaaca-cai';
/** Protocol fee to create a canister on a 13-node subnet (cycles). */
export const CREATION_FEE = 500_000_000_000n;
export const LEDGER_FEE = 100_000_000n; // cycles-ledger fee per create or withdraw
export const T = 1_000_000_000_000n;
/** Least a new space should start with: 0.5T creation fee plus room to run. */
export const MIN_CREATE = 800_000_000_000n;
const FALLBACK_USD_PER_T = 1.36; // 1T cycles = 1 XDR

const EMPTY_ARGS = new Uint8Array([0x44, 0x49, 0x44, 0x4c, 0x00, 0x00]); // Candid "()"

const unwrap = (res, what) => {
  if ('ok' in res) return res.ok;
  if ('Ok' in res) return res.Ok;
  const e = res.err ?? res.Err;
  throw new Error(`${what}: ${Object.keys(e)[0]}${typeof Object.values(e)[0] === 'object' ? ` ${JSON.stringify(Object.values(e)[0], (k, v) => (typeof v === 'bigint' ? v.toString() : v))}` : ''}`);
};

export class Spaces {
  /** @param {{agentOptions: object, loadWasm: () => Promise<Uint8Array>, mainnet: boolean}} o */
  constructor({ agentOptions = {}, loadWasm, mainnet = true }) {
    this.agentOptions = agentOptions;
    this.loadWasm = loadWasm;
    this.mainnet = mainnet;
  }

  async agent(identity) {
    return HttpAgent.create({ ...this.agentOptions, ...(identity ? { identity } : {}) });
  }

  async cyclesLedger(identity) {
    return Actor.createActor(cyclesLedgerIdl, { agent: await this.agent(identity), canisterId: CYCLES_LEDGER });
  }

  async management(identity) {
    return Actor.createActor(managementIdl, {
      agent: await this.agent(identity),
      canisterId: Principal.managementCanister(),
      callTransform: (_m, args) => ({ effectiveCanisterId: args[0].canister_id }),
      queryTransform: (_m, args) => ({ effectiveCanisterId: args[0].canister_id }),
    });
  }

  async space(identity, spaceId) {
    return Actor.createActor(idlFactory, { agent: await this.agent(identity), canisterId: spaceId });
  }

  /** Cycles waiting in the person's cycles-ledger account. */
  async walletBalance(identity) {
    const l = await this.cyclesLedger(identity);
    return l.icrc1_balance_of({ owner: identity.getPrincipal(), subaccount: [] });
  }

  /**
   * Live prices from the network itself: US dollars per trillion cycles
   * (CyclePay's XDR rate; 1T cycles = 1 XDR) and trillion cycles per ICP
   * (the Cycles Minting Canister's ICP/XDR rate).
   */
  async rates() {
    const [usdPerT, tPerIcp] = await Promise.all([
      this.usdPerT(),
      (async () => {
        try {
          const cmc = Actor.createActor(cmcIdl, { agent: await this.agent(null), canisterId: CMC });
          const r = await cmc.get_icp_xdr_conversion_rate();
          return Number(r.data.xdr_permyriad_per_icp) / 10000;
        } catch {
          return null;
        }
      })(),
    ]);
    return { usdPerT, tPerIcp, live: this.mainnet };
  }

  /** US dollars per trillion cycles, from CyclePay on mainnet. */
  async usdPerT() {
    if (!this.mainnet) return FALLBACK_USD_PER_T;
    try {
      const gw = Actor.createActor(cyclePayIdl, { agent: await this.agent(null), canisterId: CYCLEPAY });
      const r = await gw.get_xdr_rate_status();
      return Number(r.xdr_usd_x10000) / 10000;
    } catch {
      return FALLBACK_USD_PER_T;
    }
  }

  /**
   * Start a card payment with CyclePay. The cycles go to the person's own
   * cycles-ledger account (destination null) or straight into a canister.
   * @returns {{orderId: string, paymentUrl: string, netUsdCents: number}}
   */
  async buyCycles(identity, usdCents, canisterId = null) {
    if (!this.mainnet) throw new Error('Card payments only work on the Internet Computer mainnet.');
    const gw = Actor.createActor(cyclePayIdl, { agent: await this.agent(identity), canisterId: CYCLEPAY });
    const o = unwrap(
      await gw.create_order({
        destination: canisterId ? { Canister: Principal.from(canisterId) } : { Ledger: null },
        beneficiary: [],
        project_id: [],
        amount_usd_cents: BigInt(usdCents),
        confirm_system_canister: [],
      }),
      'CyclePay refused the order',
    );
    return { orderId: o.order_id, paymentUrl: o.payment_url, netUsdCents: Number(o.net_usd_cents) };
  }

  async orderStatus(identity, orderId) {
    const gw = Actor.createActor(cyclePayIdl, { agent: await this.agent(identity), canisterId: CYCLEPAY });
    const [s] = await gw.order_status(orderId);
    return s ? { status: Object.keys(s.status)[0], detail: s.detail[0] ?? null, cycles: s.cycles_delivered[0] ?? null } : null;
  }

  /**
   * Create the person's space from their cycles balance, install the
   * signatures code and make them its owner. They are the only controller.
   * @param {(step: string) => void} [progress]
   */
  async createSpace(identity, cycles, progress = () => {}) {
    const me = identity.getPrincipal();
    progress('Creating your space…');
    const ledger = await this.cyclesLedger(identity);
    const created = unwrap(
      await ledger.create_canister({
        from_subaccount: [],
        created_at_time: [],
        amount: cycles,
        creation_args: [{
          settings: [{
            controllers: [[me]],
            compute_allocation: [], memory_allocation: [], freezing_threshold: [], reserved_cycles_limit: [],
            wasm_memory_limit: [], wasm_memory_threshold: [], log_visibility: [], environment_variables: [],
          }],
          subnet_selection: [],
        }],
      }),
      'Could not create your space',
    );
    const spaceId = created.canister_id.toText();
    await this.installSpace(identity, spaceId, progress);
    return spaceId;
  }

  /** SHA-256 (hex) of the space code this copy of the app ships, gzipped and plain. */
  async codeHashes() {
    const gz = await this.loadWasm();
    const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
    const out = [await hex(gz)];
    if (typeof DecompressionStream !== 'undefined') {
      try {
        const plain = await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
        out.push(await hex(plain));
      } catch { /* not gzipped */ }
    }
    return out;
  }

  /**
   * Moves a space the person controls to the code this app ships. Its records, requests
   * and audit trails stay (they live in stable memory). Checks the module hash afterwards.
   */
  async upgradeSpace(identity, spaceId, progress = () => {}) {
    progress('Updating your space…');
    const wasm = await this.loadWasm();
    const mgmt = await this.management(identity);
    await mgmt.install_code({
      mode: { upgrade: [{ skip_pre_upgrade: [], wasm_memory_persistence: [] }] },
      canister_id: Principal.from(spaceId),
      wasm_module: wasm,
      arg: EMPTY_ARGS,
      sender_canister_version: [],
    });
    const st = await this.status(identity, spaceId);
    if (!(await this.codeHashes()).includes(st.moduleHash)) throw new Error('The update did not take: your space runs other code than this app ships.');
    progress('Your space is up to date.');
  }

  /** Install the code into an empty canister the person controls, then claim it. */
  async installSpace(identity, spaceId, progress = () => {}) {
    progress('Installing the signature code…');
    const wasm = await this.loadWasm();
    const mgmt = await this.management(identity);
    await mgmt.install_code({
      mode: { install: null },
      canister_id: Principal.from(spaceId),
      wasm_module: wasm,
      arg: EMPTY_ARGS,
      sender_canister_version: [],
    });
    progress('Making you its owner…');
    const space = await this.space(identity, spaceId);
    unwrap(await space.claim(), 'Could not claim your space');
  }

  /** Move cycles from the person's cycles-ledger account into their space. */
  async addFunds(identity, spaceId, cycles) {
    const ledger = await this.cyclesLedger(identity);
    unwrap(
      await ledger.withdraw({ amount: cycles, from_subaccount: [], to: Principal.from(spaceId), created_at_time: [] }),
      'Could not add funds',
    );
  }

  /** Balance and usage of a space the person controls. */
  async status(identity, spaceId) {
    const mgmt = await this.management(identity);
    const s = await mgmt.canister_status({ canister_id: Principal.from(spaceId) });
    const info = await (await this.space(identity, spaceId)).info();
    return {
      cycles: s.cycles,
      burnPerDay: s.idle_cycles_burned_per_day,
      memoryBytes: Number(s.memory_size),
      running: 'running' in s.status,
      moduleHash: s.module_hash[0] ? [...s.module_hash[0]].map((x) => x.toString(16).padStart(2, '0')).join('') : null,
      owner: info.owner[0]?.toText() ?? null,
      total: Number(info.total),
      hasSignature: info.hasSignature,
    };
  }

  async setImage(identity, spaceId, kind, dataUrl) {
    const space = await this.space(identity, spaceId);
    let image = [];
    if (dataUrl) {
      const [head, b64] = dataUrl.split(',');
      const mime = head.match(/data:([^;]+)/)[1];
      image = [{ data: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), mime }];
    }
    unwrap(await space.setImage({ [kind]: null }, image), 'Could not save your signature');
  }

  async getImage(identity, spaceId, kind) {
    const space = await this.space(identity, spaceId);
    const [img] = await space.getImage({ [kind]: null });
    if (!img) return null;
    let bin = '';
    const bytes = img.data instanceof Uint8Array ? img.data : Uint8Array.from(img.data);
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { dataUrl: `data:${img.mime};base64,${btoa(bin)}`, updatedAt: new Date(Number(img.updatedAt / 1_000_000n)) };
  }
}
