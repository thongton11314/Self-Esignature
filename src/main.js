import './style.css';
import '@fontsource/dancing-script/400.css';
import '@fontsource/great-vibes/400.css';
import '@fontsource/caveat/400.css';
import '@fontsource/homemade-apple/400.css';
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { $, $$, clamp, toast, store, initialsOf } from './util.js';
import { openSignatureDialog } from './signatureDialog.js';
import { buildSignedPdf, imageToPdf, measureTextField, CHECK_SVG } from './pdf.js';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
const ASSETS = new URL(`${import.meta.env.BASE_URL}pdfjs/`, location.href).href;

const state = {
  fileName: '',
  bytes: null, // Uint8Array, original PDF
  pdf: null, // pdf.js document
  pages: [], // {num, vp, el, canvas, layer, renderedWidth, task}
  fields: [],
  armed: null,
  selected: null,
  nextId: 1,
};

const pagesEl = $('#pages');
const viewer = $('#viewer');

// ---------------------------------------------------------------- loading
async function openFile(file) {
  if (!file) return;
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  const isImg = file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(file.name);
  if (!isPdf && !isImg) {
    toast('Please choose a PDF or an image file.');
    return;
  }
  try {
    toast('Opening…', 1200);
    const bytes = isPdf ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array(await imageToPdf(file));
    await loadPdf(bytes, file.name);
  } catch (err) {
    console.error(err);
    toast(err?.name === 'PasswordException' ? 'This PDF is password protected. Remove the password first.' : `Could not open this file: ${err.message || err}`, 5000);
  }
}

async function loadPdf(bytes, name) {
  // pdf.js takes ownership of the buffer it is given, so hand it a copy.
  const pdf = await pdfjs.getDocument({
    data: bytes.slice(),
    cMapUrl: `${ASSETS}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${ASSETS}standard_fonts/`,
    wasmUrl: `${ASSETS}wasm/`,
  }).promise;

  state.pdf?.destroy();
  state.pdf = pdf;
  state.bytes = bytes;
  state.fileName = name;
  state.fields = [];
  state.selected = null;
  state.pages = [];
  pagesEl.innerHTML = '';

  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.page = n;
    const canvas = document.createElement('canvas');
    canvas.className = 'render';
    const layer = document.createElement('div');
    layer.className = 'layer';
    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = `${n} / ${pdf.numPages}`;
    el.append(canvas, layer, num);
    pagesEl.appendChild(el);
    const p = { num: n, page, vp, el, canvas, layer, renderedWidth: 0, task: null, visible: false };
    state.pages.push(p);
    layer.addEventListener('click', (e) => onLayerClick(e, p));
  }

  $('#empty').hidden = true;
  $('#tools').hidden = false;
  $('#finishBtn').disabled = false;
  document.title = `${name} · Self e-Signature`;
  layoutPages();
  viewer.scrollTop = 0;
}

// --------------------------------------------------------------- rendering
const observer = new IntersectionObserver(
  (entries) => {
    for (const en of entries) {
      const p = state.pages.find((x) => x.el === en.target);
      if (!p) continue;
      p.visible = en.isIntersecting;
      if (p.visible) renderPage(p);
    }
  },
  { root: viewer, rootMargin: '600px 0px' },
);

function pageWidth() {
  return Math.min(viewer.clientWidth - 20, 920);
}

function layoutPages() {
  const w = pageWidth();
  for (const p of state.pages) {
    p.el.style.width = `${w}px`;
    p.el.style.height = `${(w * p.vp.height) / p.vp.width}px`;
    observer.unobserve(p.el);
    observer.observe(p.el);
    if (p.visible) renderPage(p);
  }
}

async function renderPage(p) {
  const cssW = p.el.clientWidth;
  if (!cssW || Math.abs(p.renderedWidth - cssW) < 1) return;
  p.renderedWidth = cssW;
  p.task?.cancel();
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const scale = (cssW / p.vp.width) * dpr;
  const viewport = p.page.getViewport({ scale });
  // Render off-screen so the old image stays until the new one is ready.
  const off = document.createElement('canvas');
  off.width = Math.floor(viewport.width);
  off.height = Math.floor(viewport.height);
  p.task = p.page.render({ canvas: off, viewport });
  try {
    await p.task.promise;
    p.canvas.width = off.width;
    p.canvas.height = off.height;
    p.canvas.getContext('2d').drawImage(off, 0, 0);
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException') console.error(err);
  }
}

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(layoutPages, 150);
});

