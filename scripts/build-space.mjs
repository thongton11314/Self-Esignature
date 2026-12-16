// Builds the signatures canister and puts it where the app can install it
// into a person's own space: public/space/signatures.wasm.gz (+ .sha256).
// Needs mops (https://mops.one). Run after changing backend/.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const backend = new URL('../backend/', import.meta.url).pathname;
execFileSync('mops', ['build', 'signatures', '--output', '.mops/.build'], { cwd: backend, stdio: 'inherit' });
const wasm = readFileSync(`${backend}.mops/.build/signatures.wasm`);
const gz = gzipSync(wasm, { level: 9 });
const out = new URL('../public/space/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });
writeFileSync(`${out}signatures.wasm.gz`, gz);
const sha = (b) => createHash('sha256').update(b).digest('hex');
writeFileSync(`${out}signatures.wasm.sha256`, `${sha(wasm)}  signatures.wasm\n${sha(gz)}  signatures.wasm.gz\n`);
console.log(`public/space/signatures.wasm.gz: ${gz.length} bytes, wasm ${sha(wasm)}`);
