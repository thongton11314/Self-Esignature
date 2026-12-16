// Account dialog: sign in (Google first), set up and fund your own space,
// see its balance, top it up, and keep your signature in it.
import { $, $$, toast, store, loadImage } from './util.js';
import { openSignatureDialog } from './signatureDialog.js';

const dlg = $('#accountDialog');
let icp = null;
let spaceId = null;
let usdPerT = 1.36;
let fundUsd = 10;
let onChange = () => {};

const fmtUsd = (cycles) => `USD ${((Number(cycles) / 1e12) * usdPerT).toFixed(2)}`;
const shortId = (p) => (p ? `${p.slice(0, 5)}…${p.slice(-3)}` : '');

export function currentSpace() {
  return spaceId;
}

function show(view) {
  $$('#accountDialog section[data-acct]').forEach((s) => (s.hidden = s.dataset.acct !== view));
  const step = { welcome: 1, nospace: 2, fund: 3, space: 3 }[view];
  $$('#acctSteps span').forEach((s, i) => s.classList.toggle('on', i < step));
  $('#acctSteps').hidden = view === 'space';
  $('#acctSignOut').hidden = view === 'welcome';
  $$('.acct-principal').forEach((c) => (c.textContent = icp.principal() || ''));
}

function message(el, text) {
  el.textContent = text;
  el.hidden = !text;
}

/** Header button and the rest of the app follow the sign-in state. */
async function refreshState() {
  const me = icp.principal();
  $('#accountAvatar').textContent = me ? me[0].toUpperCase() : '?';
  $('#accountLabel').textContent = me ? (spaceId ? 'My space' : shortId(me)) : 'Sign in';
  onChange();
}

/** Called after sign-in or on load: find the person's space and pull their signature from it. */
export async function loadSpace() {
  spaceId = icp.principal() ? await icp.findSpace() : null;
  await refreshState();
  if (spaceId) syncSignaturesDown().catch((err) => console.warn('Signature sync failed', err));
  return spaceId;
}

async function syncSignaturesDown() {
  for (const kind of ['signature', 'initials']) {
    const img = await icp.getImage(spaceId, kind);
    if (!img) continue;
    const local = store.get(kind);
    if (local?.dataUrl === img.dataUrl) continue;
    const el = await loadImage(img.dataUrl);
    store.set(kind, { dataUrl: img.dataUrl, w: el.naturalWidth, h: el.naturalHeight });
  }
}

// Every signature saved on this device also goes to the person's space.
window.addEventListener('esign:signature-saved', async (e) => {
  if (!spaceId) return;
  try {
    await icp.setImage(spaceId, e.detail.kind, e.detail.sig?.dataUrl ?? null);
    toast(`Your ${e.detail.kind} is saved in your space.`);
    if (dlg.open) renderSpace();
  } catch (err) {
    console.error(err);
    toast(`Saved on this device, but not in your space: ${err.message}`, 6000);
  }
});

async function render() {
  if (!icp.principal()) return show('welcome');
  if (!spaceId) return show('nospace');
  show('space');
  renderSpace();
}

async function renderSpace() {
  $('#spaceId').textContent = spaceId;
  try {
    usdPerT = (await icp.rates()).usdPerT;
    const st = await icp.spaceStatus(spaceId);
    $('#spaceState').textContent = st.running ? '✔ Running' : '⏸ Stopped';
    $('#spaceCount').textContent = `${st.total} recorded`;
    $('#spaceSig').textContent = st.hasSignature ? 'Yes, kept in your space' : 'Not yet (saved when you make one)';
    const perDay = Number(st.burnPerDay) || 1;
    const years = Number(st.cycles) / perDay / 365;
    const lasts = years > 50 ? 'decades' : years >= 1 ? `about ${Math.round(years)} years` : `about ${Math.max(1, Math.round(years * 12))} months`;
    $('#spaceBal').textContent = `${fmtUsd(st.cycles)} left (${(Number(st.cycles) / 1e12).toFixed(2)}T cycles) · uses ${fmtUsd(st.burnPerDay * 365n)} a year while idle, so it lasts ${lasts}`;
    $('#spaceMeter').style.width = `${Math.min(100, (Number(st.cycles) / 7e12) * 100)}%`;
    $('#spaceDelSig').disabled = !st.hasSignature;
    // A space that runs out of cycles is frozen, and later deleted with everything in it.
    const warn = years < 1 ? `Your space has less than a year of cycles left. If it runs out it stops, and after a while the Internet Computer deletes it with everything in it. Add funds to keep it.` : '';
    $('#spaceWarn').hidden = !warn;
    $('#spaceWarn').textContent = warn;
    const current = await icp.spaceCodeHashes().catch(() => []);
    $('#spaceUpgrade').hidden = !st.moduleHash || !current.length || current.includes(st.moduleHash);
  } catch (err) {
    console.error(err);
    message($('#spaceMsg'), `Could not read your space: ${err.message}`);
  }
}

