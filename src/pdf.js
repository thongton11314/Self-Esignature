import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { addSealPlaceholder, sealPdf } from './seal.js';
import { makeCanvas, loadImage, fileToDataUrl, sha256Hex } from './util.js';

export const TEXT_FONT = 'Helvetica, Arial, sans-serif';
// Must match the on-screen field CSS: font-size 70cqh, padding-left 12cqh.
const TEXT_SIZE = 0.7;
const TEXT_PAD = 0.12;

export const CHECK_SVG =
  '<svg viewBox="0 0 24 24" preserveAspectRatio="xMidYMid meet"><path d="M4 12.5l5 5L20 6.5" fill="none" stroke="#111" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** Draw one field into a transparent canvas of the given pixel size. */
export async function renderFieldCanvas(field, w, h) {
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d');
  if (field.type === 'signature' || field.type === 'initials') {
    const img = await loadImage(field.value.dataUrl);
    const s = Math.min(c.width / img.naturalWidth, c.height / img.naturalHeight);
    const dw = img.naturalWidth * s;
    const dh = img.naturalHeight * s;
    ctx.drawImage(img, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh);
  } else if (field.type === 'check') {
    const u = Math.min(c.width, c.height) / 24;
    ctx.translate((c.width - 24 * u) / 2, (c.height - 24 * u) / 2);
    ctx.scale(u, u);
    ctx.strokeStyle = '#111';
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(4, 12.5);
    ctx.lineTo(9, 17.5);
    ctx.lineTo(20, 6.5);
    ctx.stroke();
  } else {
    const text = String(field.value ?? '');
    if (text) {
      ctx.font = `${c.height * TEXT_SIZE}px ${TEXT_FONT}`;
      ctx.fillStyle = '#111';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, c.height * TEXT_PAD, c.height / 2);
    }
  }
  return c;
}

/** Width in px a text field needs at the given box height. */
export function measureTextField(text, h) {
  const ctx = makeCanvas(1, 1).getContext('2d');
  ctx.font = `${h * TEXT_SIZE}px ${TEXT_FONT}`;
  return ctx.measureText(text).width + h * TEXT_PAD * 2;
}

function rotateCanvas(src, deg) {
  const d = ((deg % 360) + 360) % 360;
  if (!d) return src;
  const swap = d === 90 || d === 270;
  const out = makeCanvas(swap ? src.height : src.width, swap ? src.width : src.height);
  const ctx = out.getContext('2d');
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate((d * Math.PI) / 180);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return out;
}

const canvasToPngBytes = (c) =>
  new Promise((res, rej) =>
    c.toBlob((b) => (b ? b.arrayBuffer().then((a) => res(new Uint8Array(a)), rej) : rej(new Error('PNG encode failed'))), 'image/png'),
  );

/** Turn a photo / scan into a one-page PDF so it can be signed like any document. */
export async function imageToPdf(file) {
  const doc = await PDFDocument.create();
  let img;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (file.type === 'image/jpeg') img = await doc.embedJpg(bytes);
  else if (file.type === 'image/png') img = await doc.embedPng(bytes);
  else {
    // webp, gif, bmp, heic (Safari) ... -> re-encode through a canvas
    const el = await loadImage(await fileToDataUrl(file));
    const c = makeCanvas(el.naturalWidth, el.naturalHeight);
    c.getContext('2d').drawImage(el, 0, 0);
    img = await doc.embedPng(await canvasToPngBytes(c));
  }
  const scale = 842 / Math.max(img.width, img.height); // longest side = A4 height
  const w = img.width * scale;
  const h = img.height * scale;
  const page = doc.addPage([w, h]);
  page.drawImage(img, { x: 0, y: 0, width: w, height: h });
  return doc.save();
}

/** Replace characters the built-in PDF font cannot draw. */
function safeText(font, s) {
  let out = '';
  for (const ch of String(s ?? '')) {
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      const plain = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
      try { font.encodeText(plain); out += plain; } catch { out += '?'; }
    }
  }
  return out;
}

function wrap(font, text, size, maxW) {
  const words = text.split(/(\s+)/);
  const lines = [];
  let line = '';
  for (const w of words) {
    const t = line + w;
    if (font.widthOfTextAtSize(t, size) > maxW && line.trim()) {
      lines.push(line.trimEnd());
      line = w.trimStart();
    } else line = t;
  }
  if (line.trim()) lines.push(line.trimEnd());
  // hard-break very long tokens such as hashes
  return lines.flatMap((l) => {
    const parts = [];
    while (font.widthOfTextAtSize(l, size) > maxW && l.length > 1) {
      let i = l.length;
      while (i > 1 && font.widthOfTextAtSize(l.slice(0, i), size) > maxW) i--;
      parts.push(l.slice(0, i));
      l = l.slice(i);
    }
    parts.push(l);
    return parts;
  });
}