// ------------------------------------------------------------------ tools
function arm(tool) {
  state.armed = state.armed === tool ? null : tool;
  $$('.tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === state.armed));
  document.body.classList.toggle('armed', !!state.armed);
  $('#hint').textContent = state.armed ? 'Now tap the page where it goes.' : 'Pick a field, then tap the page where it goes.';
}
$$('.tool').forEach((b) => b.addEventListener('click', () => arm(b.dataset.tool)));

async function getSignature(kind, { forceNew = false } = {}) {
  const saved = !forceNew && store.get(kind);
  if (saved?.dataUrl) return saved;
  return openSignatureDialog(kind);
}

async function onLayerClick(e, p) {
  if (e.target !== p.layer) return; // clicks on fields are handled by the field
  if (!state.armed) {
    select(null);
    return;
  }
  const tool = state.armed;
  const r = p.layer.getBoundingClientRect();
  const px = e.clientX - r.left;
  const py = e.clientY - r.top;
  const W = r.width;
  const H = r.height;
  let value = '';
  let wpx;
  let hpx;

  if (tool === 'signature' || tool === 'initials') {
    const sig = await getSignature(tool);
    if (!sig) return;
    value = sig;
    wpx = W * (tool === 'signature' ? 0.3 : 0.1);
    hpx = (wpx * sig.h) / sig.w;
    const maxH = H * (tool === 'signature' ? 0.09 : 0.06);
    if (hpx > maxH) { wpx *= maxH / hpx; hpx = maxH; }
  } else if (tool === 'check') {
    hpx = wpx = H * 0.025;
  } else {
    hpx = H * 0.024;
    if (tool === 'date') value = new Date().toLocaleDateString();
    if (tool === 'name') value = store.get('name') || '';
    wpx = Math.max(W * (tool === 'text' ? 0.3 : 0.18), measureTextField(value, hpx));
  }
  wpx = Math.min(wpx, W);
  hpx = Math.min(hpx, H);

  const field = {
    id: state.nextId++,
    type: tool,
    page: p.num,
    x: clamp((px - wpx / 2) / W, 0, 1 - wpx / W),
    y: clamp((py - hpx / 2) / H, 0, 1 - hpx / H),
    w: wpx / W,
    h: hpx / H,
    value,
  };
  state.fields.push(field);
  mountField(field);
  arm(null);
  select(field);
  if (['text', 'name'].includes(tool) && !value) field.el.querySelector('input').focus();
}

// ----------------------------------------------------------------- fields
function pageOf(field) {
  return state.pages[field.page - 1];
}

function positionField(f) {
  Object.assign(f.el.style, {
    left: `${f.x * 100}%`,
    top: `${f.y * 100}%`,
    width: `${f.w * 100}%`,
    height: `${f.h * 100}%`,
  });
}

function mountField(f) {
  const el = document.createElement('div');
  el.className = `field field-${f.type}`;
  el.dataset.id = f.id;
  f.el = el;

  if (f.type === 'signature' || f.type === 'initials') {
    const img = document.createElement('img');
    img.alt = f.type;
    img.src = f.value.dataUrl;
    el.appendChild(img);
    el.title = 'Drag to move. Double-click to change.';
    el.addEventListener('dblclick', async () => {
      const sig = await openSignatureDialog(f.type);
      if (!sig) return;
      f.value = sig;
      img.src = sig.dataUrl;
      // keep width, fix height to the new aspect ratio
      const p = pageOf(f);
      const W = p.layer.clientWidth;
      const H = p.layer.clientHeight;
      f.h = Math.min((f.w * W * sig.h) / sig.w / H, 1 - f.y);
      positionField(f);
    });
  } else if (f.type === 'check') {
    el.innerHTML = CHECK_SVG;
  } else {
    const input = document.createElement('input');
    input.type = 'text';
    input.value = f.value;
    input.placeholder = f.type === 'name' ? 'Full name' : f.type === 'date' ? 'Date' : 'Type here';
    input.setAttribute('aria-label', f.type);
    input.addEventListener('focus', () => select(f));
    input.addEventListener('input', () => {
      f.value = input.value;
      if (f.type === 'name') store.set('name', input.value.trim());
      autoGrow(f);
    });
    input.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.appendChild(input);
  }

  const del = handle('h-del', '✕', 'Remove');
  const move = handle('h-move', '✥', 'Move');
  const resize = handle('h-resize', '⤡', 'Resize');
  el.append(del, move, resize);
  del.addEventListener('pointerdown', (e) => e.stopPropagation());
  del.addEventListener('click', (e) => { e.stopPropagation(); removeField(f); });
  move.addEventListener('pointerdown', (e) => startDrag(e, f, 'move'));
  resize.addEventListener('pointerdown', (e) => startDrag(e, f, 'resize'));
  el.addEventListener('pointerdown', (e) => {
    select(f);
    if (!(e.target instanceof HTMLInputElement)) startDrag(e, f, 'move');
  });
  el.addEventListener('click', (e) => e.stopPropagation());

  positionField(f);
  pageOf(f).layer.appendChild(el);
}

function handle(cls, text, label) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `handle ${cls}`;
  b.textContent = text;
  b.setAttribute('aria-label', label);
  return b;
}

