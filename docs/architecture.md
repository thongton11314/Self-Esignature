# Architecture

Self e-Signature lets anyone sign a PDF or image on any device, and send a
document for others to sign, without a company in the middle holding their
documents. Documents are only ever readable in a signer's own browser. The
Internet Computer (ICP) keeps fingerprints, encrypted copies and an audit
trail, in a canister the person owns or in a free community canister.

![Architecture](architecture.png)

## Three levels of privacy and cost

| Level | Who it's for | Cost | What goes on-chain |
| --- | --- | --- | --- |
| **1. On this device only** | Anyone, no account | Free | Nothing. The file never leaves the device. |
| **2. Free community records** | Anyone signed in with Internet Identity | Free, within fair use | Signature records (who, which file fingerprint, when) and, for documents sent for signature, an encrypted copy and the audit trail, in the shared community canister |
| **3. Own space** | People and businesses who want full ownership or no limits | About USD 1 to set up, then cents a year; never a subscription | The same, in a canister only they control, plus their saved signature |

People can move up a level at any time, delete their space, or run their own
copy of the open-source app.

## Components

### Browser app

A static web app (Vite). It runs from GitHub Pages, any static host, a USB
stick, or an ICP asset canister, and works offline once loaded.

- **Sign it yourself**: open a PDF or a photo, place signature, initials,
  name, date, text and check fields, and download a flattened PDF with an
  optional certificate page. pdf.js renders, pdf-lib writes.
- **Sign without a file**: typed or pasted text becomes a PDF; screen capture
  and camera photos work too; or download just the signature as a PNG.
- **Send for signature**: see below.
- **Verify**: the browser fingerprints a PDF (SHA-256) and looks it up in the
  canister named inside the PDF and in the community canister.
- **Account**: Internet Identity sign-in (Google first, also Apple, Microsoft
  or a passkey), the three levels, setting up and funding an own space, and
  supporting the community canister.

### Canister (Rust)

One Rust canister (`backend/`, ic-cdk 0.20 and ic-stable-structures 0.7) plays
two roles:

- **Community canister**: deployed once by the app, with no owner. Anyone
  signed in may use it within daily limits. It also keeps a directory so a
  person finds their own space on any device.
- **Own space**: the same code, which the app installs into a canister the
  person creates from their own cycles. `claim()` makes them its owner, and
  they are its only controller. "Update my space" moves it to the code the app
  ships (an upgrade that keeps all records) and checks the module hash. The app
  warns when a space has less than a year of cycles left: one that runs out is
  frozen, and later deleted with everything in it.
- **Sign-in origin.** Internet Identity gives a person a different ID for each
  origin, and an own space is controlled by that ID. Own spaces are therefore
  only offered when the ID can't change under people: with a fixed
  `VITE_II_DERIVATION_ORIGIN`, or when the app runs from its own canister. Pick
  the derivation origin once, on a domain kept for good, and list the other
  addresses there with `II_ALTERNATIVE_ORIGINS`.

All state lives in stable structures (records and their indexes, the
directory, saved images, requests, encrypted chunks and audit events). An
upgrade never serializes the whole state, so there is no size limit on
upgrades and each call only touches the entries it needs. The Candid
interface is `backend/signatures.did`; `cargo test` fails if the code and the
file disagree.

| Limit | Community canister | Own space |
| --- | --- | --- |
| Signature records | 30 a day per ID | No limit |
| Documents sent for signature | 5 a day per ID | No limit |
| Document size | 5 MB | 32 MB |
| How long links work | Up to 31 days | Up to a year |
| Writes per signing link | 120 an hour | 120 an hour |
| Everyone together, per day | 20,000 records, 1,000 documents, 1 GB uploaded, 500 emails | No limit |
| Encrypted documents kept | 10 GB in all; each copy until 30 days after its links expire (unsent drafts: 1 day) | Until the sender deletes them |

Per-ID limits alone can't protect the community canister, because anyone can
make new IDs for free. The community-wide caps and the storage budget bound
what it can be made to pay for.

### Other ICP services

| Service | Used for |
| --- | --- |
| Internet Identity | Sign-in; a private ID per app |
| Cycles ledger | Creating a space, topping it up, donating cycles |
| CyclePay | Paying by card (Stripe checkout), USD per XDR |
| Cycles Minting Canister | ICP per XDR |

## Send for signature

1. **Prepare.** The sender opens a document, adds signers, and places each
   signer's fields (colour-coded). Signers sign in order, or in any order.
2. **Encrypt.** The browser makes a fresh AES-256-GCM key and encrypts the PDF
   and the request details (title, signer names and emails, field layout).
   It makes a random secret per signer.
3. **Send.** `createRequest` stores the SHA-256 of each secret, never the
   secret. `putChunk` uploads the ciphertext in 1 MiB pieces, and
   `sendRequest` opens the request.