async function addCertificatePage(doc, info) {
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const left = 56;
  const maxW = 612 - left * 2;
  let y = 792 - 72;
  const accent = rgb(0.12, 0.31, 0.82);

  page.drawRectangle({ x: 0, y: 792 - 8, width: 612, height: 8, color: accent });
  page.drawText('Signature Certificate', { x: left, y, size: 22, font: bold, color: rgb(0.1, 0.12, 0.16) });
  y -= 22;
  page.drawText(safeText(font, 'This page records how and when this document was signed.'), {
    x: left, y, size: 10, font, color: rgb(0.36, 0.4, 0.47),
  });
  y -= 30;

  const row = (label, value) => {
    page.drawText(label, { x: left, y, size: 9, font: bold, color: rgb(0.36, 0.4, 0.47) });
    y -= 14;
    for (const line of wrap(font, safeText(font, value || '-'), 11, maxW)) {
      page.drawText(line, { x: left, y, size: 11, font, color: rgb(0.1, 0.12, 0.16) });
      y -= 15;
    }
    y -= 9;
  };

  row('DOCUMENT', info.fileName);
  row('PAGES SIGNED', `${info.pageCount} page(s), ${info.fieldSummary}`);
  row('SIGNED BY', info.email ? `${info.name} <${info.email}>` : info.name);
  row('SIGNED AT', `${info.when.toISOString()} (UTC)  /  ${info.when.toLocaleString()} ${info.tz ? `(${info.tz})` : ''}`);
  row('ORIGINAL DOCUMENT FINGERPRINT (SHA-256)', info.originalHash || 'unavailable (open the app over https to enable)');
  if (info.icp) {
    row('SIGNER\'S INTERNET IDENTITY (ICP PRINCIPAL)', info.icp.principal);
  }
  row('DEVICE', info.device);
  row('METHOD', 'Electronic signature applied with Self e-Signature. The document was processed entirely on the signer\'s device; it was not uploaded to any server.');
  if (info.icp) {
    row(
      'ON-CHAIN RECORD',
      `When this file was saved, its SHA-256 fingerprint was recorded on the Internet Computer (signature log canister ${info.icp.canisterId}) ` +
        'by the Internet Identity above, with the time of recording. The record is public and cannot be changed or deleted. ' +
        `To check it, open ${info.icp.verifyUrl}, choose Verify and select this file.`,
    );
  }

  y -= 6;
  page.drawLine({ start: { x: left, y }, end: { x: 612 - left, y }, thickness: 0.5, color: rgb(0.84, 0.86, 0.9) });
  y -= 16;
  const note = info.icp
    ? 'Any change to this file, even re-saving it, changes its fingerprint, and the on-chain record will then no longer match.'
    : 'To check this document later, compare its SHA-256 fingerprint with the one shown to the signer when it was saved. ' +
      'Any change to the file changes the fingerprint.';
  for (const line of wrap(font, note, 9, maxW)) {
    page.drawText(line, { x: left, y, size: 9, font, color: rgb(0.36, 0.4, 0.47) });
    y -= 12;
  }
}

/**
 * The last page of a document signed by several people: who signed, in what
 * order, when, and the audit trail recorded on the Internet Computer.
 */
