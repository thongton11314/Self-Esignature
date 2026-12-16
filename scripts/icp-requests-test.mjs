// End-to-end check of "send for signature" on a local network: the owner sends
// an encrypted document from their space, signers sign in order in their own
// "browsers" (separate identities), and every step lands in the audit trail.
//   icp network start -d && icp deploy signatures && npm run build:space && npm run icp:requests-test
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { Ed25519KeyIdentity } from '@icp-sdk/core/identity';
import { Spaces, T } from '../src/icp/space.js';
import { SignatureLog } from '../src/icp/log.js';
import { Requests, parseLink, signLink, ownerLink, randomBytes, sha256, encrypt, CHUNK_BYTES } from '../src/icp/requests.js';
import { bytesToHex } from '../src/icp/log.js';

const icp = (...args) => execFileSync('icp', args, { encoding: 'utf8' }).trim();
const { api_url, root_key } = JSON.parse(icp('network', 'status', '--json'));
const agentOptions = { host: api_url, rootKey: Uint8Array.from(Buffer.from(root_key, 'hex')) };
const spaces = new Spaces({
  agentOptions,
  mainnet: false,
  loadWasm: async () => readFileSync(new URL('../public/space/signatures.wasm.gz', import.meta.url)),
});
const req = new Requests({ agentOptions });

const [alice, bob, dave, carol, mallory] = Array.from({ length: 5 }, () => Ed25519KeyIdentity.generate());
let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`ok  ${name}`); };
const code = (c) => (err) => err.code === c || assert.fail(`expected ${c}, got ${err.code}: ${err.message}`);

// A fake "PDF" bigger than two chunks, so uploads and downloads are chunked.
const doc = new Uint8Array(2 * CHUNK_BYTES + 12345);
doc.set(new TextEncoder().encode('%PDF-1.7 secret contract text'));
for (let i = 64; i < doc.length; i++) doc[i] = i % 251;
const stamp = (bytes, who) => {
  const out = new Uint8Array(bytes.length + 32);
  out.set(bytes);
  out.set(new TextEncoder().encode(`signed by ${who}`.padEnd(32)), bytes.length);
  return out;
};

let space;
await check('the owner has a space', async () => {
  icp('cycles', 'transfer', '3t', alice.getPrincipal().toText());
  space = await spaces.createSpace(alice, 2n * T, () => {});
});

const meta = { v: 1, title: 'Lease', signers: [{ name: 'Bob' }, { name: 'Dave' }, { name: 'Carol' }], fields: [{ signer: 0, type: 'signature', page: 1, x: 0.1, y: 0.8, w: 0.3, h: 0.05 }] };
let sent;
await check('only the owner can send from a space', async () => {
  await assert.rejects(
    req.create(mallory, space, { bytes: doc, meta, signers: [{ order: 1 }] }),
    /notOwner|refused|rejected/, // inspect_message turns non-owners away before they cost anything
  );
  // Bob and Dave sign first, in any order; Carol signs last.
  sent = await req.create(alice, space, { bytes: doc, meta, signers: [{ order: 1 }, { order: 1 }, { order: 2 }], days: 7 });
  assert.equal(sent.view.status, 'open');
  assert.equal(sent.view.chunkCount, 3);
  assert.equal(sent.view.originalHash, bytesToHex(await sha256(doc)));
});

const base = 'https://example.app/';
const links = () => sent.links.map((l) => parseLink(new URL(signLink(base, { space, id: sent.id, ...l, key: sent.key })).hash));
let [bobL, daveL, carolL] = [];
await check('links round-trip and keep the key out of the server-visible URL', async () => {
  [bobL, daveL, carolL] = links();
  const url = new URL(signLink(base, { space, id: sent.id, ...sent.links[0], key: sent.key }));
  assert.equal(url.pathname + url.search, '/', 'nothing secret before the #');
  assert.deepEqual(bobL.key, sent.key);
  const o = parseLink(new URL(ownerLink(base, { space, id: sent.id, key: sent.key })).hash);
  assert.equal(o.role, 'owner');
});

