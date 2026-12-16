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
3. **Find your own Internet Identity principal** (see the next section for
   step-by-step instructions). It makes you an owner of the app alongside the
   deploy identity, so you can top up and manage it from any browser.
4. **Deploy, with yourself as an owner.**
   ```bash
   OWNER_PRINCIPAL=<your-principal> npm run deploy:ic
   ```
   This runs `icp deploy -e ic`, adds your principal as a controller of both
   shared canisters (`signatures` and `app`), then checks it is listed and
   prints both canister IDs. It refuses to run without a principal, and it
   rejects an account ID, a canister ID or the anonymous ID pasted by mistake.
   The deploy identity stays a controller too, so code upgrades still work.
   Then give the canisters a longer safety margin before they freeze:
   ```bash
   icp canister settings update signatures --freezing-threshold 7776000 -e ic
   icp canister settings update app --freezing-threshold 7776000 -e ic
   ```
   The app prints `https://<app-canister-id>.icp.net`.
5. **Keep it topped up.** The NNS app does this without the command line (see
   below), or check now and then with
   `icp canister status signatures -e ic` and top up with
   `icp canister top-up signatures --amount 1t -e ic`. Estimated running cost:
   hosting the app is around USD 0.10 a month; each signature record costs a
   tiny fraction of a cent to write and about 150 bytes to keep, so 1 million
   signatures is roughly USD 30 to 100 to write and under USD 1 a month to store.

## Launch from GitHub Actions (no tools on your computer)

The `Deploy to ICP mainnet` workflow (`.github/workflows/deploy-ic.yml`) does
steps 2 to 4 above on GitHub's runner. It only runs when you start it, from
`main`, and it checks everything it can before spending cycles.

**One-time setup** (repository **Settings**):

1. **Deploy key.** On any computer with a terminal, make a key and copy it:
   ```bash
   openssl ecparam -name secp256k1 -genkey -noout -out deployer.pem
   cat deployer.pem
   ```
   (or `npx @icp-sdk/icp-cli identity new deployer --storage plaintext` and
   `npx @icp-sdk/icp-cli identity export deployer`). Paste the whole text,
   including the `BEGIN` and `END` lines, into **Secrets and variables → Actions
   → New repository secret** named `ICP_DEPLOY_IDENTITY_PEM`. Then delete the
   file, or keep it offline as a backup. Never paste it anywhere else. If it is
   ever lost, your Internet Identity (a controller too) can add a new key from
   the NNS app.
2. **Variables** (same page, **Variables** tab):
   - `OWNER_PRINCIPAL`: your Principal ID from the NNS app (see below).
   - `APP_PERMANENT_ADDRESS`: `canister` to make `https://<app-canister-id>.icp.net`
     the app's permanent sign-in address (recommended), or a full origin such as
     `https://sign.example.com` that you own and will keep paying for. This can
     never change after launch.
   - `II_EXTRA_ORIGINS` (optional): more origins that should share sign-in,
     comma-separated. The app's own `icp0.io`, `ic0.app` and `icp.net` addresses
     and `https://<owner>.github.io` are always included.
3. **Approval** (recommended): **Environments → mainnet → Required reviewers**,
   add yourself, so every run waits for your click. The environment appears
   after the first run, or create it there first.

**First launch:** **Actions → Deploy to ICP mainnet → Run workflow**, tick
*First launch*, and enter an amount under *Buy cycles* (8 USD covers both
canisters with a margin). Open the run, find the CyclePay link in the
*Buy cycles by card* step, and pay; the run waits for the cycles. It then
creates `signatures` and `app`, builds the app with the permanent address,
deploys, adds you as a controller, raises the freezing threshold and prints the
live address and canister IDs in the run summary.

The canister IDs are stored in `.icp/data/mappings/ic.ids.json`, which must be
in the repository or the next run would create new canisters. After a first
launch the workflow pushes it to the branch `deploy/ic-canister-ids` (and keeps
it as a run artifact): open a PR from that branch and merge it. Later runs leave
*First launch* unticked and upgrade the same canisters; the workflow refuses to
create canisters when the file exists, and refuses to deploy without it.

## Make your Internet Identity an owner of the app

