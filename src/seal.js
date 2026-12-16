// Certificate seal for finished PDFs.
//
// pdf-lib adds an empty signature (a /ByteRange and a zero-filled /Contents); the Rust module
// in seal/ (compiled to plain WebAssembly, no JS glue) fills them with a CMS signature made by
// a one-time key and a self-issued certificate. PDF readers then report whether the file was
// changed after sealing. The certificate is not from a CA on Adobe's trust list, so the
// signer's identity shows as unknown in Reader; the on-chain audit trail is the proof of who
// signed.
import { PDFName, PDFNumber, PDFHexString, PDFString, PDFArray } from 'pdf-lib';

const CONTENTS_BYTES = 4096; // room for the CMS (~1 KB today)
const BIG = 9999999999; // ByteRange placeholder: the Rust side rewrites it in place

/** Adds an invisible, empty signature field. Call just before doc.save({ useObjectStreams: false }). */
export function addSealPlaceholder(doc, { reason, name, location = 'Internet Computer', when = new Date() }) {
  const ctx = doc.context;
  const byteRange = PDFArray.withContext(ctx);
  [0, BIG, BIG, BIG].forEach((n) => byteRange.push(PDFNumber.of(n)));
  const sig = ctx.obj({
    Type: 'Sig',
    Filter: 'Adobe.PPKLite',
    SubFilter: 'adbe.pkcs7.detached',
    ByteRange: byteRange,
    Contents: PDFHexString.of('0'.repeat(CONTENTS_BYTES * 2)),
    Reason: PDFString.of(reason),
    Name: PDFString.of(name),
    Location: PDFString.of(location),
    M: PDFString.fromDate(when),
  });
  const sigRef = ctx.register(sig);
  const page = doc.getPages()[0];
  const widget = ctx.obj({
    Type: 'Annot',
    Subtype: 'Widget',
    FT: 'Sig',
    Rect: [0, 0, 0, 0],
    V: sigRef,
    T: PDFString.of(`Seal ${Date.now()}`),
    F: 4 | 128, // print, locked
    P: page.ref,
  });
  const widgetRef = ctx.register(widget);
  const annots = page.node.lookup(PDFName.of('Annots'));
  if (annots instanceof PDFArray) annots.push(widgetRef);
  else page.node.set(PDFName.of('Annots'), ctx.obj([widgetRef]));
  const form = doc.getForm();
  form.acroForm.addField(widgetRef);
  form.acroForm.dict.set(PDFName.of('SigFlags'), PDFNumber.of(3));
}

let modulePromise = null;
/** For tests outside the browser: hand in the module's exports. */
export function useSealModule(exports) {
  modulePromise = Promise.resolve(exports);
}
function loadModule() {
  modulePromise ??= (async () => {
    const res = await fetch(new URL('./wasm/pdf_seal.wasm', import.meta.url));
    const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {});
    return instance.exports;
  })();
  return modulePromise;
}

/** Fills the placeholder in `bytes` (from addSealPlaceholder). Returns new bytes, same length. */
export async function sealPdf(bytes, { commonName, organization }) {
  const w = await loadModule();
  const enc = new TextEncoder();
  const params = new Uint8Array([
    ...crypto.getRandomValues(new Uint8Array(32)),
    ...new Uint8Array(new BigUint64Array([BigInt(Math.floor(Date.now() / 1000))]).buffer),
    ...enc.encode(commonName),
    0,
    ...enc.encode(organization),
  ]);
  const pdfPtr = w.alloc(bytes.length);
  const parPtr = w.alloc(params.length);
  try {
    new Uint8Array(w.memory.buffer, pdfPtr, bytes.length).set(bytes);
    new Uint8Array(w.memory.buffer, parPtr, params.length).set(params);
    const errLen = w.seal(pdfPtr, bytes.length, parPtr, params.length);
    if (errLen) throw new Error(`Seal failed: ${new TextDecoder().decode(new Uint8Array(w.memory.buffer, w.err_ptr(), errLen))}`);
    return new Uint8Array(w.memory.buffer, pdfPtr, bytes.length).slice();
  } finally {
    w.dealloc(pdfPtr, bytes.length);
    w.dealloc(parPtr, params.length);
  }
}