function autoGrow(f) {
  const p = pageOf(f);
  const W = p.layer.clientWidth;
  const H = p.layer.clientHeight;
  const need = measureTextField(f.value, f.h * H) / W;
  if (need > f.w) {
    f.w = Math.min(need, 1 - f.x);
    positionField(f);
  }
}

function startDrag(e, f, mode) {
  if (e.button > 0) return;
  e.preventDefault();
  e.stopPropagation();
  select(f);
  const layer = pageOf(f).layer;
  const r = layer.getBoundingClientRect();
  const start = { x: e.clientX, y: e.clientY, f: { x: f.x, y: f.y, w: f.w, h: f.h } };
  const keepAspect = f.type !== 'text' && f.type !== 'date' && f.type !== 'name';
  const target = e.currentTarget;
  target.setPointerCapture?.(e.pointerId);

  const onMove = (ev) => {
    const dx = (ev.clientX - start.x) / r.width;
    const dy = (ev.clientY - start.y) / r.height;
    if (mode === 'move') {
      f.x = clamp(start.f.x + dx, 0, 1 - f.w);
      f.y = clamp(start.f.y + dy, 0, 1 - f.h);
    } else {
      const minW = 12 / r.width;
      const minH = 8 / r.height;
      let w = clamp(start.f.w + dx, minW, 1 - f.x);
      let h;
      if (keepAspect) {
        h = (w * start.f.h) / start.f.w;
        if (f.y + h > 1) { h = 1 - f.y; w = (h * start.f.w) / start.f.h; }
      } else {
        h = clamp(start.f.h + dy, minH, 1 - f.y);
      }
      f.w = w;
      f.h = h;
    }
    positionField(f);
  };
  const onUp = () => {
    target.removeEventListener('pointermove', onMove);
    target.removeEventListener('pointerup', onUp);
    target.removeEventListener('pointercancel', onUp);
  };
  target.addEventListener('pointermove', onMove);
  target.addEventListener('pointerup', onUp);
  target.addEventListener('pointercancel', onUp);
}

function select(f) {
  if (state.selected === f) return;
  state.selected?.el?.classList.remove('selected');
  state.selected = f;
  f?.el.classList.add('selected');
}

function removeField(f) {
  f.el.remove();
  state.fields = state.fields.filter((x) => x !== f);
  if (state.selected === f) state.selected = null;
}

document.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || $('dialog[open]')) return;
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected) {
    e.preventDefault();
    removeField(state.selected);
  } else if (e.key === 'Escape') {
    arm(null);
    select(null);
  }
});