async function renderFund() {
  show('fund');
  message($('#fundStatus'), '');
  const rates = await icp.rates();
  usdPerT = rates.usdPerT;
  const fee = (Number(icp.CREATION_FEE) / 1e12) * usdPerT;
  $('#liveRates').textContent =
    `${rates.live ? 'Live prices from the Internet Computer' : 'Local test network: example prices'}: ` +
    `1T cycles = USD ${usdPerT.toFixed(2)}` +
    (rates.tPerIcp ? ` · 1 ICP = ${rates.tPerIcp.toFixed(2)}T cycles (USD ${(rates.tPerIcp * usdPerT).toFixed(2)})` : '') +
    ` · creating your space: USD ${fee.toFixed(2)} network fee.`;
  $$('#fundOpts .opt').forEach((o) => {
    // CyclePay takes a card fee of about 2.9% + USD 0.30.
    const net = Number(o.dataset.usd) * 0.971 - 0.3;
    o.querySelector('.opt-c').textContent = `≈ ${(net / usdPerT).toFixed(1)}T cycles`;
  });
  updateWallet();
}

async function updateWallet() {
  try {
    const bal = await icp.walletBalance();
    $('#walletBal').textContent = `${(Number(bal) / 1e12).toFixed(3)}T cycles (${fmtUsd(bal)})`;
    return bal;
  } catch (err) {
    $('#walletBal').textContent = 'unavailable';
    return 0n;
  }
}

/** Create the space from whatever is in the person's cycles account. */
async function createFromBalance() {
  const status = $('#fundStatus');
  const bal = await updateWallet();
  if (bal < icp.MIN_CREATE + icp.LEDGER_FEE) {
    message(status, `You need at least ${(Number(icp.MIN_CREATE) / 1e12).toFixed(1)}T cycles (about ${fmtUsd(icp.MIN_CREATE)}). Your ID has ${(Number(bal) / 1e12).toFixed(3)}T.`);
    return;
  }
  $$('#accountDialog button').forEach((b) => (b.disabled = true));
  try {
    spaceId = await icp.createSpace(bal - icp.LEDGER_FEE, (step) => message(status, step));
    // Keep a signature made before the space existed.
    for (const kind of ['signature', 'initials']) {
      const sig = store.get(kind);
      if (sig?.dataUrl) await icp.setImage(spaceId, kind, sig.dataUrl).catch(() => {});
    }
    toast('Your space is ready.');
    await refreshState();
    render();
  } catch (err) {
    console.error(err);
    message(status, `Could not set up your space: ${err.message}`);
  } finally {
    $$('#accountDialog button').forEach((b) => (b.disabled = false));
  }
}

/** Card payment through CyclePay; resolves once the cycles have arrived. */
async function payByCard(usd, canisterId, statusEl) {
  // Open the window inside the click so the browser allows it.
  const win = window.open('', '_blank');
  try {
    const order = await icp.buyCycles(Math.round(usd * 100), canisterId);
    if (win) win.location.href = order.paymentUrl;
    else message(statusEl, `Open this page to pay: ${order.paymentUrl}`);
    message(statusEl, 'Waiting for your payment in the other tab…');
    for (let i = 0; i < 720; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      const s = await icp.orderStatus(order.orderId);
      if (!s) continue;
      if (s.status === 'Delivered') return true;
      if (['Refunded', 'Refunding', 'RefundOwed', 'NeedsReview'].includes(s.status)) {
        message(statusEl, `The payment did not go through (${s.status}${s.detail ? `: ${s.detail}` : ''}). Order ${order.orderId}.`);
        return false;
      }
      if (s.status === 'Processing' || s.status === 'PaymentPending') message(statusEl, 'Payment received. Delivering your cycles…');
    }
    message(statusEl, `Still waiting. Your order is ${order.orderId}; the cycles arrive even if you close this.`);
    return false;
  } catch (err) {
    win?.close();
    const hint = icp.local ? ' On a local network, send test cycles with: icp cycles transfer 3t <your ID>' : '';
    message(statusEl, `${err.message}${hint}`);
    return false;
  }
}