A canister's **controllers** can top it up, change its settings and replace its
code. A deploy key on one computer is a fragile only owner, so add your own
Internet Identity (passkey, or Google, Apple or Microsoft sign-in) as a second
controller of the shared canisters.

**Get your principal.** Internet Identity gives you a different principal on
each website, so use the one the NNS app shows: that is the app where you will
manage the canisters.

1. Open https://nns.ic0.app and choose **Sign in with Internet Identity**.
2. Sign in the way you normally do, for example **Continue with Google** with
   your usual Google account. If you already have an Internet Identity, choose it;
   do not create a new one.
3. Open the account menu at the top right (or **Settings**) and copy
   **Principal ID**. It looks like `xxxxx-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx-xxx`
   (63 characters). Do not copy the **Account ID** (a long hex string without
   dashes) or any canister ID.

Your principal is not a secret, but keep it out of the repository: pass it on the
command line each time (`OWNER_PRINCIPAL=...`), never in a committed file.

**Add it.** Deploy with `OWNER_PRINCIPAL=<your-principal> npm run deploy:ic` as
above. On canisters that are already deployed, add yourself without redeploying:
```bash
OWNER_PRINCIPAL=<your-principal> npm run deploy:ic -- --skip-deploy
```

**Check it worked**, either way:

- From the command line, which changes nothing:
  ```bash
  OWNER_PRINCIPAL=<your-principal> npm run deploy:ic -- --check
  ```
  It prints `OK` for `signatures` and `app`, or `MISSING` and exits with an error.
- In the NNS app: open **Canisters**, choose **Link Canister** and paste the
  `signatures` canister ID, then do the same for `app`. Each canister page
  lists its controllers; your principal must be among them. From there you can
  also **Add Cycles** (paid from ICP in your NNS account) and add or remove
  controllers, from any device you can sign in on.

**What this does and does not grant.**

- Only you and the deploy identity control the shared canisters. People who
  sign in to use the app never become controllers: each signer has only their
  own records, and a signer's own space is a separate canister that only that
  person controls. Nothing in the app adds anyone else to the shared canisters.
- Becoming a controller does not turn the free community canister into your
  space. Do not call `claim()` on the shared `signatures` canister from either
  identity: that would make it a single-owner space and close it to everyone else.
- Upgrading the code still needs `icp deploy` from a computer with the deploy
  identity, unless you later deploy with an identity you hold there.
- Keep at least two controllers. If you ever remove the deploy identity, keep a
  backup of the one you remove first, or you lose the ability to upgrade.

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
hands the page the `signatures` canister ID in its `ic_env` cookie. The deploy
workflow still builds it with `VITE_II_DERIVATION_ORIGIN` set to the permanent
address, so the `icp0.io` and `ic0.app` addresses of the same canister give a
person the same ID as `icp.net`, and with `II_ALTERNATIVE_ORIGINS` listing them.
`public/.ic-assets.json5` makes the canister serve `/.well-known/` with the
headers Internet Identity needs.

## Configuration reference

| Variable | Where | Meaning |
| --- | --- | --- |
| `VITE_SIGNATURES_CANISTER_ID` | build | Turns the feature on for copies not hosted on ICP |
| `VITE_II_DERIVATION_ORIGIN` | build | The fixed origin principals derive from |
| `VITE_II_AUTHORIZE_URL` | build | Only for a local Internet Identity (`http://id.ai.localhost:8000/authorize`) |
| `II_ALTERNATIVE_ORIGINS` | build (ICP copy) | Origins allowed to derive from this one |
| `OWNER_PRINCIPAL` | `npm run deploy:ic`, or a repository variable for the deploy workflow | Your Internet Identity principal from the NNS app, added as a controller of `signatures` and `app` |
| `APP_PERMANENT_ADDRESS` | repository variable (deploy workflow) | `canister` for `https://<app-id>.icp.net`, or your own origin; becomes `VITE_II_DERIVATION_ORIGIN` of the ICP copy |
| `II_EXTRA_ORIGINS` | repository variable (deploy workflow) | Extra origins added to `II_ALTERNATIVE_ORIGINS` |
| `ICP_DEPLOY_IDENTITY_PEM` | repository secret (deploy workflow) | The deploy identity's key |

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
