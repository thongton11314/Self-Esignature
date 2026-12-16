// Send for signature (owner) and sign what someone sent you (signer).
// Loaded only when the Internet Computer features are configured.
import { $, $$, toast, store } from './util.js';
import { buildSignedPdf } from './pdf.js';
import { parseLink, signLink, ownerLink, b64url, fromB64url, newCode } from './icp/requests.js';
import { remind } from './reminders.js';

let icp;
let account;
let app;
const KEYS = 'self-esign:v1:requests:';
const short = (p) => (p ? `${p.slice(0, 5)}…${p.slice(-3)}` : '');
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k != null));
  return e;
};
const base = () => `${location.origin}${location.pathname}`;
const busy = async (btns, fn) => {
  btns.forEach((b) => (b.disabled = true));
  try {
    return await fn();
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
};

// ---------------------------------------------- owner's keys (this device only)
// The canister never sees keys or link secrets, so the owner keeps them here
// (and in their owner link, which works on any device).
const keyring = (space) => store.get(KEYS + space) || {};
function remember(space, id, entry) {
  const all = keyring(space);
  all[String(id)] = { ...(all[String(id)] || {}), ...entry };
  store.set(KEYS + space, all);
}
const keyFor = (space, id) => {
  const k = keyring(space)[String(id)]?.key;
  return k ? fromB64url(k) : null;
};

// ===================================================== owner: prepare and send
function renderChips() {
  const chips = $('#signerChips');
  chips.replaceChildren(
    ...app.state.signers.map((s, i) => {
      const b = el('button', { type: 'button', className: `chip${i === app.state.assignee ? ' on' : ''}` }, el('i'), s.name);
      b.style.setProperty('--c', s.color);
      b.title = 'Fields you place now are for this signer. Double-click to rename.';
      b.addEventListener('click', () => {
        app.state.assignee = i;
        renderChips();
      });
      b.addEventListener('dblclick', () => {
        const name = prompt('Signer name', s.name);
        if (name?.trim()) {
          s.name = name.trim();
          refreshFields();
          renderChips();
        }
      });
      return b;
    }),
  );
}

function refreshFields() {
  for (const f of app.state.fields) {
    f.el?.remove();
    app.mountField(f);
  }
}

function addSigner(name) {
  const n = app.state.signers.length;
  app.state.signers.push({ name: name || `Signer ${n + 1}`, email: '', color: app.SIGNER_COLORS[n % app.SIGNER_COLORS.length] });
  app.state.assignee = n;
  renderChips();
}

/** Where requests live: the person's own space, else the free community canister. */
const home = () => account.currentSpace() || icp.sharedId;

async function startPrepare() {
  if (!icp.principal() || !home()) {
    toast('Sign in first: your requests and their audit trail are kept on the Internet Computer.');
    account.openAccount();
    return;
  }
  const own = app.state.fields.filter((f) => f.signer === undefined);
  if (own.length && !confirm('Your own fields on this page will be removed. Continue?')) return;
  own.forEach((f) => f.el.remove());
  app.state.fields = [];
  app.state.mode = 'prepare';
  app.state.signers = [];
  addSigner(store.get('lastSigner') || 'Signer 1');
  $('#signersBar').hidden = false;
  $('#sendBtn').hidden = true;
  $('#finishBtn').textContent = 'Send…';
  $('#hint').textContent = 'Pick a signer, pick a field, then tap the page where they sign.';
}

function leavePrepare() {
  app.state.mode = 'self';
  app.state.signers = [];
  for (const f of app.state.fields.filter((x) => x.signer !== undefined)) f.el.remove();
  app.state.fields = app.state.fields.filter((x) => x.signer === undefined);
  $('#signersBar').hidden = true;
  $('#sendBtn').hidden = false;
  $('#finishBtn').textContent = 'Finish';
  $('#hint').textContent = 'Pick a field, then tap the page where it goes.';
}

function openSend() {
  const { state } = app;
  const missing = state.signers.filter((_, i) => !state.fields.some((f) => f.signer === i && (f.type === 'signature' || f.type === 'initials')));
  if (missing.length) {
    toast(`Place a signature field for ${missing.map((s) => s.name).join(', ')} first.`, 4000);
    return;
  }
  $('#sendTitle').value = state.fileName.replace(/\.[^.]+$/, '');
  $('#sendSigners').replaceChildren(
    ...state.signers.map((s, i) =>
      el(
        'div',
        { className: 'send-signer' },
        el('span', { className: 'dot', style: `--c:${s.color}`, textContent: $('#anyOrder').checked ? '•' : String(i + 1) }),
        Object.assign(el('input', { className: 'input', value: s.name, placeholder: 'Name' }), { oninput: (e) => (s.name = e.target.value) }),
        Object.assign(el('input', { className: 'input', type: 'email', value: s.email, placeholder: 'Email (optional, for sending the link)' }), {
          oninput: (e) => (s.email = e.target.value.trim()),
        }),
        codeField(s),
      ),
    ),
  );
  $('#sendForm').hidden = false;
  $('#sendLinks').hidden = true;
  $('#sendProgress').hidden = true;
  $('#sendGo').hidden = false;
  $('#sendClose').textContent = 'Cancel';
  $('#sendFree').hidden = !!account.currentSpace();
  $('#sendDialog').showModal();
}

async function send() {
  const { state } = app;
  const space = home();
  const progress = (t) => Object.assign($('#sendProgress'), { hidden: false, textContent: t });
  const title = $('#sendTitle').value.trim() || state.fileName;
  const anyOrder = $('#anyOrder').checked;
  const meta = {
    v: 1,
    title,
    fileName: state.fileName,
    from: store.get('name') || null,
    certificate: $('#sendCert').checked,
    signers: state.signers.map((s, i) => ({ name: s.name.trim() || `Signer ${i + 1}`, email: s.email || null, order: anyOrder ? 1 : i + 1 })),
    fields: state.fields
      .filter((f) => f.signer !== undefined)
      .map(({ type, page, x, y, w, h, signer }) => ({ type, page, x, y, w, h, signer })),
  };
  await busy([$('#sendGo')], async () => {
    try {
      progress('Encrypting on this device…');
      const r = await icp.requests.create(
        await icp.identity(),
        space,
        { bytes: state.bytes, meta, signers: meta.signers.map((s, i) => ({ order: s.order, code: state.signers[i].code || null })), days: Number($('#sendDays').value) },
        progress,
      );
      remember(space, r.id, { key: b64url(r.key), title, links: r.links.map((l) => ({ slot: l.slot, secret: b64url(l.secret), code: l.code })) });
      store.set('lastSigner', null);
      progress(space === icp.sharedId ? 'Sent. The document is stored encrypted in the free community canister.' : `Sent. The document is stored encrypted in your space ${space}.`);
      showLinks(space, r.id, r.key, meta, r.links);
      leavePrepare();
    } catch (err) {
      console.error(err);
      progress(`Could not send: ${err.message || err}`);
    }
  });
}

/** Per-signer access code: on by default, a fresh 6-digit code the sender can change. */
function codeField(s) {
  if (s.code === undefined) s.code = newCode();
  const input = el('input', { className: 'input code-input', value: s.code || '', inputMode: 'numeric', maxLength: 12, ariaLabel: 'Access code' });
  const box = el('input', { type: 'checkbox', checked: !!s.code });
  const sync = () => {
    input.disabled = !box.checked;
    s.code = box.checked ? input.value.replace(/\s+/g, '') || newCode() : null;
    if (box.checked) input.value = s.code;
  };
  box.onchange = sync;
  input.onchange = sync;
  sync();
  return el('label', { className: 'code-field', title: 'The signer needs this code as well as the link. Tell it to them by phone or text, not in the same email.' }, box, ' Access code ', input);
}

const mailers = new Map();
/** The email service of a space (cached), or null. */
function mailerOf(space) {
  if (!mailers.has(space)) mailers.set(space, icp.requests.mailer(space).catch(() => null));
  return mailers.get(space);
}
export function forgetMailer(space) {
  mailers.delete(space);
}

function linkRow(space, id, key, meta, l, { reminder = false } = {}) {
  const s = meta.signers[l.slot];
  // With an access code the key stays out of the link; the canister releases it for the right code.
  const url = signLink(base(), { space, id, slot: l.slot, secret: l.secret, key: l.code ? null : key });
  const copy = el('button', { type: 'button', className: 'btn small', textContent: 'Copy link' });
  copy.onclick = async () => {
    await navigator.clipboard?.writeText(url);
    toast(`Link for ${s.name} copied. Send it only to them.`);
  };
  const mail = el('button', { type: 'button', className: 'btn small', textContent: reminder ? 'Remind' : s.email ? 'Email' : 'Share' });
  // The canister emails coded (keyless) links when an email service is set up.
  mailerOf(space).then((m) => {
    if (m && l.code && s.email) mail.textContent = reminder ? 'Email reminder' : 'Email invite';
  });
  mail.onclick = async () => {
    mail.disabled = true;
    try {
      const m = await mailerOf(space);
      const viaService = m && l.code ? async (to, subject, text) => icp.requests.sendInvite(await icp.identity(), space, id, l.slot, { to, subject, text }) : null;
      const how = await remind({ email: s.email, name: s.name, title: meta.title, link: url, from: meta.from, reminder, coded: !!l.code, viaService });
      if (how === 'sent') toast(`Emailed to ${s.email}. Give them the access code another way.`, 5000);
    } catch (err) {
      toast(err.message, 6000);
    } finally {
      mail.disabled = false;
    }
  };
  const code = l.code ? el('span', { className: 'code-chip', title: 'Tell them this code by phone or text, not with the link.', textContent: `Code ${l.code}` }) : null;
  return el('div', { className: 'link-row' }, el('b', { textContent: `${meta.signers[l.slot].order}. ${s.name}` }), el('code', { textContent: `${url.slice(0, 48)}…` }), code, copy, mail);
}

function showLinks(space, id, key, meta, links) {
  $('#sendForm').hidden = true;
  $('#sendGo').hidden = true;
  $('#sendClose').textContent = 'Done';
  const own = ownerLink(base(), { space, id, key });
  const copyOwn = el('button', { type: 'button', className: 'btn small', textContent: 'Copy my link' });
  copyOwn.onclick = async () => {
    await navigator.clipboard?.writeText(own);
    toast('Your own link copied. Keep it to follow this request on another device.');
  };
  $('#sendLinks').replaceChildren(
    el('p', { className: 'small', textContent: 'Send each person their own link. Each link only works for one signer, and stops working for others once they sign in.' }),
    ...links.map((l) => linkRow(space, id, key, meta, l)),
    el('div', { className: 'link-row' }, el('b', { textContent: 'You' }), el('span', { className: 'small muted', textContent: 'Follow progress and get the signed copy from your account, or with your own link.' }), copyOwn),
  );
  $('#sendLinks').hidden = false;
}

// ===================================================== owner: follow requests
const STATUS = { draft: 'Not sent', open: 'Waiting for signatures', completed: '✔ Signed by everyone', declined: '✖ Declined', revoked: 'Stopped', expired: 'Expired' };

async function openRequests(focus = null) {
  $('#reqMsg').hidden = true;
  $('#requestsDialog').open || $('#requestsDialog').showModal();
  if (focus) return showRequest(focus.space, focus.id, focus.key);
  $('#reqDetail').hidden = true;
  $('#reqBack').hidden = true;
  $('#reqTitle').textContent = 'Sent for signature';
  const list = $('#reqList');
  list.hidden = false;
  list.replaceChildren(el('div', { className: 'small', textContent: 'Loading…' }));
  const space = home();
  if (!space || !icp.principal()) {
    list.replaceChildren(el('div', { className: 'small', textContent: 'Sign in to see the documents you sent for signature.' }));
    return;
  }
  try {
    const rows = await icp.requests.list(await icp.identity(), space, (id) => keyFor(space, id));
    list.replaceChildren(
      ...(rows.length
        ? rows.map((r) => {
            const b = el(
              'button',
              { type: 'button', className: 'req-row' },
              el('b', { textContent: r.details?.title || `Request #${r.id} (open it with your own link on this device)` }),
              el('span', { className: 'small', textContent: `${STATUS[r.status]} · ${r.signed} of ${r.signers} signed · sent ${r.createdAt.toLocaleDateString()}` }),
            );
            b.onclick = () => showRequest(space, r.id, keyFor(space, r.id));
            return b;
          })
        : [el('div', { className: 'small', textContent: 'Nothing sent yet. Open a document and choose "Send for signature".' })]),
    );
  } catch (err) {
    list.replaceChildren(el('div', { className: 'verify-none', textContent: `Could not load your requests: ${err.message}` }));
  }
}

async function showRequest(space, id, key) {
  const detail = $('#reqDetail');
  $('#reqList').hidden = true;
  $('#reqBack').hidden = false;
  detail.hidden = false;
  detail.replaceChildren(el('div', { className: 'small', textContent: 'Loading…' }));
  if (!key) {
    detail.replaceChildren(el('div', { className: 'verify-none', textContent: 'The key for this request is not on this device. Open your own link for it (shown when you sent it).' }));
    return;
  }
  const identity = await icp.identity();
  let v;
  try {
    v = await icp.requests.open(identity, space, id, null, key);
  } catch (err) {
    detail.replaceChildren(el('div', { className: 'verify-none', textContent: err.message }));
    return;
  }
  const meta = v.details;
  const saved = keyring(space)[String(id)] || {};
  $('#reqTitle').textContent = meta.title;
  const act = (label, fn, cls = 'btn small') => {
    const b = el('button', { type: 'button', className: cls, textContent: label });
    b.onclick = () => busy([b], async () => {
      try {
        await fn();
      } catch (err) {
        toast(err.message || String(err), 5000);
      }
    });
    return b;
  };
  const rows = v.signers.map((s) => {
    const m = meta.signers[s.slot];
    const state =
      s.state === 'signed' ? `✔ Signed ${s.at.toLocaleString()}` : s.state === 'declined' ? `✖ Declined ${s.at.toLocaleString()}` : s.opened ? 'Opened, not signed yet' : 'Not opened yet';
    const savedLink = saved.links?.find((l) => l.slot === s.slot);
    const actions = [];
    if (s.codeLocked) actions.push(el('div', { className: 'warn small', textContent: 'Locked after 5 wrong access codes. Make a new link.' }));
    if (v.status === 'open' && s.state === 'pending') {
      if (savedLink) actions.push(linkRow(space, id, key, meta, { slot: s.slot, secret: fromB64url(savedLink.secret), code: savedLink.code }, { reminder: true }));
      actions.push(
        act('New link', async () => {
          if (!confirm(`Make a new link for ${m.name}? Their current link stops working.`)) return;
          const l = await icp.requests.replaceLink(identity, space, id, s.slot, { key, code: s.hasCode ? newCode() : null });
          remember(space, id, { links: [...(saved.links || []).filter((x) => x.slot !== s.slot), { slot: s.slot, secret: b64url(l.secret), code: l.code }] });
          toast(`New link ready for ${m.name}.`);
          showRequest(space, id, key);
        }),
      );
    }
    return el(
      'div',
      { className: 'req-signer' },
      el('div', {}, el('b', { textContent: `${m.order}. ${m.name}` }), ' ', el('span', { className: 'small muted', textContent: m.email || '' })),
      el('div', { className: 'small', textContent: state + (s.by ? ` · ID ${short(s.by)}` : s.boundTo ? ` · ID ${short(s.boundTo)}` : '') }),
      ...actions,
    );
  });
  const buttons = [act('Audit trail', () => showAudit(space, id, null, meta, identity))];
  if (v.hasDocument) {
    buttons.push(
      act(v.status === 'completed' ? 'Download signed PDF' : 'Download current copy', async () => {
        const bytes = await icp.requests.download(identity, space, id, null, key, v.chunkCount, v.currentHash);
        saveFile(bytes, `${meta.title}${v.status === 'completed' ? '-signed' : ''}.pdf`);
      }, 'btn small primary'),
    );
  }
  if (v.status === 'open') {
    buttons.push(act('Extend 14 days', async () => { await icp.requests.extend(identity, space, id, 14); showRequest(space, id, key); }));
    buttons.push(
      act('Stop request', async () => {
        if (!confirm('Stop this request? All links stop working and the encrypted document is deleted. The audit trail stays.')) return;
        await icp.requests.revoke(identity, space, id);
        showRequest(space, id, key);
      }),
    );
  } else if (v.hasDocument) {
    buttons.push(
      act('Delete document', async () => {
        if (!confirm('Delete the encrypted document from your space? Download it first. The audit trail and signature records stay.')) return;
        await icp.requests.deleteDocument(identity, space, id);
        showRequest(space, id, key);
      }),
    );
  }
  detail.replaceChildren(
    el('div', { className: 'good' }, el('b', { textContent: STATUS[v.status] }), el('span', { className: 'small', textContent: `Links work until ${v.expiresAt.toLocaleString()}` })),
    ...rows,
    el('div', { className: 'row wrap' }, ...buttons),
    el('div', { className: 'hash small muted' }, 'Original SHA-256 ', el('code', { textContent: v.originalHash })),
  );
}

function saveFile(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const a = el('a', { href: url, download: name.replace(/[\\/:*?"<>|]+/g, '-') });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ------------------------------------------------------------ audit trail
const KIND = {
  created: 'Request created',
  sent: 'Sent for signature',
  opened: 'Opened the link',
  viewed: 'Viewed the document again',
  signed: 'Signed',
  declined: 'Declined to sign',
  completed: 'Completed: everyone signed',
  revoked: 'Request stopped by the sender',
  linkReplaced: 'Link replaced by the sender',
  wrongCode: 'Entered a wrong access code',
  unlocked: 'Entered the right access code',
  invited: 'Invite emailed',
  extended: 'Deadline extended',
  documentDeleted: 'Encrypted document deleted by the sender',
};

function eventText(e, meta) {
  const who = e.slot != null ? meta.signers[e.slot]?.name ?? `Signer ${e.slot + 1}` : e.kind === 'completed' ? null : 'Sender';
  return [who, KIND[e.kind] || e.kind, e.by ? `(ID ${e.by})` : null, e.hash ? `· file ${e.hash.slice(0, 16)}…` : null].filter(Boolean).join(' ');
}

async function showAudit(space, id, link, meta, identity) {
  const list = $('#auditList');
  list.replaceChildren(el('li', { textContent: 'Loading…' }));
  $('#auditDialog').showModal();
  try {
    const events = await icp.requests.audit(identity, space, id, link);
    list.replaceChildren(
      ...events.map((e) =>
        el(
          'li',
          {},
          el('time', { textContent: e.at.toLocaleString(), title: `${e.at.toISOString()} (Internet Computer time)` }),
          el('span', { textContent: eventText(e, meta) }),
        ),
      ),
    );
  } catch (err) {
    list.replaceChildren(el('li', { textContent: err.message }));
  }
}

// ========================================================== signer: sign it
const signing = { link: null, view: null, key: null, code: null };

function banner(text, { canSign = false, done = false } = {}) {
  $('#signBanner').hidden = false;
  $('#signBannerText').replaceChildren(...[].concat(text));
  $('#signGo').hidden = !canSign;
  $('#signDecline').hidden = !canSign;
  $('#finishBtn').disabled = !canSign;
  $('#finishBtn').textContent = done ? 'Finish' : 'Sign';
}

async function signerIdentity() {
  return icp.principal() ? icp.identity() : null;
}

/** A link with an access code: ask for it, then get the key from the canister. */
function askCode(link, note = '') {
  const input = el('input', { className: 'input code-input', inputMode: 'numeric', autocomplete: 'one-time-code', placeholder: '6-digit code', maxLength: 12 });
  const go = el('button', { type: 'button', className: 'btn small primary', textContent: 'Open document' });
  const submit = async () => {
    if (!input.value.trim()) return input.focus();
    go.disabled = true;
    try {
      signing.key = await icp.requests.unlock(await signerIdentity(), link.space, link.id, link, input.value);
      signing.code = input.value;
      await openSignLink(link);
    } catch (err) {
      go.disabled = false;
      if (['wrongCode', 'codeLocked'].includes(err.code)) askCode(link, err.message);
      else banner(err.message || String(err));
    }
  };
  go.onclick = submit;
  input.onkeydown = (e) => e.key === 'Enter' && submit();
  banner([
    el('b', { textContent: 'This document is protected with an access code. ' }),
    'The sender gave it to you separately, for example by phone or text. ',
    note ? el('span', { className: 'warn-inline', textContent: note }) : null,
    el('div', { className: 'code-ask' }, input, go),
  ].filter(Boolean));
  setTimeout(() => input.focus(), 50);
}

async function openSignLink(link) {
  signing.link = link;
  if (link.key) signing.key = link.key;
  $('#empty').hidden = true;
  if (!signing.key) return askCode(link);
  banner('Opening the document… It is decrypted on this device only.');
  try {
    const identity = await signerIdentity();
    const v = await icp.requests.recordOpen(identity, link.space, link.id, link, signing.key);
    await showSignerView(v);
  } catch (err) {
    console.error(err);
    if (err.code === 'wrongSigner') {
      banner([el('b', { textContent: 'This link was already used by someone else. ' }), 'If it is yours, sign in with the same account you used first. Otherwise ask the sender for a new link.']);
    } else banner(err.message || String(err));
    $('#empty').hidden = false;
  }
}

async function showSignerView(v) {
  signing.view = v;
  const meta = v.details;
  const me = meta.signers[v.you];
  const { state } = app;
  if (!v.hasDocument) {
    banner(v.status === 'revoked' ? 'The sender stopped this request.' : 'The document is no longer available.');
    return;
  }
  const bytes = await icp.requests.download(await signerIdentity(), signing.link.space, signing.link.id, signing.link, signing.key, v.chunkCount, v.currentHash, (t) => banner(t));
  const keep = new Map(state.fields.filter((f) => f.signer === v.you).map((f) => [`${f.page}:${f.x}:${f.y}`, f.value]));
  await app.loadPdf(bytes, `${meta.title}.pdf`, { mode: 'sign' });
  state.signers = meta.signers.map((s, i) => ({ ...s, color: app.SIGNER_COLORS[i % app.SIGNER_COLORS.length] }));
  state.you = v.you;
  const mine = v.signers[v.you];
  if (mine.state === 'pending' && v.status === 'open') {
    for (const f of meta.fields.filter((x) => x.signer === v.you)) {
      const field = { ...f, id: state.nextId++, value: keep.get(`${f.page}:${f.x}:${f.y}`) || '' };
      state.fields.push(field);
      app.mountField(field);
    }
  }
  const waitingFor = v.signers.filter((s) => s.state !== 'signed' && s.order < mine.order).map((s) => meta.signers[s.slot].name);
  const head = el('b', { textContent: `${meta.from ? `${meta.from} sent you` : 'You were sent'} "${meta.title}" to sign.` });
  if (mine.state === 'signed') banner([head, ` You signed it on ${mine.at.toLocaleString()}. `, signedSummary(v)], { done: true });
  else if (v.status === 'completed') banner([head, ' Everyone has signed.'], { done: true });
  else if (v.status !== 'open') banner([head, ` This request is ${v.status}.`]);
  else if (!v.yourTurn) banner([head, ` Waiting for ${waitingFor.join(', ') || 'others'} to sign first. You can read it now; come back to this link later to sign.`]);
  else {
    const n = meta.fields.filter((f) => f.signer === v.you).length;
    banner([head, ` You are ${me.name}. Fill your ${n} highlighted field(s), then press Sign. `, el('span', { className: 'muted', textContent: icp.principal() ? '' : 'You will sign in with Google to sign.' })], { canSign: true });
  }
  if (mine.state !== 'pending' || v.status !== 'open') $('#finishBtn').disabled = false;
}

function signedSummary(v) {
  const n = v.signers.filter((s) => s.state === 'signed').length;
  return `${n} of ${v.signers.length} have signed.`;
}

async function finishSigning() {
  const v = signing.view;
  if (!v) return;
  const mine = v.signers[v.you];
  if (mine.state !== 'pending' || v.status !== 'open') {
    // Already signed, or closed: offer the current copy.
    const bytes = await icp.requests.download(await signerIdentity(), signing.link.space, signing.link.id, signing.link, signing.key, v.chunkCount, v.currentHash);
    saveFile(bytes, `${v.details.title}.pdf`);
    return;
  }
  const { state } = app;
  const mineFields = state.fields.filter((f) => f.signer === v.you);
  const empty = mineFields.filter((f) => ['signature', 'initials', 'name', 'date'].includes(f.type) && !(f.value?.dataUrl || String(f.value || '').trim()));
  if (empty.length) {
    toast(`Fill your ${empty.map((f) => f.type).join(', ')} first.`, 4000);
    empty[0].el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    return;
  }
  if (!icp.principal()) {
    // Straight from the click, so the Internet Identity window may open.
    try {
      await icp.signIn('google');
      await account.reloadSpace();
    } catch (err) {
      toast(`Sign-in did not complete: ${err.message || err}`, 5000);
      return;
    }
    if (!icp.principal()) return;
    toast('Signed in. Press Sign again to sign.');
    // Re-open with the ID so the link binds to it.
    signing.view = await icp.requests.recordOpen(await icp.identity(), signing.link.space, signing.link.id, signing.link, signing.key);
    return;
  }
  const btns = [$('#signGo'), $('#finishBtn'), $('#signDecline')];
  await busy(btns, async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        banner('Building your signed copy on this device…', { canSign: true });
        const identity = await icp.identity();
        const fresh = await icp.requests.open(identity, signing.link.space, signing.link.id, signing.link, signing.key);
        if (fresh.version !== signing.view.version) {
          await showSignerView(fresh);
          continue;
        }
        const others = fresh.signers.filter((s) => s.slot !== fresh.you);
        const last = others.every((s) => s.state === 'signed');
        const meta = fresh.details;
        let requestCertificate = null;
        if (last && meta.certificate) {
          const events = await icp.requests.audit(identity, signing.link.space, signing.link.id, signing.link);
          requestCertificate = {
            title: meta.title,
            originalHash: fresh.originalHash,
            canisterId: signing.link.space,
            verifyUrl: app.verifyUrl(),
            signers: [
              ...others.map((s) => ({ order: meta.signers[s.slot].order, name: meta.signers[s.slot].name, at: s.at, principal: s.by, hash: s.hash })),
              { order: meta.signers[fresh.you].order, name: meta.signers[fresh.you].name, at: new Date(), principal: icp.principal(), hash: null },
            ].sort((a, b) => a.at - b.at),
            events: events.map((e) => ({ at: e.at, text: eventText(e, meta) })),
          };
        }
        const res = await buildSignedPdf({
          bytes: state.bytes,
          pdfjsDoc: state.pdf,
          fields: state.fields.filter((f) => f.signer === fresh.you && (f.type !== 'check' || f.value) && (f.value?.dataUrl || String(f.value || '').trim())),
          fileName: meta.title,
          signer: { name: meta.signers[fresh.you].name },
          addCertificate: false,
          icp: { principal: icp.principal(), canisterId: signing.link.space, verifyUrl: app.verifyUrl() },
          requestCertificate,
          // The last signer seals the finished file. Earlier versions change again, so no seal.
          seal: last
            ? { reason: `Signed by all ${fresh.signers.length} signers; audit trail on the Internet Computer`, commonName: `Self e-Signature request ${signing.link.id}`, organization: signing.link.space }
            : null,
        });
        // A coded link is bound to the signer by the code, once they are signed in.
        if (signing.link.needsCode && fresh.signers.find((s) => s.slot === fresh.you)?.boundTo !== icp.principal()) {
          await icp.requests.unlock(identity, signing.link.space, signing.link.id, signing.link, signing.code);
        }
        const rec = await icp.requests.sign(identity, signing.link.space, signing.link.id, signing.link, signing.key, { baseVersion: fresh.version, bytes: res.bytes }, (t) => banner(t, { canSign: true }));
        // The sender controls their own space, audit trail included. A second record in the
        // community canister, which the sender doesn't control, keeps independent proof.
        if (icp.sharedId && signing.link.space !== icp.sharedId) {
          icp.attest(res.hash, fresh.originalHash, null).catch((err) => console.warn('Community record failed', err));
        }
        const after = await icp.requests.open(identity, signing.link.space, signing.link.id, signing.link, signing.key);
        signing.view = after;
        const dl = el('button', { type: 'button', className: 'btn small', textContent: 'Download my copy' });
        dl.onclick = () => saveFile(res.bytes, `${meta.title}-signed.pdf`);
        banner([el('b', { textContent: '✔ Signed. ' }), `Recorded on the Internet Computer at ${rec.time.toLocaleString()} as record #${rec.id}. ${signedSummary(after)} `, dl], { done: true });
        $('#signAudit').hidden = false;
        await app.loadPdf(res.bytes, `${meta.title}.pdf`, { mode: 'sign' });
        $('#finishBtn').disabled = false;
        toast('Signed.');
        return;
      } catch (err) {
        if (err.code === 'staleVersion') {
          toast(err.message, 3000);
          continue;
        }
        console.error(err);
        banner(`Could not sign: ${err.message || err}`, { canSign: true });
        return;
      }
    }
    banner('Others kept signing at the same moment. Press Sign again.', { canSign: true });
  });
}

// ====================================================================== setup
export function setupRequests(icpApi, accountApi, appApi) {
  icp = icpApi;
  account = accountApi;
  app = appApi;
  $('#sendBtn').hidden = false;
  new MutationObserver(() => {
    $('#sendBtn').disabled = $('#finishBtn').disabled || app.state.mode !== 'self';
    $('#sendBtn').hidden = app.state.mode !== 'self';
  }).observe($('#finishBtn'), { attributes: true, childList: true });
  $('#sendBtn').addEventListener('click', startPrepare);
  $('#addSigner').addEventListener('click', () => addSigner());
  $('#prepCancel').addEventListener('click', leavePrepare);
  $('#prepSend').addEventListener('click', openSend);
  $('#sendGo').addEventListener('click', send);
  $('#sendClose').addEventListener('click', () => $('#sendDialog').close());
  for (const id of ['#spaceRequests', '#acctRequests']) $(id).addEventListener('click', () => { $('#accountDialog').close(); openRequests(); });
  $('#reqBack').addEventListener('click', () => openRequests());
  $('#reqClose').addEventListener('click', () => $('#requestsDialog').close());
  $('#auditClose').addEventListener('click', () => $('#auditDialog').close());
  $('#signGo').addEventListener('click', finishSigning);
  $('#signAudit').addEventListener('click', async () => {
    if (signing.view) showAudit(signing.link.space, signing.link.id, signing.link, signing.view.details, await signerIdentity());
  });
  $('#signDecline').addEventListener('click', async () => {
    if (!icp.principal()) {
      toast('Sign in first, so the sender knows it was you.');
      return icp.signIn('google').catch(() => {});
    }
    if (!confirm('Decline to sign? The sender is told, and the request stops.')) return;
    try {
      await icp.requests.decline(await icp.identity(), signing.link.space, signing.link.id, signing.link);
      banner('You declined to sign. The sender can see this in the audit trail.');
    } catch (err) {
      toast(err.message, 5000);
    }
  });
  app.hooks.finish = () => (app.state.mode === 'prepare' ? openSend() : finishSigning());
  app.hooks.leave = () => {
    if (app.state.mode === 'prepare') leavePrepare();
    $('#signBanner').hidden = true;
    $('#tools').hidden = false;
    $('#finishBtn').textContent = 'Finish';
  };

  const route = () => {
    const link = parseLink(location.hash);
    if (!link) return;
    if (link.role === 'signer') openSignLink(link);
    else {
      remember(link.space, link.id, { key: b64url(link.key) });
      const go = () => openRequests({ space: link.space, id: link.id, key: link.key });
      if (icp.principal()) go();
      else {
        toast('Sign in with the account you sent it from.');
        account.openAccount();
        const off = icp.subscribe(() => {
          if (icp.principal()) { off(); go(); }
        });
      }
    }
    // Keep the key out of the address bar (and so out of screenshots and history sync).
    history.replaceState(null, '', location.pathname + location.search);
  };
  route();
  window.addEventListener('hashchange', route);
}
