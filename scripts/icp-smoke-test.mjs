// End-to-end check of the `signatures` canister on a local network.
//   icp network start -d && icp deploy signatures && node scripts/icp-smoke-test.mjs
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { Ed25519KeyIdentity } from '@icp-sdk/core/identity';
import { SignatureLog } from '../src/icp/log.js';

const icp = (...args) => execFileSync('icp', args, { encoding: 'utf8' }).trim();
const { api_url, root_key } = JSON.parse(icp('network', 'status', '--json'));
const canisterId = process.env.SIGNATURES_CANISTER_ID || icp('canister', 'status', 'signatures', '-i');
const log = new SignatureLog({
  canisterId,
  agentOptions: { host: api_url, rootKey: Uint8Array.from(Buffer.from(root_key, 'hex')) },
});

const sha = (s) => createHash('sha256').update(s).digest('hex');
const alice = Ed25519KeyIdentity.generate();
const bob = Ed25519KeyIdentity.generate();
const original = sha(randomBytes(16));
const aliceSigned = sha(randomBytes(16));
const bobSigned = sha(randomBytes(16));

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
};

await check('whoami returns the caller', async () => {
  assert.equal(await log.whoami(alice), alice.getPrincipal().toText());
});

let first;
await check('attest records signer, hashes and IC time', async () => {
  const before = Date.now();
  first = await log.attest(alice, aliceSigned, original);
  assert.equal(first.signer, alice.getPrincipal().toText());
  assert.equal(first.documentHash, aliceSigned);
  assert.equal(first.originalHash, original);
  assert.ok(Math.abs(first.time.getTime() - before) < 120_000, 'timestamp near now');
});

await check('signing the same file again returns the same record', async () => {
  const again = await log.attest(alice, aliceSigned, original);
  assert.equal(again.id, first.id);
});

await check('a second signer of the same original gets its own record', async () => {
  const b = await log.attest(bob, bobSigned, original);
  assert.notEqual(b.id, first.id);
  assert.equal(b.signer, bob.getPrincipal().toText());
});

await check('findByHash finds the signed file', async () => {
  const found = await log.findByHash(aliceSigned);
  assert.equal(found.length, 1);
  assert.equal(found[0].signer, alice.getPrincipal().toText());
});

await check('findByHash on the original lists every signer', async () => {
  const found = await log.findByHash(original);
  assert.deepEqual(found.map((r) => r.signer).sort(), [alice, bob].map((i) => i.getPrincipal().toText()).sort());
});

await check('unknown hash finds nothing', async () => {
  assert.deepEqual(await log.findByHash(sha('nothing')), []);
});

await check('anonymous callers cannot attest', async () => {
  await assert.rejects(log.attest(null, sha('anon'), null));
});

await check('wrong hash length is refused', async () => {
  await assert.rejects(log.attest(alice, 'abcd', null), /32-byte/);
});

await check('one ID gets 30 free records a day on the community canister', async () => {
  const carol = Ed25519KeyIdentity.generate();
  for (let i = 0; i < 30; i++) await log.attest(carol, sha(`carol-${i}-${Math.random()}`), null);
  await assert.rejects(log.attest(carol, sha(`carol-extra-${Math.random()}`), null), /Too many signatures/);
});

console.log(`\n${passed} checks passed against ${canisterId} on ${api_url}`);
