# Your own signature space

A **space** is a small program (a canister) on the Internet Computer that belongs
to one person. It keeps their saved signature and initials and the record of
what they signed. The person creates it, pays for it once, and is its only
controller. The app's makers have no access to it and nothing to run.

This builds on [Internet Identity and on-chain signature records](icp.md).
Without a space, signing in still works and records go to the shared public log.

<p><img src="screenshot-space-why.png" width="420" alt="Why do I pay, and what do I get"> <img src="screenshot-space.png" width="420" alt="Your signature space"></p>

## The flow for a user

1. **Sign in with Google** (or a passkey, Apple or Microsoft). This happens
   through Internet Identity, which gives them one ID for this app.
2. **Set up my space.** The app explains what they pay for (see below) and shows
   live prices.
3. **Fund it.** Either pay USD 5, 10 or 25 by card through
   CyclePay, or use cycles they already hold on the
   cycles ledger. The app creates the canister, installs the space code and
   makes them its owner, in one step. Own spaces are only offered on a copy of
  the app with a fixed sign-in origin (see [icp.md](icp.md)), because control
  of a space follows the person's ID, and the ID follows the origin.
4. **Sign as usual.** Their saved signature is kept in the space, so it follows
   them to any device after sign-in. Each signature they record goes into
   their own space. The certificate page and PDF keywords name the space, and
   **Verify** looks it up there.

## What we tell users about paying

These are the points shown in the app under "Why do I pay, and what do I get?":

- **You pay the network, not us.** The payment becomes cycles (the Internet
  Computer's fuel) inside their own space. The app's makers receive nothing.
- **Not a subscription.** Nothing renews or charges again. Setting up costs
  about USD 1, each signature costs well under a cent, and staying online costs
  cents a year, so USD 5 lasts for years. They top up only when they want to.
- **You own it.** They are the only controller. Nobody else can change their
  records or shut the space down, and no app method shows their signature to
  anyone else. Like all canister data, it is not hidden from the Internet
  Computer's node providers. It works with any copy of this open-source app.
- **Little is stored.** Their signature and initials (they can change or delete
  them at any time), the fingerprints of files they sign, and, for documents
  they send for signature, an encrypted copy with encrypted signer names and
  emails until they delete it. Never a readable document.

The space view shows the balance in USD and cycles, how much it uses a year
while idle, and about how long it will last. Below a year it warns: a space that
runs out of cycles is frozen, and later deleted with everything in it.

**Update my space** appears when the space runs older code than the app ships.
It upgrades the space in place (records, signature and requests stay) and checks
the module hash afterwards. **Add USD 5** moves any
cycles they hold into the space, or else opens a card payment straight to it.

## Live prices from ICP's own services

Nothing is hard-coded except a fallback. The app asks the network:

| Service | Canister | Used for |
| --- | --- | --- |
| CyclePay | `2bwus-iiaaa-aaaac-bee3a-cai` | `get_xdr_rate_status` (USD per XDR), `create_order`, `order_status` for card payments |
| Cycles Minting Canister | `rkp4c-7iaaa-aaaaa-aaaca-cai` | `get_icp_xdr_conversion_rate` (cycles per ICP) |
| Cycles ledger | `um5iw-rqaaa-aaaaq-qaaba-cai` | `icrc1_balance_of`, `create_canister`, `withdraw` (top up) |
| Management canister | `aaaaa-aa` | `install_code`, `canister_status` (balance and idle burn) |

1T cycles always costs 1 XDR (about USD 1.36). Creating a canister costs 0.5T
cycles. On a local test network these services don't exist, so the app shows
example prices and says so.

CyclePay only runs on mainnet and takes orders of USD 1 to 200. Card payments
can't be tested locally; on a local network, fund the ID with
`icp cycles transfer 3t <principal>` and use "I already have cycles or ICP".

## What the space canister holds

The space runs the same code as the shared log (`backend/`), in owner mode:

- `claim()` makes the caller the owner, and only works for a controller of the
  canister. The app calls it right after installing.
- With an owner, only the owner can `attest`, and there is no rate limit.
- `setImage(kind, image?)` saves or deletes the signature or initials
  (PNG, JPEG or WebP, up to 512 KB). `getImage(kind)` only answers the owner.
- `info()` is public: owner, number of records, signers, and whether a signature is saved.

The shared canister also keeps a directory, so that signing in on a new device
finds the user's space: `registerSpace(space)` (checks that the caller owns
that space), `mySpace()` and `spaceOf(user)`.

The app installs the space from `public/space/signatures.wasm.gz`, built by
`npm run build:space`. The SHA-256 of the unzipped wasm is in
`signatures.wasm.sha256`, so anyone can check that a space runs the published
code (`canister_status` reports the module hash).

## Signing without a file

Opening a file never uploads it: everything stays in the browser. For people
who have no file at all, the start screen offers:

| Option | Best for | What it does |
| --- | --- | --- |
| **Type or paste text** (recommended) | An agreement in an email or chat | Turns the text into a PDF (any language), with an optional "source" line, ready to sign |
| **Capture your screen** | Something only shown on screen, on desktop | Takes one screenshot through the browser's screen picker and opens it as a page |
| **Take a photo** | A paper document, on a phone | Opens the camera; the photo becomes a one-page PDF |
| **Just my signature** | Signing in Word, Google Docs or email | Downloads the saved signature as a transparent PNG |

<p><img src="screenshot-sign-text.png" width="420" alt="Sign typed text"> <img src="screenshot-verify-space.png" width="420" alt="Verify finds the record in the signer's own space"></p>

## Turning it on

- The ICP-hosted copy and any copy built with `VITE_SIGNATURES_CANISTER_ID`
  show spaces automatically.
- `VITE_SPACES=1` turns spaces on for a build without a shared log.

## Testing

```bash
icp network start -d && icp deploy
npm run icp:test          # 10 checks on the shared log
npm run icp:space-test    # 7 checks: create, install, claim, owner-only writes,
                          # signature save/replace/delete, top-up, directory
```

Not covered by tests: the real Internet Identity and Google sign-in (they need
the public id.ai) and CyclePay card payments (mainnet only).
