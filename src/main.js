import './style.css';
import '@fontsource/dancing-script/400.css';
import '@fontsource/great-vibes/400.css';
import '@fontsource/caveat/400.css';
import '@fontsource/homemade-apple/400.css';
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { $, $$, clamp, toast, store, initialsOf, sha256Hex } from './util.js';
import { openSignatureDialog } from './signatureDialog.js';
import { PDFDocument } from 'pdf-lib';
import { buildSignedPdf, imageToPdf, measureTextField, CHECK_SVG } from './pdf.js';
import { setupNoFile } from './nofile.js';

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
  // 'self': sign it yourself. 'prepare': place fields for other signers.
  // 'sign': fill your own fields on a document someone sent you.
  mode: 'self',
  assignee: 0, // prepare: the signer new fields belong to
  signers: [], // prepare/sign: [{ name, color }]
  you: null, // sign: your signer slot
};
/** Filled in by the send-for-signature module when it loads. */
const hooks = {};
const SIGNER_COLORS = ['#1f4fd1', '#b3261e', '#1b7f3b', '#8e24aa', '#c25e00', '#00838f'];
const FIELD_LABEL = { signature: 'Signature', initials: 'Initials', name: 'Name', date: 'Date', text: 'Text', check: 'Check' };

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

async function loadPdf(bytes, name, { mode = 'self' } = {}) {
  if (mode === 'self' && state.mode !== 'self') hooks.leave?.();
  state.mode = mode;
  // pdf.js takes ownership of the buffer it is given, so hand it a copy.
  const pdf = await pdfjs.getDocument({
    data: bytes.slice(),
    cMapUrl: `${ASSETS}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${ASSETS}standard_fonts/`,
    wasmUrl: `${ASSETS}wasm/`,
  }).promise;

  state.pdf?.loadingTask?.destroy();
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
  $('#tools').hidden = mode === 'sign';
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
  if (state.mode === 'prepare') return placeForSigner(e, p, tool);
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

/** Prepare mode: a placeholder that one signer fills in later. */
function placeForSigner(e, p, tool) {
  const r = p.layer.getBoundingClientRect();
  const W = r.width;
  const H = r.height;
  const size = {
    signature: [0.3 * W, 0.1 * W],
    initials: [0.1 * W, 0.05 * W],
    check: [0.025 * H, 0.025 * H],
  }[tool] ?? [W * (tool === 'text' ? 0.3 : 0.18), H * 0.024];
  const [wpx, hpx] = [Math.min(size[0], W), Math.min(size[1], H)];
  const field = {
    id: state.nextId++,
    type: tool,
    page: p.num,
    x: clamp((e.clientX - r.left - wpx / 2) / W, 0, 1 - wpx / W),
    y: clamp((e.clientY - r.top - hpx / 2) / H, 0, 1 - hpx / H),
    w: wpx / W,
    h: hpx / H,
    value: '',
    signer: state.assignee,
  };
  state.fields.push(field);
  mountField(field);
  arm(null);
  select(field);
}

/** A field that belongs to a signer of a request (prepare or sign mode). */
function mountSignerField(f, el) {
  const who = state.signers[f.signer] ?? { name: `Signer ${f.signer + 1}`, color: SIGNER_COLORS[0] };
  el.style.setProperty('--c', who.color);
  el.classList.add('field-ph');
  const label = () => {
    const span = document.createElement('span');
    span.className = 'ph';
    span.append(FIELD_LABEL[f.type] || f.type, Object.assign(document.createElement('small'), { textContent: who.name }));
    return span;
  };
  if (state.mode === 'prepare') {
    el.appendChild(label());
    return true; // movable, like any field
  }
  // Sign mode: only your own fields are shown, and they are filled, not moved.
  el.classList.add('field-mine');
  const show = () => {
    el.replaceChildren();
    if ((f.type === 'signature' || f.type === 'initials') && f.value?.dataUrl) {
      el.appendChild(Object.assign(document.createElement('img'), { src: f.value.dataUrl, alt: f.type }));
    } else if (f.type === 'check' && f.value) {
      el.innerHTML = CHECK_SVG;
    } else if (['text', 'name', 'date'].includes(f.type)) {
      const input = document.createElement('input');
      input.type = 'text';
      input.value = f.value || '';
      input.placeholder = `${FIELD_LABEL[f.type]} (${who.name})`;
      input.setAttribute('aria-label', f.type);
      input.addEventListener('input', () => {
        f.value = input.value;
        if (f.type === 'name') store.set('name', input.value.trim());
      });
      el.appendChild(input);
    } else {
      const l = label();
      l.firstChild.textContent = { check: 'Tap to check', signature: 'Tap to sign', initials: 'Tap for initials' }[f.type];
      el.appendChild(l);
    }
    el.classList.toggle('filled', !!f.value);
  };
  if (f.type === 'name' && !f.value) f.value = store.get('name') || '';
  if (f.type === 'date' && !f.value) f.value = new Date().toLocaleDateString();
  el.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    if (f.type === 'check') f.value = f.value ? '' : 'x';
    else if (f.type === 'signature' || f.type === 'initials') {
      const sig = await getSignature(f.type, { forceNew: !!f.value });
      if (!sig) return;
      f.value = sig;
    } else return;
    show();
  });
  show();
  return false;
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

  if (f.signer !== undefined) {
    const movable = mountSignerField(f, el);
    positionField(f);
    pageOf(f).layer.appendChild(el);
    if (!movable) return;
  } else if (f.type === 'signature' || f.type === 'initials') {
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

  if (f.signer === undefined) {
    positionField(f);
    pageOf(f).layer.appendChild(el);
  }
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
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected && state.mode !== 'sign') {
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
window.addEventListener('drop', (e) => {
  const file = e.dataTransfer?.files?.[0];
  if ($('#verifyDialog').open) verifyFile(file);
  else openFile(file);
});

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
  if (state.mode !== 'self') return hooks.finish?.();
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

function showResult(res) {
  const out = $('#finishResult');
  out.innerHTML = '';
  out.append(
    document.createTextNode('Done. Fingerprint of the signed file (SHA-256):'),
    document.createElement('br'),
    Object.assign(document.createElement('code'), { textContent: res.hash || 'unavailable over plain http' }),
  );
  if (res.record) {
    out.append(
      document.createElement('br'),
      document.createTextNode(`Recorded on the Internet Computer as record #${res.record.id} at ${res.record.time.toLocaleString()}.`),
    );
  }
  out.hidden = false;
}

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
  const principal = icp?.principal();
  const space = account?.currentSpace() ?? null;
  const logId = space || icp?.sharedId;
  const onChain = !!(principal && logId && $('#icpRecord').checked);
  if (lastOutput?.file === file && (!onChain || lastOutput.record)) return lastOutput;
  const btns = $$('#finishDialog .dialog-actions .btn');
  btns.forEach((b) => (b.disabled = true));
  try {
    if (lastOutput?.file !== file) {
      const res = await buildSignedPdf({
        bytes: state.bytes,
        pdfjsDoc: state.pdf,
        fields: state.fields,
        fileName: state.fileName,
        signer: { name, email },
        addCertificate: $('#addAudit').checked,
        icp: onChain ? { principal, canisterId: logId, verifyUrl: verifyUrl() } : null,
        seal: {
          reason: onChain ? `Signed by ${name || 'the signer'}; record on the Internet Computer` : `Signed by ${name || 'the signer'}`,
          commonName: 'Self e-Signature',
          organization: onChain ? logId : 'Signed on this device',
        },
      });
      lastOutput = { ...res, file, record: null };
    }
    if (onChain) {
      if (!lastOutput.hash) throw new Error('Recording on-chain needs the app to be opened over https.');
      toast('Recording on the Internet Computer…', 8000);
      // Same bytes on a retry, so a failed call can simply be tried again.
      lastOutput.record = await icp.attest(lastOutput.hash, lastOutput.originalHash, space);
      toast('Recorded on the Internet Computer.');
    }
    showResult(lastOutput);
    return lastOutput;
  } catch (err) {
    console.error(err);
    const what = lastOutput && onChain && !lastOutput.record ? 'Could not record the signature on-chain' : 'Could not create the signed PDF';
    toast(`${what}: ${err.message || err}. Try again, or untick the on-chain option.`, 8000);
    return null;
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}

// Any edit to the options invalidates the cached output.
['#signerName', '#signerEmail', '#addAudit', '#outName', '#icpRecord'].forEach((id) =>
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

// ------------------------------------------------- Internet Identity (optional)
// Only when a signature-log canister is configured: at build time, or by the
// ic_env cookie an ICP-hosted copy receives. Otherwise none of this loads.
let icp = null;
const icpConfigured = !!(import.meta.env.VITE_SIGNATURES_CANISTER_ID || import.meta.env.VITE_SPACES) || /(?:^|;\s*)ic_env=/.test(document.cookie);

function verifyUrl() {
  return `${location.origin}${location.pathname}#verify`;
}

let account = null;

function renderIcp() {
  const principal = icp.principal();
  const space = account?.currentSpace();
  $('#icpSignedOut').hidden = !!principal;
  $('#icpSignedIn').hidden = !principal;
  $('#icpPrincipal').textContent = principal || '';
  $('#icpWhere').textContent = space
    ? `Recorded in your own space ${space}.`
    : icp.sharedId
      ? 'You have no space yet, so this goes to the shared public log. Set up your own space from your account.'
      : 'Set up your space from your account to record signatures.';
  $('#icpRecord').disabled = !space && !icp.sharedId;
  lastOutput = null;
}

async function setupIcp() {
  $('#verifyBtn').hidden = false;
  $('#icpBox').hidden = false;
  account = await import('./account.js');
  account.setupAccount(icp, { onStateChange: renderIcp });
  renderIcp();
  const requests = await import('./requests.js');
  requests.setupRequests(icp, account, {
    state, hooks, loadPdf, mountField, arm, select, layoutPages, getSignature, verifyUrl, SIGNER_COLORS,
  });
  const signIn = (provider) =>
    // Straight from the click, so the browser lets Internet Identity open.
    icp.signIn(provider).then(
      async () => { await account.reloadSpace(); toast('Signed in with Internet Identity.'); },
      (err) => { console.error(err); toast(`Sign-in did not complete: ${err.message || err}`, 5000); },
    );
  $('#icpSignIn').addEventListener('click', () => signIn('google'));
  $('#icpSignInOther').addEventListener('click', () => signIn(null));
  $('#icpSignOut').addEventListener('click', async () => {
    await icp.signOut();
    await account.reloadSpace();
  });
  if (location.hash === '#verify') openVerify();
  if (location.hash === '#account') account.openAccount();
}

const icpReady = icpConfigured
  ? import('./icp/index.js')
      .then(async (m) => {
        icp = m.createIcp();
        if (icp) await setupIcp();
        return icp;
      })
      .catch((err) => {
        console.error('Internet Identity is unavailable:', err);
        return null;
      })
  : Promise.resolve(null);

setupNoFile(openFile);

// ------------------------------------------------------------------ verify
const verifyDlg = $('#verifyDialog');

function openVerify() {
  $('#verifyResult').innerHTML = '';
  $('#verifyLabel').textContent = 'Choose a file';
  verifyDlg.showModal();
}

const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};

async function verifyFile(file) {
  if (!file || !icp) return;
  const out = $('#verifyResult');
  $('#verifyLabel').textContent = file.name;
  out.replaceChildren(el('div', { textContent: 'Checking…' }));
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const hash = await sha256Hex(bytes);
    if (!hash) throw new Error('Verifying needs the app to be opened over https.');
    // A signed PDF names the log it was recorded in (the signer's own space).
    let logId = null;
    try {
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
      logId = (doc.getKeywords() || '').match(/icp-signature-log:([a-z0-9-]+)/)?.[1] ?? null;
    } catch { /* not a PDF, or unreadable: check the shared log only */ }
    const records = await icp.findByHash(hash, logId);
    const me = icp.principal();
    const items = records.map((r) => {
      const signedFile = r.documentHash === hash;
      return el(
        'div',
        { className: `verify-record${signedFile ? '' : ' original'}` },
        el('b', { textContent: signedFile ? '✔ This exact file was signed' : '✔ This document was signed (this is the original, before signing)' }),
        el('div', {}, 'By ', el('code', { textContent: r.signer }), r.signer === me ? ' (you)' : ''),
        el('div', { textContent: `On ${r.time.toLocaleString()} (${r.time.toISOString()} UTC) · record #${r.id}` }),
        el('div', { className: 'hash' }, r.log === icp.sharedId ? 'In the shared public log ' : "In the signer's own space ", el('code', { textContent: r.log })),
      );
    });
    if (!items.length) {
      items.push(
        el(
          'div',
          { className: 'verify-none' },
          el('b', { textContent: 'No on-chain record for this file' }),
          el('div', { textContent: 'Either it was not recorded, or it is not the exact file that was signed. Any change, even re-saving it, changes its fingerprint.' }),
        ),
      );
    }
    out.replaceChildren(el('div', { className: 'hash' }, 'SHA-256 ', el('code', { textContent: hash })), ...items);
  } catch (err) {
    console.error(err);
    out.replaceChildren(el('div', { className: 'verify-none', textContent: `Could not check this file: ${err.message || err}` }));
  }
}

$('#verifyBtn').addEventListener('click', openVerify);
$('#verifyClose').addEventListener('click', () => verifyDlg.close());
$('#verifyInput').addEventListener('change', (e) => {
  verifyFile(e.target.files?.[0]);
  e.target.value = '';
});

// Expose a tiny hook for automated tests.
window.__esign = { state, hooks, initialsOf, icpReady, account: () => account };
