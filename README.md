# Self e-Signature

Sign any document, on any device, without uploading it anywhere.

Open a PDF (or a photo/scan of a paper form), drop your signature where it goes,
and download the signed PDF. Everything runs in the browser, so it works the same
on Windows, macOS, Linux, iPhone, iPad and Android, and keeps working offline once
it has been loaded.

## What you can do

| Need | How |
| --- | --- |
| Sign a PDF | **Open** → **Signature** → tap the page |
| Sign a photo or scan (JPG, PNG, WebP, HEIC on Safari) | Open it; it becomes a one-page PDF |
| Draw, type, or upload your signature | Draw with finger/mouse/pen, type in one of 4 handwriting fonts, or upload a photo of your signature on paper (white background removed automatically) |
| Initials on every page | **Initials** tool (saved separately from your signature) |
| Fill in forms | **Name**, **Date** (today, editable), **Text**, and **Check** ✓ fields |
| Adjust placement | Drag a field to move it; use the corner handle to resize; ✕ or Delete to remove; double-click a signature to change it |
| Proof of signing | Optional **certificate page** with signer name/email, time (UTC + local), device, and the SHA-256 fingerprint of the original document |
| Share from a phone | **Finish** → **Share** sends the signed PDF to Mail, WhatsApp, Drive, etc. (where the device supports it) |
| Install as an app | It's a PWA: "Add to Home Screen" on mobile or the install icon in Chrome/Edge |
| Sign with your own ID, on-chain (optional) | **Finish** → **Sign in with Internet Identity** (passkey, Google, Apple or Microsoft). The file's fingerprint is recorded on the Internet Computer with your ID and the time. Anyone can check it with **Verify**. See [docs/icp.md](docs/icp.md) |
| Your own signature space (optional) | Sign in with Google, then **Set up my space**: a small canister you own and fund once (about USD 1 to set up, then cents a year, so USD 5 lasts for years; no subscription). It keeps your signature across devices and the record of what you signed. See [docs/spaces.md](docs/spaces.md) |
| Sign without a file | **Type or paste text**, **Capture your screen**, **Take a photo**, or download **Just my signature** as an image |

<p><img src="docs/screenshot-desktop.png" width="560" alt="Desktop"> <img src="docs/screenshot-mobile.png" width="180" alt="Phone"></p>

Your signature, initials, name and email are remembered **only on this device**
(browser local storage) so you don't have to redraw them every time.

## Run it

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # static site in dist/
npm run preview  # serve the production build
```

`dist/` is a plain static site with relative paths, so you can host it anywhere
(GitHub Pages, Netlify, Cloudflare Pages, S3, a USB stick). Use HTTPS (or
localhost) so the document fingerprint and offline mode work.

### GitHub Pages

`.github/workflows/deploy.yml` builds and publishes on every push to `main`.
Turn it on once in **Settings → Pages → Source: GitHub Actions**.

## How it works

- **pdf.js** renders pages; fields are stored as fractions of the page, so they
  stay put at any zoom or screen size.
- On **Finish**, each field is drawn to a high‑resolution PNG and stamped into the
  original PDF with **pdf-lib**. Rotated pages and offset crop boxes are mapped
  correctly. Text is drawn as an image, so any language (Vietnamese, Chinese,
  Arabic…) comes out exactly as typed.
- Signing on your own device needs no server, no account and no tracking.
- Send a document for others to sign, each in their own browser, end-to-end
  encrypted, in order, with an on-chain audit trail. See
  [docs/architecture.md](docs/architecture.md).
- Optional: an Internet Computer canister (`backend/`, Rust) keeps a public,
  append-only log of "this Internet Identity signed the file with this SHA-256
  at this time". Only fingerprints are sent, never the document. The feature is
  off unless a canister is configured, and its code is loaded only then.
  Setup, costs and deployment: [docs/icp.md](docs/icp.md). Deploy with
  `OWNER_PRINCIPAL=<your principal> npm run deploy:ic` to make your own
  Internet Identity an owner of the canisters.

## What kind of signature this is

This produces a **simple electronic signature** (an image of your signature placed
on the document, plus an optional audit page). That is accepted for most
everyday agreements under laws like the US ESIGN Act / UETA and the EU eIDAS
regulation. It is **not** a certificate-based digital signature (PAdES / qualified
signature), which some contracts, government filings and notarised documents
require. If you need that, check what the receiving party accepts.

Signing with Internet Identity adds a tamper-evident, public record of which ID
signed which exact file and when (the canister's controller could still replace
its code; see [docs/icp.md](docs/icp.md)). It still is not tied to a verified legal
identity, so it remains a simple electronic signature (with a much stronger
audit trail).

## Project layout

```
index.html              app shell
src/main.js             viewer, field placement, finish/download
src/signatureDialog.js  draw / type / upload signature
src/pdf.js              image → PDF, stamping fields, certificate page
src/util.js             helpers and local storage
public/                 PWA manifest, service worker, icons
src/icp/                optional Internet Identity sign-in and signature log client
backend/                `signatures` canister (Rust) for the Internet Computer
icp.yaml                Internet Computer deployment (icp-cli)
scripts/                pdf.js asset copy; icp-smoke-test.mjs checks the canister
docs/architecture.md    how it all fits together, security model, costs
docs/icp.md             Internet Identity setup, costs, deployment
```

## Security

Please report security problems privately: see [SECURITY.md](SECURITY.md).

## License

MIT. Anyone may use, fork, host and modify it, including the canister.
