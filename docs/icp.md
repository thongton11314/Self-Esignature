# Internet Identity and on-chain signature records

This is optional. Without it the app works exactly as before: no sign-in, no
server, nothing leaves the device.

With it, a signer can sign in with **Internet Identity** (a passkey, or a
Google, Apple or Microsoft account) and record on the **Internet Computer**
(ICP) that *their ID signed this exact file at this time*. Anyone can later
open the app, choose **Verify**, pick the PDF, and see who signed it and when.

<p><img src="screenshot-icp-finish.png" width="420" alt="Finish dialog with Internet Identity"> <img src="screenshot-icp-verify.png" width="420" alt="Verify a signed file"></p>

Signed-in users can also set up **their own space**, a canister they own and
fund once, which keeps their signature and their records. See [spaces.md](spaces.md).

## What gets recorded

One public record per signature, in the `signatures` canister:

| Field | Value |
| --- | --- |
| `signer` | The signer's Internet Identity principal, taken from the authenticated call itself (`msg.caller`), so nobody can record a signature in someone else's name |
| `documentHash` | SHA-256 of the signed PDF the signer downloaded |
| `originalHash` | SHA-256 of the original, unsigned document |
| `timestamp` | Internet Computer time when the record was written |
| `id` | Sequence number |

The file itself, the signer's name and email, and the file name are never sent.
Only fingerprints are, and a fingerprint cannot be turned back into the file.
No method changes or deletes a record. Whoever controls the canister could still
replace its code or delete it (the module hash changes, which anyone can see):
the operator for the shared log, the owner for their own space.

Because the original's fingerprint is recorded too, several people signing the
same document each get their own record, and **Verify** on the original lists
all of them.

The signed PDF's certificate page names the signer's principal, the canister ID
and where to verify. The PDF's keywords also carry `icp-principal:` and
`icp-signature-log:` entries.

## How strong is this?

- **The ID is proven, the person is not.** A principal shows which Internet
  Identity signed. It is not tied to a legal name unless the signer tells the
  other party which ID is theirs (for example, by sending it from their email
  beforehand). The typed name and email on the certificate are still self-declared.
- **The record is tamper-evident.** The Internet Computer runs the canister on
  many independent nodes, so a single node provider cannot fake or erase a
  record. The canister's controller can change its code; see above.
- **Legally** this is a simple electronic signature with a strong audit trail:
  generally accepted under the US ESIGN Act / UETA. Under EU eIDAS it is
  unlikely to count as an *advanced* signature, because nothing ties the ID to a
  verified person. This is not legal advice.
- Verification reads use query calls, which the agent checks against the
  responding node's signature. The write (`attest`) is a fully certified update call.

## Running it locally