await check('the canister only holds ciphertext', async () => {
  const raw = await (await req.actor(null, space)).getChunk(sent.id, [{ slot: 0n, secret: bobL.secret }], 0n);
  const text = Buffer.from(raw.ok).toString('latin1');
  assert.ok(!text.includes('%PDF') && !text.includes('secret contract'));
});

await check('a wrong secret or slot is refused', async () => {
  await assert.rejects(req.open(null, space, sent.id, { slot: 0, secret: randomBytes(24) }, sent.key), code('badLink'));
  await assert.rejects(req.open(null, space, sent.id, { slot: 1, secret: bobL.secret }, sent.key), code('badLink'));
  await assert.rejects(req.open(null, space, sent.id, null, sent.key), code('notOwner'));
});

await check('Bob opens his link before signing in, then signs in: the link binds to him', async () => {
  const v0 = await req.recordOpen(null, space, sent.id, bobL, sent.key);
  assert.equal(v0.details.title, 'Lease');
  assert.equal(v0.yourTurn, true);
  const v1 = await req.recordOpen(bob, space, sent.id, bobL, sent.key);
  assert.equal(v1.signers[0].boundTo, bob.getPrincipal().toText());
});

await check('someone with a forwarded link can no longer read or sign', async () => {
  await assert.rejects(req.open(mallory, space, sent.id, bobL, sent.key), code('wrongSigner'));
  await assert.rejects(req.open(null, space, sent.id, bobL, sent.key), code('wrongSigner'));
  await assert.rejects(req.sign(mallory, space, sent.id, bobL, sent.key, { baseVersion: 0, bytes: stamp(doc, 'mallory') }), code('wrongSigner'));
});

await check('Carol cannot sign before Bob and Dave', async () => {
  await assert.rejects(req.sign(carol, space, sent.id, carolL, sent.key, { baseVersion: 0, bytes: stamp(doc, 'carol') }), code('notYourTurn'));
});

let bobSigned;
await check('Bob and Dave sign in parallel; the slower one redoes on the new version', async () => {
  const v = await req.open(bob, space, sent.id, bobL, sent.key);
  const got = await req.download(bob, space, sent.id, bobL, sent.key, v.chunkCount, v.currentHash);
  assert.deepEqual(got, doc, 'Bob decrypts the exact document');
  // Dave uploads against version 0 too, but Bob finishes first.
  const daveView = await req.recordOpen(dave, space, sent.id, daveL, sent.key);
  bobSigned = stamp(got, 'bob');
  const rec = await req.sign(bob, space, sent.id, bobL, sent.key, { baseVersion: v.version, bytes: bobSigned });
  assert.equal(rec.signer, bob.getPrincipal().toText());
  assert.equal(rec.documentHash, bytesToHex(await sha256(bobSigned)));
  assert.equal(rec.originalHash, v.originalHash);
  await assert.rejects(req.sign(dave, space, sent.id, daveL, sent.key, { baseVersion: daveView.version, bytes: stamp(doc, 'dave') }), code('staleVersion'));
  const v2 = await req.open(dave, space, sent.id, daveL, sent.key);
  assert.equal(v2.version, 1);
  const latest = await req.download(dave, space, sent.id, daveL, sent.key, v2.chunkCount, v2.currentHash);
  assert.deepEqual(latest, bobSigned, 'Dave gets Bob\'s signed copy');
  await req.sign(dave, space, sent.id, daveL, sent.key, { baseVersion: 1, bytes: stamp(latest, 'dave') });
  await assert.rejects(req.sign(bob, space, sent.id, bobL, sent.key, { baseVersion: 2, bytes: bobSigned }), code('alreadySigned'));
});