// ------------------------------------------- the free community canister
/** Rough cycles per free signature, storage for years included (about USD 0.0001). */
const CYCLES_PER_SIGNATURE = 70_000_000;

/** Email invite settings for the signed-in owner's space. */
export async function openMail() {
  const space = currentSpace();
  if (!space) return;
  const dlg = $('#mailDialog');
  const msg = (text, ok = true) => {
    $('#mailMsg').hidden = !text;
    $('#mailMsg').className = `result ${ok ? 'ok' : 'error'}`;
    $('#mailMsg').textContent = text || '';
  };
  msg('');
  $('#mailKey').value = '';
  const m = await icp.requests.mailer(space).catch(() => null);
  $('#mailKind').value = m?.kind || 'resend';
  $('#mailUrl').value = m?.url || 'https://api.resend.com/emails';
  $('#mailFrom').value = m?.from || '';
  $('#mailKey').placeholder = m ? 'Saved. Enter it again to change settings' : 'Use a send-only key';
  $('#mailKey').required = !m;
  msg(m ? `On: invites go out through ${new URL(m.url).host}.` : '');
  dlg.showModal();
}

async function saveMail(off) {
  const space = currentSpace();
  try {
    const key = $('#mailKey').value.trim();
    if (!off && !key) throw new Error('Enter the API key again to save changes.');
    // Emailed links must start with this app's address (checked by the canister).
    const appUrl = `${location.origin}${location.pathname}`;
    await icp.requests.setMailer(await icp.identity(), space, off ? null : { kind: $('#mailKind').value, url: $('#mailUrl').value.trim(), apiKey: key, from: $('#mailFrom').value.trim(), appUrl });
    (await import('./requests.js')).forgetMailer(space);
    $('#mailDialog').close();
    toast(off ? 'Email invites are off.' : 'Email invites are on.');
  } catch (err) {
    $('#mailMsg').hidden = false;
    $('#mailMsg').className = 'result error';
    $('#mailMsg').textContent = err.message || String(err);
  }
}

export async function openSupport() {
  const d = $('#supportDialog');
  message($('#supMsg'), '');
  $('#supId').textContent = icp.sharedId || 'not configured';
  if (!d.open) d.showModal();
  try {
    const rate = await icp.usdPerT().catch(() => null);
    if (rate) usdPerT = rate;
    const c = await icp.community();
    $('#supBal').textContent = `${fmtUsd(c.balance)} (${(Number(c.balance) / 1e12).toFixed(2)}T cycles)`;
    $('#supCovers').textContent = `${Math.floor(Number(c.balance) / CYCLES_PER_SIGNATURE).toLocaleString()} more free signatures`;
    $('#supQuota').textContent = icp.principal()
      ? `${c.signaturesLeft} free signatures and ${c.requestsLeft} documents to send left (resets in ${Math.ceil(c.resetsInSeconds / 3600)} h)`
      : 'Sign in to see your free uses';
  } catch (err) {
    $('#supBal').textContent = `unavailable: ${err.message}`;
  }
}

