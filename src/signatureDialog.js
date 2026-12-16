import { $, $$, makeCanvas, trimCanvas, loadImage, fileToDataUrl, store, initialsOf, toast } from './util.js';

export const SCRIPT_FONTS = ['Dancing Script', 'Great Vibes', 'Caveat', 'Homemade Apple'];

const dlg = $('#sigDialog');
const pad = $('#pad');
let kind = 'signature'; // 'signature' | 'initials'
let tab = 'draw';
let color = '#111111';
let strokes = []; // [{color, pts:[[x,y,t],...]}] in CSS pixels
let current = null;
let font = SCRIPT_FONTS[0];
let uploaded = null; // HTMLImageElement
let resolver = null;

// ---------- Drawing pad ----------
function sizePad() {
  const r = pad.getBoundingClientRect();
  if (!r.width) return;
  const dpr = window.devicePixelRatio || 1;
  pad.width = Math.round(r.width * dpr);
  pad.height = Math.round(r.height * dpr);
  redraw();
}

function drawStroke(ctx, s, scale) {
  const p = s.pts;
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 2.6 * scale;
  if (p.length === 1) {
    ctx.beginPath();
    ctx.arc(p[0][0] * scale, p[0][1] * scale, 1.6 * scale, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(p[0][0] * scale, p[0][1] * scale);
  for (let i = 1; i < p.length - 1; i++) {
    const mx = (p[i][0] + p[i + 1][0]) / 2;
    const my = (p[i][1] + p[i + 1][1]) / 2;
    ctx.quadraticCurveTo(p[i][0] * scale, p[i][1] * scale, mx * scale, my * scale);
  }
  const last = p[p.length - 1];
  ctx.lineTo(last[0] * scale, last[1] * scale);
  ctx.stroke();
}

function redraw() {
  const ctx = pad.getContext('2d');
  ctx.clearRect(0, 0, pad.width, pad.height);
  const scale = pad.width / pad.getBoundingClientRect().width || 1;
  for (const s of strokes) drawStroke(ctx, s, scale);
}

function padPoint(e) {
  const r = pad.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

pad.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  pad.setPointerCapture(e.pointerId);
  current = { color, pts: [padPoint(e)] };
  strokes.push(current);
  redraw();
});
pad.addEventListener('pointermove', (e) => {
  if (!current) return;
  const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  for (const ev of evs.length ? evs : [e]) current.pts.push(padPoint(ev));
  redraw();
});
const endStroke = () => { current = null; };
pad.addEventListener('pointerup', endStroke);
pad.addEventListener('pointercancel', endStroke);
$('#padClear').addEventListener('click', () => { strokes = []; redraw(); });
$('#padUndo').addEventListener('click', () => { strokes.pop(); redraw(); });
$$('#colors .swatch').forEach((b) =>
  b.addEventListener('click', () => {
    color = b.dataset.color;
    $$('#colors .swatch').forEach((x) => x.classList.toggle('active', x === b));
  }),
);
window.addEventListener('resize', () => { if (dlg.open) sizePad(); });

function exportDrawing() {
  if (!strokes.length) return null;
  const r = pad.getBoundingClientRect();
  const scale = 3; // high resolution so it prints sharply
  const c = makeCanvas(r.width * scale, r.height * scale);
  const ctx = c.getContext('2d');
  for (const s of strokes) drawStroke(ctx, s, scale);
  return trimCanvas(c, 8);
}

// ---------- Typed ----------
function typedText() {
  const v = $('#typeName').value.trim();
  return kind === 'initials' && v.split(/\s+/).length > 1 ? initialsOf(v) : v;
}

function renderFontList() {
  const text = typedText() || (kind === 'initials' ? 'AB' : 'Your Name');
  const list = $('#fontList');
  list.innerHTML = '';
  for (const f of SCRIPT_FONTS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'font-opt' + (f === font ? ' active' : '');
    b.style.fontFamily = `"${f}", cursive`;
    b.style.color = color;
    b.textContent = text;
    b.addEventListener('click', () => { font = f; renderFontList(); });
    list.appendChild(b);
  }
}
$('#typeName').addEventListener('input', renderFontList);

async function exportTyped() {
  const text = typedText();
  if (!text) return null;
  const size = 140;
  await document.fonts.load(`${size}px "${font}"`, text);
  const probe = makeCanvas(10, 10).getContext('2d');
  probe.font = `${size}px "${font}"`;
  const w = probe.measureText(text).width;
  const c = makeCanvas(w + size, size * 2);
  const ctx = c.getContext('2d');
  ctx.font = `${size}px "${font}"`;
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, size / 2, size);
  return trimCanvas(c, 8);
}