async function addRequestCertificate(doc, info) {
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const left = 56;
  const maxW = 612 - left * 2;
  const accent = rgb(0.12, 0.31, 0.82);
  const ink = rgb(0.1, 0.12, 0.16);
  const muted = rgb(0.36, 0.4, 0.47);
  let page;
  let y;
  const newPage = () => {
    page = doc.addPage([612, 792]);
    page.drawRectangle({ x: 0, y: 792 - 8, width: 612, height: 8, color: accent });
    y = 792 - 64;
  };
  const line = (text, { size = 10, f = font, color = ink, gap = 4 } = {}) => {
    for (const l of wrap(f, safeText(f, text), size, maxW)) {
      if (y < 60) newPage();
      page.drawText(l, { x: left, y, size, font: f, color });
      y -= size + gap;
    }
  };
  newPage();
  line('Signature Certificate', { size: 22, f: bold, gap: 8 });
  line('This document was signed by several people, each in their own browser. Every step below was recorded on the Internet Computer with its own time stamp.', { color: muted, gap: 12 });
  line('DOCUMENT', { size: 9, f: bold, color: muted });
  line(info.title || '-', { size: 11, gap: 10 });
  line('ORIGINAL DOCUMENT FINGERPRINT (SHA-256)', { size: 9, f: bold, color: muted });
  line(info.originalHash, { size: 10, gap: 12 });
  line('SIGNERS', { size: 9, f: bold, color: muted, gap: 6 });
  for (const s of info.signers) {
    line(`${s.order}. ${s.name}`, { size: 11, f: bold, gap: 3 });
    line(`Signed ${s.at.toISOString()} (UTC) with Internet Identity ${s.principal}`, { size: 9, gap: 3 });
    if (s.hash) line(`Fingerprint of the copy they signed: ${s.hash}`, { size: 8, color: muted, gap: 8 });
    else line('Signed this final copy.', { size: 8, color: muted, gap: 8 });
  }
  y -= 4;
  line('AUDIT TRAIL', { size: 9, f: bold, color: muted, gap: 6 });
  for (const e of info.events) line(`${e.at.toISOString()}  ${e.text}`, { size: 8.5, gap: 3 });
  y -= 10;
  line(
    `The trail is kept in the sender's own canister ${info.canisterId} on the Internet Computer. ` +
      `To check this file, open ${info.verifyUrl}, choose Verify and select it. Any change to the file, even re-saving it, changes its fingerprint.`,
    { size: 9, color: muted },
  );
}

/**
 * Flatten the placed fields into the PDF.
 * @param {object} o
 * @param {Uint8Array} o.bytes original PDF bytes
 * @param {import('pdfjs-dist').PDFDocumentProxy} o.pdfjsDoc the same document opened in pdf.js
 * @param {Array} o.fields placed fields; x/y/w/h are fractions of the displayed page
 * @param {{principal: string, canisterId: string, verifyUrl: string} | null} [o.icp]
 *   when set, the certificate names the signer's Internet Identity and the on-chain record
 */
export async function buildSignedPdf({ bytes, pdfjsDoc, fields, fileName, signer, addCertificate, icp = null, requestCertificate = null, seal = null }) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const pages = doc.getPages();
  const RES = 3; // pixels per PDF point for the stamped images

  for (const f of fields) {
    const page = pages[f.page - 1];
    const jsPage = await pdfjsDoc.getPage(f.page);
    const vp = jsPage.getViewport({ scale: 1 });
    // Map the displayed rectangle back to PDF user space; this handles
    // rotated pages and crop/media boxes that do not start at 0,0.
    const [ax, ay] = vp.convertToPdfPoint(f.x * vp.width, f.y * vp.height);
    const [bx, by] = vp.convertToPdfPoint((f.x + f.w) * vp.width, (f.y + f.h) * vp.height);
    const rect = { x: Math.min(ax, bx), y: Math.min(ay, by), width: Math.abs(bx - ax), height: Math.abs(by - ay) };

    let c = await renderFieldCanvas(f, f.w * vp.width * RES, f.h * vp.height * RES);
    c = rotateCanvas(c, -vp.rotation);
    const png = await doc.embedPng(await canvasToPngBytes(c));
    page.drawImage(png, rect);
  }

  const when = new Date();
  const originalHash = await sha256Hex(bytes);
  if (addCertificate) {
    const counts = {};
    for (const f of fields) counts[f.type] = (counts[f.type] || 0) + 1;
    const fieldSummary = Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ') || 'no fields';
    await addCertificatePage(doc, {
      fileName,
      pageCount: new Set(fields.map((f) => f.page)).size,
      fieldSummary,
      name: signer.name,
      email: signer.email,
      when,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      originalHash,
      device: navigator.userAgent,
      icp,
    });
  }

  if (requestCertificate) await addRequestCertificate(doc, requestCertificate);

  doc.setModificationDate(when);
  doc.setProducer('Self e-Signature');
  if (signer.name) doc.setAuthor(signer.name);
  if (icp) doc.setKeywords([`icp-principal:${icp.principal}`, `icp-signature-log:${icp.canisterId}`]);
  let out;
  if (seal) {
    // Certificate seal: PDF readers can then show the file is unchanged since it was finished.
    addSealPlaceholder(doc, { reason: seal.reason, name: 'Self e-Signature', when });
    out = await sealPdf(await doc.save({ useObjectStreams: false }), seal);
  } else {
    out = await doc.save();
  }
  return { bytes: out, hash: await sha256Hex(out), originalHash, sealed: !!seal };
}
