// End-to-end check of a person's own space on a local network: create it from
// their cycles, install, claim, sign, store a signature image, add funds, and
// register it in the shared log's directory.
//   icp network start -d && icp deploy signatures && npm run build:space && node scripts/icp-space-test.mjs
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { Ed25519KeyIdentity } from '@icp-sdk/core/identity';
import { Spaces, T } from '../src/icp/space.js';
import { SignatureLog } from '../src/icp/log.js';

const icp = (...args) => execFileSync('icp', args, { encoding: 'utf8' }).trim();
const { api_url, root_key } = JSON.parse(icp('network', 'status', '--json'));
const agentOptions = { host: api_url, rootKey: Uint8Array.from(Buffer.from(root_key, 'hex')) };
const shared = icp('canister', 'status', 'signatures', '-i');
const spaces = new Spaces({
  agentOptions,
  mainnet: false,
  loadWasm: async () => readFileSync(new URL('../public/space/signatures.wasm.gz', import.meta.url)),
});
const sha = () => createHash('sha256').update(randomBytes(16)).digest('hex');

const alice = Ed25519KeyIdentity.generate();
const mallory = Ed25519KeyIdentity.generate();
let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`ok  ${name}`); };

await check('fund the person\'s cycles account', async () => {
  icp('cycles', 'transfer', '3t', alice.getPrincipal().toText());
  assert.ok((await spaces.walletBalance(alice)) >= 3n * T);
});

let spaceId;
await check('create, install and claim a space', async () => {
  const steps = [];
  spaceId = await spaces.createSpace(alice, 2n * T, (s) => steps.push(s));
  assert.equal(steps.length, 3);
  const st = await spaces.status(alice, spaceId);
  assert.equal(st.owner, alice.getPrincipal().toText());
  assert.ok(st.running && st.cycles > T, `cycles ${st.cycles}`);
});

const log = new SignatureLog({ canisterId: null, agentOptions });
const space = new SignatureLog({ canisterId: null, agentOptions });
await check('only the owner can record signatures in their space', async () => {
  space.canisterId = spaceId;
  const doc = sha();
  const r = await space.attest(alice, doc, sha());
  assert.equal(r.signer, alice.getPrincipal().toText());
  await assert.rejects(space.attest(mallory, sha(), null), /notOwner|not the owner/i);
  assert.equal((await space.findByHash(doc)).length, 1);
});

await check('the owner can save, read, replace and delete their signature', async () => {
  const png1 = `data:image/png;base64,${Buffer.from('first').toString('base64')}`;
  const png2 = `data:image/png;base64,${Buffer.from('second').toString('base64')}`;
  await spaces.setImage(alice, spaceId, 'signature', png1);
  assert.equal((await spaces.getImage(alice, spaceId, 'signature')).dataUrl, png1);
  await spaces.setImage(alice, spaceId, 'signature', png2);
  assert.equal((await spaces.getImage(alice, spaceId, 'signature')).dataUrl, png2);
  assert.equal(await spaces.getImage(mallory, spaceId, 'signature'), null, 'others cannot read it');
  await assert.rejects(spaces.setImage(mallory, spaceId, 'signature', png1), /notOwner/);
  await spaces.setImage(alice, spaceId, 'signature', null);
  assert.equal(await spaces.getImage(alice, spaceId, 'signature'), null);
});

await check('add funds moves cycles from the person into their space', async () => {
  const before = (await spaces.status(alice, spaceId)).cycles;
  await spaces.addFunds(alice, spaceId, T / 2n);
  const after = (await spaces.status(alice, spaceId)).cycles;
  assert.ok(after > before + T / 2n - 10_000_000_000n, `${before} -> ${after}`);
});

await check('nobody else can read the space\'s balance', async () => {
  await assert.rejects(spaces.status(mallory, spaceId));
});

await check('the shared directory remembers the space, and only for its owner', async () => {
  log.canisterId = shared;
  const a = await log.actor(alice);
  assert.deepEqual(await a.registerSpace(Ed25519KeyIdentity.generate().getPrincipal()).catch(() => ({ err: 'x' })) .then((r) => 'err' in r), true);
  const m = await log.actor(mallory);
  assert.ok('err' in (await m.registerSpace(Ed25519KeyIdentity.generate().getPrincipal()).catch(() => ({ err: 1 }))));
  const { Principal } = await import('@icp-sdk/core/principal');
  assert.ok('err' in (await m.registerSpace(Principal.fromText(spaceId))), 'mallory cannot claim alice\'s space');
  assert.ok('ok' in (await a.registerSpace(Principal.fromText(spaceId))));
  assert.equal((await a.mySpace())[0].toText(), spaceId);
});

console.log(`\n${passed} checks passed (space ${spaceId}, shared log ${shared})`);