let finalBytes;
await check('Carol signs last and the request completes', async () => {
  const v = await req.recordOpen(carol, space, sent.id, carolL, sent.key);
  assert.equal(v.yourTurn, true);
  const latest = await req.download(carol, space, sent.id, carolL, sent.key, v.chunkCount, v.currentHash);
  finalBytes = stamp(latest, 'carol');
  await req.sign(carol, space, sent.id, carolL, sent.key, { baseVersion: v.version, bytes: finalBytes });
  const done = await req.open(alice, space, sent.id, null, sent.key);
  assert.equal(done.status, 'completed');
  assert.equal(done.currentHash, bytesToHex(await sha256(finalBytes)));
  assert.deepEqual(await req.download(alice, space, sent.id, null, sent.key, done.chunkCount, done.currentHash), finalBytes);
});

await check('the audit trail has every step, time-stamped, in order', async () => {
  const trail = await req.audit(alice, space, sent.id);
  const kinds = trail.map((e) => e.kind);
  assert.deepEqual(kinds, ['created', 'sent', 'opened', 'opened', 'signed', 'signed', 'opened', 'signed', 'completed']);
  for (let i = 1; i < trail.length; i++) assert.ok(trail[i].atNs >= trail[i - 1].atNs);
  const signedBy = trail.filter((e) => e.kind === 'signed').map((e) => e.by);
  assert.deepEqual(signedBy, [bob, dave, carol].map((x) => x.getPrincipal().toText()));
  assert.equal(trail.at(-1).hash, bytesToHex(await sha256(finalBytes)));
  // Signers can read the trail too; strangers cannot.
  assert.equal((await req.audit(carol, space, sent.id, carolL)).length, trail.length);
  await assert.rejects(req.audit(mallory, space, sent.id), code('notOwner'));
});

await check('Verify finds each signer\'s record by the file fingerprint', async () => {
  const log = new SignatureLog({ canisterId: space, agentOptions });
  const recs = await log.findByHash(bytesToHex(await sha256(finalBytes)));
  assert.equal(recs.length, 1);
  assert.equal(recs[0].signer, carol.getPrincipal().toText());
  assert.equal((await log.findByHash(bytesToHex(await sha256(bobSigned)))).length, 2, 'as Bob\'s signed file and as Dave\'s original');
});

await check('the owner lists requests, and can delete the finished document', async () => {
  const rows = await req.list(alice, space, (id) => (id === sent.id ? sent.key : null));
  assert.equal(rows[0].status, 'completed');
  assert.equal(rows[0].details.title, 'Lease');
  assert.deepEqual(await req.list(mallory, space), []);
  await req.deleteDocument(alice, space, sent.id);
  const v = await req.open(alice, space, sent.id, null, sent.key);
  assert.equal(v.hasDocument, false);
  assert.equal((await req.audit(alice, space, sent.id)).at(-1).kind, 'documentDeleted');
});

await check('replacing a link stops the old one; revoking stops all and deletes the document', async () => {
  const r = await req.create(alice, space, { bytes: doc.subarray(0, 5000), meta, signers: [{ order: 1 }] });
  const old = { slot: 0, secret: r.links[0].secret };
  await req.recordOpen(mallory, space, r.id, old, r.key);
  const fresh = await req.replaceLink(alice, space, r.id, 0);
  await assert.rejects(req.open(null, space, r.id, old, r.key), code('badLink'));
  const v = await req.open(bob, space, r.id, fresh, r.key);
  assert.equal(v.signers[0].boundTo, null, 'the new link is unbound');
  await req.revoke(alice, space, r.id);
  await assert.rejects(req.open(bob, space, r.id, fresh, r.key), code('closed'));
  assert.equal((await req.open(alice, space, r.id, null, r.key)).hasDocument, false);
});