// --------------------------------------------------------- file pickers
for (const id of ['#fileInput', '#fileInput2']) {
  $(id).addEventListener('change', (e) => {
    openFile(e.target.files?.[0]);
    e.target.value = '';
  });
}
const drop = $('#drop');
['dragenter', 'dragover'].forEach((t) =>
  window.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }),
);
['dragleave', 'drop'].forEach((t) =>
  window.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }),
);
window.addEventListener('drop', (e) => openFile(e.dataTransfer?.files?.[0]));

$('#mySigBtn').addEventListener('click', async () => {
  const sig = await openSignatureDialog('signature');
  if (sig) toast('Signature saved on this device.');
});

// ------------------------------------------------------------------ finish
const finishDlg = $('#finishDialog');
let lastOutput = null;

function outFileName() {
  let n = $('#outName').value.trim() || 'signed';
  if (!/\.pdf$/i.test(n)) n += '.pdf';
  return n.replace(/[\\/:*?"<>|]+/g, '-');
}

$('#finishBtn').addEventListener('click', () => {
  if (!state.pdf) return;
  select(null);
  lastOutput = null;
  $('#finishResult').hidden = true;
  $('#signerName').value = store.get('name') || '';
  $('#signerEmail').value = store.get('email') || '';
  $('#outName').value = state.fileName.replace(/\.[^.]+$/, '') + '-signed.pdf';
  const missing = state.fields.filter((f) => ['text', 'name', 'date'].includes(f.type) && !String(f.value).trim()).length;
  const warn = $('#finishWarn');
  if (!state.fields.length) {
    warn.textContent = 'You have not placed any fields yet. Close this and add your signature first.';
    warn.hidden = false;
  } else if (missing) {
    warn.textContent = `${missing} text field(s) are empty and will be left blank.`;
    warn.hidden = false;
  } else warn.hidden = true;
  $('#shareBtn').hidden = !(navigator.canShare && navigator.canShare({ files: [new File([''], 'x.pdf', { type: 'application/pdf' })] }));
  finishDlg.showModal();
});
$('#finishCancel').addEventListener('click', () => finishDlg.close());

async function produce() {
  const name = $('#signerName').value.trim();
  const email = $('#signerEmail').value.trim();
  if ($('#addAudit').checked && !name) {
    toast('Add your name for the certificate page.');
    $('#signerName').focus();
    return null;
  }
  store.set('name', name || store.get('name'));
  store.set('email', email || null);
  const file = outFileName();
  if (lastOutput?.file === file) return lastOutput;
  const btns = $$('#finishDialog .dialog-actions .btn');
  btns.forEach((b) => (b.disabled = true));
  try {
    const res = await buildSignedPdf({
      bytes: state.bytes,
      pdfjsDoc: state.pdf,
      fields: state.fields,
      fileName: state.fileName,
      signer: { name, email },
      addCertificate: $('#addAudit').checked,
    });
    lastOutput = { ...res, file };
    const out = $('#finishResult');
    out.innerHTML = '';
    out.append(
      document.createTextNode('Done. Fingerprint of the signed file (SHA-256):'),
      document.createElement('br'),
      Object.assign(document.createElement('code'), { textContent: res.hash || 'unavailable over plain http' }),
    );
    out.hidden = false;
    return lastOutput;
  } catch (err) {
    console.error(err);
    toast(`Could not create the signed PDF: ${err.message || err}`, 6000);
    return null;
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}

// Any edit to the options invalidates the cached output.
['#signerName', '#signerEmail', '#addAudit', '#outName'].forEach((id) =>
  $(id).addEventListener('input', () => (lastOutput = null)),
);

$('#downloadBtn').addEventListener('click', async () => {
  const res = await produce();
  if (!res) return;
  const url = URL.createObjectURL(new Blob([res.bytes], { type: 'application/pdf' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: res.file });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  toast('Signed PDF saved.');
});

$('#shareBtn').addEventListener('click', async () => {
  const res = await produce();
  if (!res) return;
  const file = new File([res.bytes], res.file, { type: 'application/pdf' });
  try {
    await navigator.share({ files: [file], title: res.file });
  } catch (err) {
    if (err?.name !== 'AbortError') toast('Sharing is not available here. Use Download instead.');
  }
});

// -------------------------------------------------------------- offline
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}

// Expose a tiny hook for automated tests.
window.__esign = { state, initialsOf };
