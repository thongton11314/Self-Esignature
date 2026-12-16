# Security policy

Self e-Signature handles documents people sign, so security reports are welcome
and taken seriously.

## Reporting a vulnerability

**Please don't open a public issue or pull request for a security problem.**

Report it privately through GitHub instead:

1. Go to the repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Describe the problem, how to reproduce it, and what an attacker could do with it.

Only the maintainers can see the report. You'll get an answer within 7 days,
and we'll keep you posted while it's being fixed. Once a fix is out, we're glad
to credit you in the advisory, unless you'd rather stay anonymous.

## What's in scope

- The browser app (`src/`, `index.html`, `public/`): encryption of documents
  sent for signature, signing links and access codes, stamping and sealing PDFs.
- The `signatures` canister (`backend/`): who may call what, limits on the free
  community canister, the audit trail, email invites.
- The PDF seal (`seal/`).
- The build and deploy workflows (`.github/workflows/`).

Examples of what we especially want to hear about: reading a document without
its link (and code), signing or declining as someone else, changing an audit
trail or a signature record, using the free community canister to send email
or to run up its costs, and anything that makes a claim in the docs untrue.

## Out of scope

- Problems in Internet Identity, the Internet Computer itself, CyclePay or
  Stripe. Please report those to their owners.
- Things the docs already describe as limits: for example, the seal's
  certificate isn't on Adobe's trust list, a link without an access code opens
  the document for whoever has it until a signer binds it, and node providers
  can read canister memory.
- Attacks that need control of the signer's own device or browser.

## How the project checks itself

Every pull request, every push to `main` and a weekly run go through
`.github/workflows/security.yml`:

- **cargo audit** on the canister and the seal, against the RustSec database.
  Advisories that don't apply are listed, with the reason, in
  `<crate>/.cargo/audit.toml`.
- **npm audit** on the browser app's dependencies.
- **GitHub CodeQL** on the JavaScript, the Rust code and the workflows.

The design and its security model are in [docs/architecture.md](docs/architecture.md).

## Supported versions

Only the latest version on `main` gets fixes. Own spaces created with older code
can move to it with **Update my space** in the app.