4. **Share.** Each signer gets one link:
   `https://app/#sign/<canister>/<request>/<slot>/<secret>/<key>`. Everything
   after `#` stays in the browser; it is never sent to a server. The sender
   copies the link, emails it from their own mail app, uses the share sheet,
   or has the canister email it (see "Email invites").
   With an **access code** (on by default), the link ends in `~` instead of the
   key, and the signer also needs a 6-digit code the sender gives them another
   way, such as by phone or text (see "Access codes").
5. **Open.** `recordOpen` logs "opened" (or "viewed" again, at most every 10
   minutes). The signer downloads the chunks with free queries and decrypts
   them on their device. They only see their own fields.
6. **Sign.** When it is their turn, they sign in with Internet Identity, fill
   their fields, and the browser stamps the PDF, encrypts it and uploads it as
   a new version. `signRequest` makes it the current version, logs "signed"
   with the fingerprint, and adds an ordinary signature record, so Verify
   finds it. If two signers in the same step sign at once, the slower one
   gets `staleVersion` and the app redoes it on the new version.
7. **Finish.** The last signer adds a certificate page with every signer and
   the whole audit trail, and seals the file with a certificate signature
   (see "Certificate seal"). The request becomes "completed". The sender
   downloads the signed PDF and can delete the encrypted copy.

The sender can also remind, replace a link, extend the deadline, stop the
request, and read the audit trail. Signers can decline.

### Access codes

A leaked link alone can't open a coded document.

- The browser derives a key-encryption key from the link secret and the
  code: `SHA-256("self-esign/code-kek/v1:" || secret || code)`, and stores
  only the document key wrapped with it (AES-GCM), plus a verifier
  `SHA-256("self-esign/code-verifier/v1:" || secret || code)`.
- `unlockKey` hands back the wrapped key only for the right verifier. Five
  wrong codes lock the link; the sender makes a new link with a new code.
  Both wrong and right codes go into the audit trail.
- A coded link binds to a signer only after a correct code, so someone who
  guesses wrong can't take the link over. They can still use up its 5 tries,
  which locks the link for everyone; the sender then makes a new link with a
  new code.
- The canister never sees the code or the document key: it holds a hash and
  a wrapped key it can't unwrap.

### Certificate seal

The finished PDF carries a standard PDF signature (`adbe.pkcs7.detached`),
so Adobe Acrobat Reader and other readers can spot a file that was changed
by accident after it was finished. pdf-lib adds an empty signature field; a Rust module
(`seal/`, compiled to plain WebAssembly with no JavaScript glue) fills in
the byte range, hashes the file, makes a one-time P-256 key and a
self-issued certificate naming the request and the canister, and writes the
CMS signature. The key is thrown away.

What Reader shows: "the document has not been modified since this signature
was applied", and the signer's identity as **unknown**, because the
certificate isn't from a certificate authority on Adobe's trust list. A
trusted name would need a paid certificate (AATL) held on a server, which
this design avoids. Who signed, and when, is proven by the audit trail and
the fingerprints on the Internet Computer. The seal doesn't stop deliberate
changes: the key is made fresh each time and isn't trusted by anyone, so
whoever changes the file can seal it again and Reader shows the same result.
The proof that a file is the one that was signed is its fingerprint: open it
in **Verify**, which looks it up on the Internet Computer.

### Email invites

The Internet Computer can't send email, so a space owner can set an outside
email service (Resend's API, or their own webhook that takes
`{to, subject, text, idempotencyKey}`) in "Email invites". `sendInvite`
then makes one HTTPS outcall from a single node (non-replicated, with an
idempotency key), so each person gets one email.

- Only access-code links can be emailed. The text must hold this signer's own
  link, which the canister checks: it starts with the app address set with
  the email service, names this canister, request and slot, carries the
  slot's secret (its SHA-256 must match) and ends in `~` (no key). Any other
  signing link is refused.
- On the community canister the sender's subject and text are not used. The
  canister sends its own fixed text around the checked link, so nobody can
  use it to send their own messages. The email holds neither key nor code,
  so the email service can't open the document.
- The address isn't stored; the audit trail records "invite emailed".
- Limits: 3 emails per link, and 20 a day per ID and 500 a day in all on the
  community canister.
- The API key stays in the canister and no method returns it. Controllers
  can still read canister memory, so use a send-only key.
- Without an email service, the app opens the sender's own mail app.
- On mainnet the service must be reachable over HTTPS; the local tests use
  a stand-in service on the same machine.

### Audit trail