export function setupAccount(icpApi, { onStateChange }) {
  icp = icpApi;
  onChange = onStateChange;
  $('#accountBtn').hidden = false;
  $('#accountBtn').addEventListener('click', openAccount);
  $('#acctClose').addEventListener('click', () => dlg.close());

  const signIn = (provider) => {
    // Straight from the click, so the browser lets Internet Identity open.
    icp.signIn(provider).then(
      async () => {
        await loadSpace();
        render();
      },
      (err) => toast(`Sign-in did not complete: ${err.message || err}`, 5000),
    );
  };
  $('#acctGoogle').addEventListener('click', () => signIn('google'));
  $$('#accountDialog [data-provider]').forEach((b) => b.addEventListener('click', () => signIn(b.dataset.provider || null)));
  $('#acctSignOut').addEventListener('click', async () => {
    await icp.signOut();
    spaceId = null;
    await refreshState();
    render();
  });

  $('#acctSetup').addEventListener('click', () => {
    // Control of a space follows the sign-in ID, which depends on the app's address unless
    // a fixed derivation origin is set. Without one, moving the app would lock people out.
    if (!icp.stableOrigin) {
      toast('Own spaces are off on this copy of the app: it has no fixed sign-in origin, so you could lose control of your space if the app moves. See docs/icp.md.', 8000);
      return;
    }
    renderFund();
  });
  for (const id of ['#acctSupport', '#spaceSupport']) $(id).addEventListener('click', () => { dlg.close(); openSupport(); });
  $('#spaceMail').addEventListener('click', () => { dlg.close(); openMail(); });
  $('#mailForm').addEventListener('submit', (e) => { e.preventDefault(); saveMail(false); });
  $('#mailOff').addEventListener('click', () => saveMail(true));
  $('#mailClose').addEventListener('click', () => $('#mailDialog').close());
  $('#mailKind').addEventListener('change', () => {
    if ($('#mailKind').value === 'resend') $('#mailUrl').value = 'https://api.resend.com/emails';
    else if ($('#mailUrl').value.includes('resend.com')) $('#mailUrl').value = '';
  });
  $('#supClose').addEventListener('click', () => $('#supportDialog').close());
  $$('#supportDialog [data-donate]').forEach((b) =>
    b.addEventListener('click', async () => {
      if (!icp.principal()) return message($('#supMsg'), 'Sign in first, so the payment can be confirmed.');
      if (await payByCard(Number(b.dataset.donate), icp.sharedId, $('#supMsg'))) {
        message($('#supMsg'), 'Thank you! Your donation is now cycles in the community canister.');
        openSupport();
      }
    }),
  );
  $('#supCycles').addEventListener('click', async () => {
    try {
      await icp.addFunds(icp.sharedId, icp.T);
      message($('#supMsg'), 'Thank you! 1T cycles moved into the community canister.');
      openSupport();
    } catch (err) {
      message($('#supMsg'), `Could not move cycles: ${err.message}`);
    }
  });
  $$('#fundOpts .opt').forEach((o) =>
    o.addEventListener('click', () => {
      fundUsd = Number(o.dataset.usd);
      $$('#fundOpts .opt').forEach((x) => x.classList.toggle('sel', x === o));
      $('#fundCard').textContent = `Pay USD ${fundUsd} by card`;
    }),
  );
  $('#fundCard').addEventListener('click', async () => {
    if (await payByCard(fundUsd, null, $('#fundStatus'))) await createFromBalance();
  });
  $('#fundUseBalance').addEventListener('click', createFromBalance);

  $('#spaceUpgrade').addEventListener('click', async () => {
    const msg = $('#spaceMsg');
    if (!confirm('Update your space to the latest code from this app? Your records, signature and requests stay.')) return;
    $('#spaceUpgrade').disabled = true;
    try {
      await icp.upgradeSpace(spaceId, (step) => message(msg, step));
      renderSpace();
    } catch (err) {
      message(msg, `Could not update your space: ${err.message}`);
    } finally {
      $('#spaceUpgrade').disabled = false;
    }
  });

  $('#spaceTopUp').addEventListener('click', async () => {
    const msg = $('#spaceMsg');
    // Cycles already on the person's ID go in first; otherwise pay by card straight into the space.
    const bal = await icp.walletBalance().catch(() => 0n);
    if (bal > icp.LEDGER_FEE * 10n) {
      message(msg, 'Moving the cycles on your ID into your space…');
      try {
        await icp.addFunds(spaceId, bal - icp.LEDGER_FEE);
        message(msg, 'Added.');
      } catch (err) {
        message(msg, err.message);
      }
    } else if (await payByCard(5, spaceId, msg)) {
      message(msg, 'Added USD 5 to your space.');
    }
    renderSpace();
  });
  $('#spaceEditSig').addEventListener('click', () => {
    dlg.close();
    openSignatureDialog('signature');
  });
  $('#spaceDelSig').addEventListener('click', async () => {
    try {
      await icp.setImage(spaceId, 'signature', null);
      await icp.setImage(spaceId, 'initials', null);
      store.set('signature', null);
      store.set('initials', null);
      toast('Your signature was deleted from your space and this device.');
      renderSpace();
    } catch (err) {
      message($('#spaceMsg'), err.message);
    }
  });

  icp.subscribe(() => refreshState());
  loadSpace();
}

export function openAccount() {
  message($('#spaceMsg'), '');
  render();
  if (!dlg.open) dlg.showModal();
}

/** For tests and the finish dialog. */
export async function reloadSpace() {
  return loadSpace();
}