// ---------- Upload ----------
$('#sigUpload').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    uploaded = await loadImage(await fileToDataUrl(file));
    $('#uploadPreview').src = uploaded.src;
    $('#uploadPreview').hidden = false;
    $('#uploadLabel').textContent = 'Tap to choose another image';
  } catch (err) {
    toast(err.message);
  }
});

function exportUpload() {
  if (!uploaded) return null;
  const max = 1600;
  const s = Math.min(1, max / Math.max(uploaded.naturalWidth, uploaded.naturalHeight));
  const c = makeCanvas(uploaded.naturalWidth * s, uploaded.naturalHeight * s);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(uploaded, 0, 0, c.width, c.height);
  if ($('#removeBg').checked) {
    const img = ctx.getImageData(0, 0, c.width, c.height);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      // Fade out paper-coloured pixels; keep ink.
      const a = lum >= 215 ? 0 : lum <= 150 ? 1 : (215 - lum) / 65;
      d[i + 3] = Math.round(d[i + 3] * a);
    }
    ctx.putImageData(img, 0, 0);
  }
  return trimCanvas(c, 4) || c;
}

// ---------- Tabs & lifecycle ----------
function showTab(t) {
  tab = t;
  $$('#sigDialog .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  $$('#sigDialog .tabpanel').forEach((p) => (p.hidden = p.dataset.panel !== t));
  if (t === 'draw') requestAnimationFrame(sizePad);
  if (t === 'type') renderFontList();
}
$$('#sigDialog .tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

function close(result) {
  const r = resolver;
  resolver = null;
  dlg.close();
  r?.(result);
}

$('#sigCancel').addEventListener('click', () => close(null));
dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(null); });

$('#sigSave').addEventListener('click', async () => {
  let canvas = null;
  if (tab === 'draw') canvas = exportDrawing();
  else if (tab === 'type') canvas = await exportTyped();
  else canvas = exportUpload();
  if (!canvas) {
    toast(tab === 'draw' ? 'Draw your signature first.' : tab === 'type' ? 'Type your name first.' : 'Choose an image first.');
    return;
  }
  if (tab === 'type' && kind === 'signature') store.set('name', $('#typeName').value.trim());
  const sig = { dataUrl: canvas.toDataURL('image/png'), w: canvas.width, h: canvas.height };
  store.set(kind, sig);
  window.dispatchEvent(new CustomEvent('esign:signature-saved', { detail: { kind, sig } }));
  close(sig);
});

/**
 * Open the signature dialog. Resolves with {dataUrl, w, h} or null if cancelled.
 * @param {'signature'|'initials'} k
 */
export function openSignatureDialog(k = 'signature') {
  kind = k;
  $('#sigTitle').textContent = k === 'initials' ? 'Your initials' : 'Your signature';
  strokes = [];
  uploaded = null;
  $('#uploadPreview').hidden = true;
  $('#uploadLabel').textContent =
    k === 'initials' ? 'Choose a photo of your initials on white paper' : 'Choose a photo of your signature on white paper';
  const name = store.get('name') || '';
  $('#typeName').value = k === 'initials' ? initialsOf(name) : name;
  $('#typeName').placeholder = k === 'initials' ? 'Type your initials' : 'Type your full name';
  dlg.showModal();
  showTab(tab);
  return new Promise((res) => { resolver = res; });
}