Each request keeps its events in order: created, sent, opened, viewed,
signed, declined, completed, revoked, link replaced, extended, document
deleted, wrong access code, right access code, invite emailed. Each event has the Internet Computer's own time, the slot, the
Internet Identity that acted, and the document fingerprint at that moment.
The canister has no method that edits or deletes events. Whoever controls
the canister can still replace its code, or delete it: the sender, for a
request sent from their own space, and the operator, for the community
canister. So when a request is sent from an own space, each signer's app also
writes the signature record to the community canister, which the sender
doesn't control. The sender and the signers can read it.

## Security model

- **Confidentiality.** The canister and ICP nodes only see ciphertext, SHA-256
  fingerprints and principals. Keys and link secrets never reach a server.
- **Which document.** Every signer holds the same document key, so the canister
  can't tell what a signer uploaded. Each app checks that a downloaded copy
  matches the fingerprint on record before showing it, so a signer who swaps
  the file in is caught by the next signer and by the sender. (Planned: signers
  upload only their own fields, so the original pages can't change at all.)
- **Who signs.** The first signed-in ID to use a link is bound to it. After
  that, a forwarded link can neither read nor sign. A sender can also lock a
  link to a known ID.
- **Tampering.** Every signed version's fingerprint is recorded with IC time.
  Any change to the file, even re-saving it, changes its fingerprint, and
  Verify shows that no record matches.
- **Abuse.** Links expire, can be replaced or revoked, and have a write budget.
  The community canister has daily limits per ID. `inspect_message` turns away
  malformed or unauthorized calls before they cost cycles.
- **Leaked links.** With an access code, a leaked link alone opens nothing.
  Without one, a link that leaks before its signer opens it exposes the
  document to whoever has it; it can be replaced at once.
- **After download.** The certificate seal lets any PDF reader show whether
  the finished file was changed.

## Cost

- **Reads are free.** Opening a request, downloading chunks, the audit trail,
  Verify, the balance and the quota are query calls.
- **Updates are lean.** Measured on a local replica (`callCosts()` reports the
  instructions per method):

  | Call | Instructions |
  | --- | --- |
  | createRequest, recordOpen, sendRequest, replaceLink, revoke, decline | 3 to 5 million |
  | putChunk (1 MiB) | about 28 million |
  | signRequest (swaps the document version) | about 45 million |
  | unlockKey (access code) | about 3 million |
  | sendInvite (plus one HTTPS outcall from a single node) | about 4 million |

- **No timers.** Expiry is checked when a link is used. On the community
  canister, each new request also clears the encrypted copies of a few old
  ones (see the limits above).
- **Storage.** About USD 5 per GB a year. Senders delete finished documents.
- **Testing and deploys.** Every change is tested on a free local replica
  (`npm run icp:test`, `icp:space-test`, `icp:requests-test`, and the browser
  walk-through `scripts/e2e-requests.mjs`; `npm run test:seal` checks the seal with pyHanko and OpenSSL). Mainnet deploys happen rarely.

## Keeping the free service running

The community canister pays for free users. At about USD 0.0001 per signature,
10,000 free signatures a month cost about USD 1.

- **Donations.** "Support the free service" shows the canister's public
  balance and how many free signatures it covers, and takes card payments
  (CyclePay) or cycles straight into the canister. Anyone can also send cycles
  to its ID from a wallet.
- **Grants.** DFINITY developer grants for open-source ICP apps can cover years
  of cycles at this cost.
- **Fair use.** Daily limits per ID keep spam from draining it.
- **Later.** Control of the community canister can move to an SNS DAO so the
  service keeps running without any one person.

## Rust

The canister is Rust, and so is the PDF seal (`seal/`, WebAssembly in the
browser). The rest of the browser app moves to Rust next, compiled to
WebAssembly: crypto, link handling, the request client and PDF stamping. A few
parts stay JavaScript because they are browser APIs or have no Rust
equivalent that runs in a browser:

- PDF rendering (pdf.js);
- Internet Identity sign-in (its window and delegation flow);
- small glue for file pickers, camera, screen capture, the share sheet and
  the clipboard.

## Files

| Path | What |
| --- | --- |
| `backend/src/lib.rs` | Signature records, space, directory, community limits, `inspect_message` |
| `backend/src/requests.rs` | Send for signature and the audit trail |
| `backend/src/store.rs` | Stable-memory layout |
| `backend/src/types.rs` | Candid types |
| `src/icp/requests.js` | Encryption, links and the request client |
| `src/requests.js` | Prepare, send, sign and audit screens |
| `src/account.js` | Levels, own space, funding, community support |
| `backend/src/mail.rs` | Email invites through an outside email service |
| `seal/src/lib.rs` | Certificate seal (CMS signature) for finished PDFs, built to WebAssembly |
| `src/seal.js` | Adds the seal's placeholder with pdf-lib and runs the WebAssembly |
| `src/reminders.js` | Invite and reminder text; mail app fallback |
| `docs/icp.md`, `docs/spaces.md` | Internet Identity and own spaces in detail |
