// Builds the Rust PDF seal (seal/) to plain WebAssembly for the browser: src/wasm/pdf_seal.wasm.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';

execFileSync('cargo', ['build', '--release', '--target', 'wasm32-unknown-unknown', '--locked'], { cwd: 'seal', stdio: 'inherit' });
mkdirSync('src/wasm', { recursive: true });
const out = 'src/wasm/pdf_seal.wasm';
copyFileSync('seal/target/wasm32-unknown-unknown/release/pdf_seal.wasm', out);
const sha = createHash('sha256').update(readFileSync(out)).digest('hex');
console.log(`${out}: ${statSync(out).size} bytes, sha256 ${sha}`);
