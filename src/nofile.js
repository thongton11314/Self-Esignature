// Signing without a file: typed or pasted text, a screen capture, a photo,
// or just the signature itself as an image for other apps.
import { PDFDocument } from 'pdf-lib';
import { $, toast, store, makeCanvas } from './util.js';
import { openSignatureDialog } from './signatureDialog.js';

const PAGE_W = 595; // A4 in PDF points
const PAGE_H = 842;
const SCALE = 2.5; // pixels per point for the rendered text
const MARGIN = 56;
const FONT = 'Helvetica, Arial, "Noto Sans", sans-serif';

/** Split text into lines that fit `maxW` on a canvas context. */
function wrapLines(ctx, text, maxW) {
  const out = [];
  for (const para of text.split(/\r?\n/)) {
    if (!para.trim()) { out.push(''); continue; }
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      const t = line + word;
      if (ctx.measureText(t).width > maxW && line.trim()) {
        out.push(line.trimEnd());
        line = word.trimStart();
        // very long words (links): hard-break
        while (ctx.measureText(line).width > maxW && line.length > 1) {
          let i = line.length;
          while (i > 1 && ctx.measureText(line.slice(0, i)).width > maxW) i--;
          out.push(line.slice(0, i));
          line = line.slice(i);
        }
      } else line = t;
    }
    out.push(line.trimEnd());
  }
  return out;
}

/**
 * Render text into a PDF on this device. Drawn as images, so any language
 * (Vietnamese, Chinese, Arabic…) looks exactly as typed.
 */
export async function textToPdf({ title, body, source }) {
  const doc = await PDFDocument.create();
  const pxW = PAGE_W * SCALE;
  const pxH = PAGE_H * SCALE;
  const m = MARGIN * SCALE;
  const measure = makeCanvas(10, 10).getContext('2d');
  const bodySize = 11 * SCALE;
  const lineH = bodySize * 1.5;
  measure.font = `${bodySize}px ${FONT}`;
  const lines = wrapLines(measure, body, pxW - 2 * m);
  const meta = [`Prepared on ${new Date().toLocaleString()}`, source ? `Source: ${source}` : ''].filter(Boolean);

  let i = 0;
  let first = true;
  do {
    const c = makeCanvas(pxW, pxH);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, pxW, pxH);
    ctx.fillStyle = '#111';
    ctx.textBaseline = 'top';
    let y = m;
    if (first) {
      ctx.font = `bold ${20 * SCALE}px ${FONT}`;
      for (const l of wrapLines(ctx, title || 'Agreement', pxW - 2 * m)) {
        ctx.fillText(l, m, y);
        y += 20 * SCALE * 1.3;
      }
      ctx.font = `${9 * SCALE}px ${FONT}`;
      ctx.fillStyle = '#5d6678';
      for (const l of meta.flatMap((t) => wrapLines(ctx, t, pxW - 2 * m))) {
        y += 4 * SCALE;
        ctx.fillText(l, m, y);
        y += 9 * SCALE * 1.2;
      }
      y += 14 * SCALE;
      ctx.fillStyle = '#111';
    }
    ctx.font = `${bodySize}px ${FONT}`;
    // Leave room at the bottom of the last page for the signature.
    const bottom = pxH - m;
    while (i < lines.length && y + lineH <= bottom) {
      ctx.fillText(lines[i], m, y);
      y += lineH;
      i++;
    }
    const done = i >= lines.length;
    if (done) {
      const sigY = Math.min(y + 30 * SCALE, bottom - 70 * SCALE);
      if (sigY > y) {
        ctx.strokeStyle = '#999';
        ctx.lineWidth = SCALE;
        ctx.beginPath();
        ctx.moveTo(m, sigY + 50 * SCALE);
        ctx.lineTo(m + 240 * SCALE, sigY + 50 * SCALE);
        ctx.stroke();
        ctx.font = `${9 * SCALE}px ${FONT}`;
        ctx.fillStyle = '#5d6678';
        ctx.fillText('Signature', m, sigY + 54 * SCALE);
      }
    }
    const png = await new Promise((r) => c.toBlob((b) => b.arrayBuffer().then(r), 'image/png'));
    const img = await doc.embedPng(png);
    doc.addPage([PAGE_W, PAGE_H]).drawImage(img, { x: 0, y: 0, width: PAGE_W, height: PAGE_H });
    first = false;
  } while (i < lines.length);
  doc.setTitle(title || 'Agreement');
  doc.setProducer('Self e-Signature');
  return doc.save();
}

/** One frame of a screen, window or tab the person picks. */
async function captureScreen() {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  try {
    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    await video.play();
    await new Promise((r) => setTimeout(r, 300)); // let the first real frame arrive
    const c = makeCanvas(video.videoWidth, video.videoHeight);
    c.getContext('2d').drawImage(video, 0, 0);
    return await new Promise((r) => c.toBlob(r, 'image/png'));
  } finally {
    stream.getTracks().forEach((t) => t.stop());
  }
}

async function downloadSignature() {
  let sig = store.get('signature');
  if (!sig?.dataUrl) sig = await openSignatureDialog('signature');
  if (!sig?.dataUrl) return;
  const a = Object.assign(document.createElement('a'), { href: sig.dataUrl, download: 'my-signature.png' });
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast('Saved my-signature.png (transparent background). Paste it into Word, Docs, Pages or an email.', 5000);
}

/** @param {(file: File) => void} openFile */
export function setupNoFile(openFile) {
  const dlg = $('#textDialog');
  $('#nfText').addEventListener('click', () => dlg.showModal());
  $('#textCancel').addEventListener('click', () => dlg.close());
  $('#textMake').addEventListener('click', async () => {
    const body = $('#textBody').value.trim();
    if (!body) {
      toast('Type or paste the text first.');
      return;
    }
    const title = $('#textTitle').value.trim();
    const bytes = await textToPdf({ title, body, source: $('#textSource').value.trim() });
    dlg.close();
    const name = `${(title || 'agreement').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60)}.pdf`;
    openFile(new File([bytes], name, { type: 'application/pdf' }));
  });

  if (navigator.mediaDevices?.getDisplayMedia) {
    $('#nfScreen').hidden = false;
    $('#nfScreen').addEventListener('click', async () => {
      try {
        const png = await captureScreen();
        openFile(new File([png], `screen-${new Date().toISOString().slice(0, 10)}.png`, { type: 'image/png' }));
      } catch (err) {
        if (err?.name !== 'NotAllowedError') toast(`Could not capture the screen: ${err.message || err}`, 5000);
      }
    });
  }
  $('#photoInput').addEventListener('change', (e) => {
    openFile(e.target.files?.[0]);
    e.target.value = '';
  });
  $('#nfImage').addEventListener('click', downloadSignature);
}
