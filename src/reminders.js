// Reminders for signers. The Internet Computer can't send email by itself, so
// this is pluggable:
// - default: open the sender's own mail app (mailto:) or the share sheet, so no
//   third party sees the link;
// - optional: set VITE_REMINDER_WEBHOOK at build time to a service you run
//   (for example a small function that calls your email provider). It receives
//   POST { to, subject, text }. The link it carries opens the document, so only
//   use a service you trust with that.
const WEBHOOK = import.meta.env.VITE_REMINDER_WEBHOOK || '';

export const canWebhook = !!WEBHOOK;

export function message({ title, name, link, from, reminder = false }) {
  const subject = reminder ? `Reminder: please sign "${title}"` : `Please sign "${title}"`;
  const text =
    `Hi ${name || 'there'},\n\n` +
    `${from || 'I'} sent you "${title}" to sign. Open this link, check the document and sign it in your browser:\n\n${link}\n\n` +
    'The document is end-to-end encrypted, and this link is the only way to open it. Please do not forward it.\n';
  return { subject, text };
}

/** Sends one signer their link. Returns how it was sent. */
export async function remind({ email, ...rest }) {
  const { subject, text } = message(rest);
  if (WEBHOOK && email) {
    const res = await fetch(WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: email, subject, text }) });
    if (!res.ok) throw new Error(`The reminder service answered ${res.status}.`);
    return 'sent';
  }
  if (!email && navigator.share) {
    try {
      await navigator.share({ title: subject, text });
      return 'shared';
    } catch (err) {
      if (err?.name === 'AbortError') return 'cancelled';
    }
  }
  location.href = `mailto:${encodeURIComponent(email || '')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`;
  return 'mail app';
}