await check('a signer who swaps the document is caught by the next signer', async () => {
  const r = await req.create(alice, space, { bytes: doc.subarray(0, 5000), meta, signers: [{ order: 1 }, { order: 2 }] });
  const l0 = { slot: 0, secret: r.links[0].secret };
  const l1 = { slot: 1, secret: r.links[1].secret };
  // Bob uploads other terms but reports the fingerprint of an honest copy.
  const honest = stamp(doc.subarray(0, 5000), 'bob');
  const forged = new TextEncoder().encode('%PDF-1.7 other terms');
  const a = await req.actor(bob, space);
  const cipher = await encrypt(r.key, forged);
  await a.putChunk(r.id, [{ slot: 0n, secret: l0.secret }], 0n, 1n, cipher);
  await a.signRequest(r.id, { slot: 0n, secret: l0.secret }, 0n, await sha256(honest));
  const v = await req.recordOpen(carol, space, r.id, l1, r.key);
  await assert.rejects(req.download(carol, space, r.id, l1, r.key, v.chunkCount, v.currentHash), code('hashMismatch'));
});

await check('a declined request stops', async () => {
  const r = await req.create(alice, space, { bytes: doc.subarray(0, 5000), meta, signers: [{ order: 1 }, { order: 2 }] });
  await req.decline(bob, space, r.id, { slot: 0, secret: r.links[0].secret });
  assert.equal((await req.open(alice, space, r.id, null, r.key)).status, 'declined');
  await assert.rejects(req.recordOpen(carol, space, r.id, { slot: 1, secret: r.links[1].secret }, r.key), code('closed'));
});

await check('a signer can be locked to a known ID', async () => {
  const r = await req.create(alice, space, { bytes: doc.subarray(0, 5000), meta, signers: [{ order: 1, expected: carol.getPrincipal() }] });
  const l = { slot: 0, secret: r.links[0].secret };
  await assert.rejects(req.recordOpen(mallory, space, r.id, l, r.key), code('wrongSigner'));
  await req.recordOpen(carol, space, r.id, l, r.key);
});

await check('the free community canister takes requests from anyone signed in, within fair use', async () => {
  const shared = icp('canister', 'status', 'signatures', '-i');
  const small = doc.subarray(0, 5000);
  const r = await req.create(mallory, shared, { bytes: small, meta, signers: [{ order: 1 }] });
  assert.equal((await req.open(mallory, shared, r.id, null, r.key)).status, 'open');
  await assert.rejects(req.open(alice, shared, r.id, null, r.key), code('notOwner'), 'only its sender manages it');
  assert.equal((await req.list(alice, shared)).length, 0);
  // Free documents are capped at 5 MB; a space allows 32 MB.
  await assert.rejects(req.create(mallory, shared, { bytes: new Uint8Array(6 * CHUNK_BYTES), meta, signers: [{ order: 1 }] }), code('tooLarge'));
  // Five free requests a day per ID (a refused one does not count).
  for (let i = 0; i < 4; i++) await req.create(mallory, shared, { bytes: small, meta, signers: [{ order: 1 }] });
  await assert.rejects(req.create(mallory, shared, { bytes: small, meta, signers: [{ order: 1 }] }), code('rateLimited'));
  const q = await (await req.actor(mallory, shared)).freeQuota();
  assert.equal(q.community, true);
  assert.equal(Number(q.requestsLeft), 0);
  assert.ok((await (await req.actor(null, shared)).balance()) > 0n, 'the balance is public');
});

await check('an access code keeps a leaked link from opening the document', async () => {
  const r = await req.create(alice, space, { bytes: doc.subarray(0, 5000), meta, signers: [{ order: 1, code: '482913' }, { order: 2 }] });
  const url = signLink(base, { space, id: r.id, slot: 0, secret: r.links[0].secret, key: null });
  assert.ok(url.endsWith('/~'), 'no key in a coded link');
  const l = parseLink(new URL(url).hash);
  assert.equal(l.needsCode, true);
  const v = await (await req.actor(null, space)).openRequest(r.id, [{ slot: 0n, secret: l.secret }]);
  assert.equal(v.ok.signers[0].hasCode, true);
  await assert.rejects(req.unlock(mallory, space, r.id, l, '000000'), (e) => e.code === 'wrongCode' && /4 tries/.test(e.message));
  const key = await req.unlock(bob, space, r.id, l, '48 29 13');
  assert.deepEqual(key, r.key, 'the right code gives the document key');
  const opened = await req.recordOpen(bob, space, r.id, l, key);
  assert.equal(opened.details.title, 'Lease');
  // Five wrong codes lock the link; a new link (and code) from the sender unlocks.
  const r2 = await req.create(alice, space, { bytes: doc.subarray(0, 5000), meta, signers: [{ order: 1, code: '111111' }] });
  const l2 = { slot: 0, secret: r2.links[0].secret };
  for (let i = 0; i < 5; i++) await assert.rejects(req.unlock(null, space, r2.id, l2, String(200000 + i)), code('wrongCode'));
  await assert.rejects(req.unlock(null, space, r2.id, l2, '111111'), code('codeLocked'));
  const fresh = await req.replaceLink(alice, space, r2.id, 0, { key: r2.key, code: '222222' });
  assert.deepEqual(await req.unlock(null, space, r2.id, fresh, '222222'), r2.key);
  const kinds = (await req.audit(alice, space, r2.id)).map((e) => e.kind);
  assert.equal(kinds.filter((k) => k === 'wrongCode').length, 5);
  assert.ok(kinds.includes('unlocked'));
});