You need [icp-cli](https://cli.internetcomputer.org) and Rust with the WebAssembly target:

```bash
npm i -g @icp-sdk/icp-cli @icp-sdk/ic-wasm
rustup target add wasm32-unknown-unknown
icp network start -d          # local Internet Computer on :8000
icp deploy                    # builds and installs `signatures` and `app`
npm run icp:test              # 10 end-to-end checks against the canister
npm run icp:space-test        # 7 checks for a user's own space
npm run dev                   # http://localhost:5173 now shows Sign in / Verify
```

`icp deploy` prints the ICP-hosted copy at `http://app.local.localhost:8000/`.
`npm run dev` finds the local canister by itself (it asks `icp` for the ID and
root key), and sign-in uses the real Internet Identity at https://id.ai, which
works against a local network.

## Deploying to the Internet Computer mainnet

Costs are paid in **cycles** by whoever deploys, never by signers. Signers need
no wallet, tokens or account beyond Internet Identity.

1. **Create a deploy identity** and keep a backup of it. Losing it means losing
   control of the canisters.
   ```bash
   icp identity new deployer
   icp identity default deployer
   icp identity principal
   ```
2. **Fund it with cycles.** Creating each canister takes 2T cycles by default
   (about USD 2.70 each, roughly USD 5.50 for both). About 0.5T of each is the
   one-time creation fee; the rest stays in the canister as its running balance.
   Pay by card through CyclePay, or convert ICP you hold:
   ```bash
   icp cycles buy --amount 8 -n ic      # opens a Stripe payment page
   # or: icp cycles mint --cycles 4.5t -n ic
   icp cycles balance -n ic
   ```
3. **Deploy.**
   ```bash
   icp deploy -e ic
   ```
   It prints `https://<app-canister-id>.icp.net`. Note both canister IDs
   (`icp canister status signatures -e ic -i`, `icp canister status app -e ic -i`).
4. **Add a backup controller** (strongly recommended), and give the canisters a
   longer safety margin before they freeze:
   ```bash
   icp canister settings update signatures --add-controller <backup-principal> -e ic
   icp canister settings update signatures --freezing-threshold 7776000 -e ic
   ```
5. **Keep it topped up.** Check now and then with
   `icp canister status signatures -e ic` and top up with
   `icp canister top-up signatures --amount 1t -e ic`. Estimated running cost:
   hosting the app is around USD 0.10 a month; each signature record costs a
   tiny fraction of a cent to write and about 150 bytes to keep, so 1 million
   signatures is roughly USD 30 to 100 to write and under USD 1 a month to store.

## One ID per person on every copy of the app: the derivation origin

Internet Identity gives a person a **different principal on each website**, so
the same person would have one ID on `https://<app-canister-id>.icp.net` and
another on GitHub Pages. To give them one ID everywhere, pick one origin as the
app's permanent identity and let the others derive from it. The ICP-hosted copy
is the right choice, because a canister address cannot lapse like a domain.

**Decide this before real users sign.** Changing it later gives everyone new IDs,
and a person's own space is controlled by their ID, so they would lose it. For
that reason the app only offers own spaces when it runs from its own canister or
was built with `VITE_II_DERIVATION_ORIGIN`.

1. On the ICP copy, list the other origins at build time:
   ```bash
   II_ALTERNATIVE_ORIGINS=https://thongton11314.github.io icp deploy -e ic
   ```
   This publishes `/.well-known/ii-alternative-origins` on the canister
   (comma-separate several origins; at most 100).
2. Build every other copy with:
   ```bash
   VITE_SIGNATURES_CANISTER_ID=<signatures-canister-id> \
   VITE_II_DERIVATION_ORIGIN=https://<app-canister-id>.icp.net \
   npm run build
   ```
   For the included GitHub Pages workflow, set the repository variables
   `SIGNATURES_CANISTER_ID` and `II_DERIVATION_ORIGIN` under
   **Settings → Secrets and variables → Actions → Variables**.

The ICP-hosted copy needs no build variables: the certified-assets canister
hands the page the `signatures` canister ID in its `ic_env` cookie.

## Configuration reference

| Variable | Where | Meaning |
| --- | --- | --- |
| `VITE_SIGNATURES_CANISTER_ID` | build | Turns the feature on for copies not hosted on ICP |
| `VITE_II_DERIVATION_ORIGIN` | build | The fixed origin principals derive from |
| `VITE_II_AUTHORIZE_URL` | build | Only for a local Internet Identity (`http://id.ai.localhost:8000/authorize`) |
| `II_ALTERNATIVE_ORIGINS` | build (ICP copy) | Origins allowed to derive from this one |

## Canister interface

See [`backend/signatures.did`](../backend/signatures.did). In short:

- `attest(documentHash, originalHash?)`: records a signature by the caller.
  Refuses anonymous callers and anything but 32-byte hashes. Signing the same
  file twice returns the first record. In the shared log, one ID can write 30 records a day, and
  everyone together 20,000 a day, so nobody can cheaply flood the log. A space owned by one person (`claim()`) has no limit
  and accepts only its owner. See [spaces.md](spaces.md) for the space methods.
- `findByHash(hash, offset, limit)`: every record naming this signed file or
  this original.
- `getAttestation(id)`, `listBySigner(principal, offset, limit)`, `stats()`, `whoami()`.

Call the queries from the command line with `--query`, for example
`icp canister call signatures stats '()' --query -e ic`.

The canister is written in Rust (ic-cdk, ic-stable-structures). All state is
kept in stable structures, so upgrades keep it without any migration step;
changes to a stored type must stay Candid-compatible (add optional fields).
See [architecture.md](architecture.md).
