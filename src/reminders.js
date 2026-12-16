// Invites and reminders for signers. The Internet Computer can't send email by itself, so:
// - when the space (or the community canister) has an email service set up, the canister
//   emails the invite through it. Only links protected with an access code can go this way:
//   the email carries no document key and no code, so the email service can't open the file;
// - otherwise the sender's own mail app (mailto:) or the share sheet is used, so no third
//   party sees the link.

export function message({ title, name, link, from, reminder = false, coded = false }) {
  const subject = reminder ? `Reminder: please sign "${title}"` : `Please sign "${title}"`;
  const text =
    `Hi ${name || 'there'},\n\n` +
    `${from || 'I'} sent you "${title}" to sign. Open this link, check the document and sign it in your browser:\n\n${link}\n\n` +
    (coded
      ? 'You also need an access code to open it. You will get it separately, for example by phone or text.\n'
      : 'The document is end-to-end encrypted, and this link is the only way to open it. Please do not forward it.\n');
  return { subject, text };
}

/**
 * Sends one signer their link. `viaService(to, subject, text)` is given when the canister can
 * email this link (access-code link, email service set up, address known). Returns how it went.
 */
export async function remind({ email, viaService = null, ...rest }) {
  const { subject, text } = message(rest);
  if (viaService && email) {
    await viaService(email, subject, text);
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