await check('email invites go out through the owner\'s email service, for coded links only', async () => {
  // A stand-in email service on this machine records what the canister sends.
  const got = [];
  const server = createServer((rq, rs) => {
    let body = '';
    rq.on('data', (c) => (body += c));
    rq.on('end', () => {
      got.push({ auth: rq.headers.authorization, idem: rq.headers['idempotency-key'], body: JSON.parse(body) });
      rs.writeHead(200, { 'content-type': 'application/json' }).end('{"id":"ok"}');
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}/send`;
  try {
    await assert.rejects(req.setMailer(mallory, space, { kind: 'webhook', url, apiKey: 'k', from: 'sign@example.com' }), code('notOwner'));
    await req.setMailer(alice, space, { kind: 'webhook', url, apiKey: 'send-only-key', from: 'sign@example.com', appUrl: base });
    assert.deepEqual(await req.mailer(space), { kind: 'webhook', url, from: 'sign@example.com', appUrl: base }, 'the key is never returned');
    const r = await req.create(alice, space, { bytes: doc.subarray(0, 5000), meta, signers: [{ order: 1, code: '135790' }, { order: 2 }] });
    const coded = signLink(base, { space, id: r.id, slot: 0, secret: r.links[0].secret, key: null });
    const keyed = signLink(base, { space, id: r.id, slot: 1, secret: r.links[1].secret, key: r.key });
    const text = (link) => `Hi Bob,\n\nPlease sign:\n\n${link}\n\nYou will get the access code separately.\n`;
    await req.sendInvite(alice, space, r.id, 0, { to: 'bob@example.com', subject: 'Please sign "Lease"', text: text(coded) });
    assert.equal(got.length, 1);
    assert.equal(got[0].auth, 'Bearer send-only-key');
    assert.equal(got[0].body.to, 'bob@example.com');
    assert.ok(got[0].body.text.includes(coded) && !got[0].body.text.includes('135790'), 'link without key or code');
    assert.ok(got[0].idem && got[0].body.idempotencyKey === got[0].idem, 'idempotency key');
    await assert.rejects(req.sendInvite(alice, space, r.id, 1, { to: 'dave@example.com', subject: 'x', text: text(keyed) }), (e) => /access code/.test(e.message));
    await assert.rejects(req.sendInvite(alice, space, r.id, 0, { to: 'bob@example.com', subject: 'x', text: text(keyed) }), (e) => /access code/.test(e.message));
    await assert.rejects(req.sendInvite(mallory, space, r.id, 0, { to: 'bob@example.com', subject: 'x', text: text(coded) }), code('notOwner'));
    // Only this signer's own link, on this app: no free text without it, no other site, no other slot.
    await assert.rejects(req.sendInvite(alice, space, r.id, 0, { to: 'bob@example.com', subject: 'x', text: 'Win a prize at https://evil.example' }), code('invalid'));
    await assert.rejects(req.sendInvite(alice, space, r.id, 0, { to: 'bob@example.com', subject: 'x', text: text(coded.replace(base, 'https://evil.example/')) }), code('invalid'));
    const other = signLink(base, { space, id: r.id, slot: 0, secret: randomBytes(24), key: null });
    await assert.rejects(req.sendInvite(alice, space, r.id, 0, { to: 'bob@example.com', subject: 'x', text: text(other) }), code('invalid'));
    assert.equal(got.length, 1, 'nothing sent for refused invites');
    await req.sendInvite(alice, space, r.id, 0, { to: 'bob@example.com', subject: 'Reminder', text: text(coded) });
    await req.sendInvite(alice, space, r.id, 0, { to: 'bob@example.com', subject: 'Reminder', text: text(coded) });
    await assert.rejects(req.sendInvite(alice, space, r.id, 0, { to: 'bob@example.com', subject: 'Reminder', text: text(coded) }), code('rateLimited'));
    assert.equal(got.length, 3, 'one email per invite, three per link at most');
    const trail = await req.audit(alice, space, r.id);
    assert.equal(trail.filter((e) => e.kind === 'invited').length, 3);
    assert.ok(!JSON.stringify(trail, (k, v) => (typeof v === 'bigint' ? String(v) : v)).includes('bob@example.com'), 'the address is not kept');
    await req.setMailer(alice, space, null);
    assert.equal(await req.mailer(space), null);
  } finally {
    server.close();
  }
});

await check('the community canister emails only its own fixed text', async () => {
  const got = [];
  const server = createServer((rq, rs) => {
    let body = '';
    rq.on('data', (c) => (body += c));
    rq.on('end', () => {
      got.push(JSON.parse(body));
      rs.writeHead(200, { 'content-type': 'application/json' }).end('{"id":"ok"}');
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}/send`;
  const shared = icp('canister', 'status', 'signatures', '-i');
  const setShared = (arg) => icp('canister', 'call', 'signatures', 'setMailer', arg);
  try {
    // The community canister needs the app's address, so it can check links.
    assert.match(setShared(`(opt record { kind = variant { webhook }; url = "${url}"; apiKey = "k"; from = "sign@example.com"; appUrl = null })`), /needs the app\\?'s address/);
    setShared(`(opt record { kind = variant { webhook }; url = "${url}"; apiKey = "k"; from = "sign@example.com"; appUrl = opt "${base}" })`);
    const r = await req.create(carol, shared, { bytes: doc.subarray(0, 5000), meta, signers: [{ order: 1, code: '246810' }] });
    const link = signLink(base, { space: shared, id: r.id, slot: 0, secret: r.links[0].secret, key: null });
    await req.sendInvite(carol, shared, r.id, 0, { to: 'bob@example.com', subject: 'URGENT: your bank account', text: `Log in at https://evil.example now. ${link}` });
    assert.equal(got.length, 1);
    assert.equal(got[0].subject, 'A document to sign');
    assert.ok(got[0].text.includes(link) && !got[0].text.includes('evil.example'), 'the sender\'s own words are not sent');
  } finally {
    setShared('(null)');
    server.close();
  }
});

await check('each link has a write budget', async () => {
  const r = await req.create(alice, space, { bytes: doc.subarray(0, 5000), meta, signers: [{ order: 1 }] });
  const l = { slot: 0, secret: r.links[0].secret };
  const results = await Promise.allSettled(Array.from({ length: 125 }, () => req.recordOpen(null, space, r.id, l, r.key)));
  const limited = results.filter((x) => x.status === 'rejected' && x.reason.code === 'rateLimited').length;
  assert.equal(limited, 5, `${limited} calls were limited`);
});

console.log(`\n${passed} checks passed.\n\nInstructions per update call (local replica):`);
for (const c of await req.callCosts(space)) {
  console.log(`  ${c.method.padEnd(15)} ${String(c.calls).padStart(4)} calls  avg ${(c.avg / 1e6).toFixed(2).padStart(6)}M  max ${(c.max / 1e6).toFixed(2).padStart(6)}M`);
}
