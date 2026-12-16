// Builds the Rust `signatures` canister and puts it where the app can install
// it into a person's own space: public/space/signatures.wasm.gz (+ .sha256).
// Needs Rust with the wasm32-unknown-unknown target
// (rustup target add wasm32-unknown-unknown). Run after changing backend/.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const backend = new URL('../backend/', import.meta.url).pathname;
execFileSync('cargo', ['build', '--release', '--target', 'wasm32-unknown-unknown', '--locked'], { cwd: backend, stdio: 'inherit' });
const wasm = readFileSync(`${backend}target/wasm32-unknown-unknown/release/signatures.wasm`);
const gz = gzipSync(wasm, { level: 9 });
const out = new URL('../public/space/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });
writeFileSync(`${out}signatures.wasm.gz`, gz);
const sha = (b) => createHash('sha256').update(b).digest('hex');
writeFileSync(`${out}signatures.wasm.sha256`, `${sha(wasm)}  signatures.wasm\n${sha(gz)}  signatures.wasm.gz\n`);
console.log(`public/space/signatures.wasm.gz: ${gz.length} bytes, wasm ${sha(wasm)}`);
