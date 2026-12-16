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
  they are its only controller.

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
   copies the link, emails it from their own mail app, or uses the share sheet.
   A reminder webhook can be plugged in (`VITE_REMINDER_WEBHOOK`) for real
   email, because ICP can't send email by itself.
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
   the whole audit trail. The request becomes "completed". The sender
   downloads the signed PDF and can delete the encrypted copy.

The sender can also remind, replace a link, extend the deadline, stop the
request, and read the audit trail. Signers can decline.

### Audit trail

Each request keeps its events in order: created, sent, opened, viewed,
signed, declined, completed, revoked, link replaced, extended, document
deleted. Each event has the Internet Computer's own time, the slot, the
Internet Identity that acted, and the document fingerprint at that moment.
Events can't be edited or deleted, not even by the owner of the canister
through the app's interface. The sender and the signers can read it.

## Security model

- **Confidentiality.** The canister and ICP nodes only see ciphertext, SHA-256
  fingerprints and principals. Keys and link secrets never reach a server.
- **Who signs.** The first signed-in ID to use a link is bound to it. After
  that, a forwarded link can neither read nor sign. A sender can also lock a
  link to a known ID.
- **Tampering.** Every signed version's fingerprint is recorded with IC time.
  Any change to the file, even re-saving it, changes its fingerprint, and
  Verify shows that no record matches.
- **Abuse.** Links expire, can be replaced or revoked, and have a write budget.
  The community canister has daily limits per ID. `inspect_message` turns away
  malformed or unauthorized calls before they cost cycles.
- **Main risk.** A link that leaks before its signer opens it exposes the
  document to whoever has it. Links should only be sent to their signer, and
  can be replaced at once.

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

- **No timers.** Expiry is checked when a link is used.
- **Storage.** About USD 5 per GB a year. Senders delete finished documents.
- **Testing and deploys.** Every change is tested on a free local replica
  (`npm run icp:test`, `icp:space-test`, `icp:requests-test`, and the browser
  walk-through `scripts/e2e-requests.mjs`). Mainnet deploys happen rarely.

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

The canister is Rust. The browser app moves to Rust next, compiled to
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
| `src/reminders.js` | Pluggable reminders |
| `docs/icp.md`, `docs/spaces.md` | Internet Identity and own spaces in detail |
