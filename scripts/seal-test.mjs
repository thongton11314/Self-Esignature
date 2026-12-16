// Seals a PDF made with pdf-lib, then checks it with independent tools:
// pyHanko (PDF signature validation, as a PDF reader does it) and OpenSSL (CMS check).
// Run `node scripts/build-seal.mjs` first. Needs python3 with pyhanko, and openssl.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { addSealPlaceholder, sealPdf, useSealModule } from '../src/seal.js';

const { instance } = await WebAssembly.instantiate(readFileSync('src/wasm/pdf_seal.wasm'), {});
useSealModule(instance.exports);

const dir = mkdtempSync(join(tmpdir(), 'seal-'));
const doc = await PDFDocument.create();
const page = doc.addPage([612, 792]);
page.drawText('Sealed test document', { x: 72, y: 700, size: 18, font: await doc.embedFont(StandardFonts.Helvetica) });
addSealPlaceholder(doc, { reason: 'Signed by 2 people; audit trail on the Internet Computer', name: 'Self e-Signature' });
const unsealed = await doc.save({ useObjectStreams: false });
const sealed = await sealPdf(unsealed, { commonName: 'Self e-Signature request 7', organization: 'aaaaa-aa' });
assert.equal(sealed.length, unsealed.length, 'length unchanged');
const file = join(dir, 'sealed.pdf');
writeFileSync(file, sealed);

// 1. pyHanko: integrity intact, signature covers the whole file, cert is self-issued (untrusted).
const py = `
import sys, logging
logging.disable(logging.CRITICAL)
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign.validation import validate_pdf_signature
with open(sys.argv[1], 'rb') as f:
    r = PdfFileReader(f)
    s = r.embedded_signatures[0]
    st = validate_pdf_signature(s)
    print(st.intact, st.valid, st.trusted, st.coverage.name, s.signer_cert.subject.human_friendly)
`;
const out = execFileSync('python3', ['-c', py, file]).toString().trim();
console.log('pyHanko:', out);
const [intact, valid, trusted, coverage] = out.split(' ');
assert.equal(intact, 'True', 'digest matches the file');
assert.equal(valid, 'True', 'signature is mathematically valid');
assert.equal(trusted, 'False', 'self-issued certificate is not on a trust list (expected)');
assert.equal(coverage, 'ENTIRE_FILE', 'signature covers the entire file');
assert.match(out, /Self e-Signature request 7/);

// 2. One changed byte outside the signature breaks it.
const tampered = Uint8Array.from(sealed);
const i = Buffer.from(sealed).indexOf('Sealed test document');
if (i > 0) tampered[i] ^= 1;
else tampered[100] ^= 1;
const tFile = join(dir, 'tampered.pdf');
writeFileSync(tFile, tampered);
const tOut = execFileSync('python3', ['-c', py, tFile]).toString().trim();
console.log('pyHanko (tampered):', tOut);
assert.equal(tOut.split(' ')[0], 'False', 'tampering is detected');

// 3. OpenSSL verifies the CMS over the signed byte ranges.
const text = Buffer.from(sealed).toString('latin1');
const [, a, b, c, d] = text.match(/\/ByteRange \[(\d+) (\d+) (\d+) (\d+)\s*\]/).map(Number);
const signedBytes = Buffer.concat([Buffer.from(sealed.slice(a, a + b)), Buffer.from(sealed.slice(c, c + d))]);
const hex = text.slice(b + 1, c - 1).replace(/0+$/, '');
writeFileSync(join(dir, 'content.bin'), signedBytes);
writeFileSync(join(dir, 'sig.der'), Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex'));
execFileSync('openssl', ['cms', '-verify', '-binary', '-inform', 'DER', '-in', join(dir, 'sig.der'), '-content', join(dir, 'content.bin'), '-noverify', '-out', '/dev/null'], { stdio: 'pipe' });
console.log('OpenSSL: CMS signature verified');
console.log(`seal ok (${sealed.length} bytes, ${hex.length / 2} byte CMS)`);
