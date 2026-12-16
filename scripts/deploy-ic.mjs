#!/usr/bin/env node
// Deploys the app to the Internet Computer and makes the owner's Internet
// Identity a controller of the shared canisters, next to the deploy key.
//
//   OWNER_PRINCIPAL=<principal from nns.ic0.app> npm run deploy:ic
//
// Options (after `--` when run through npm):
//   --owner <principal>  same as OWNER_PRINCIPAL
//   -e, --env <name>     icp environment, default "ic" (mainnet)
//   --skip-deploy        only add and check the owner on canisters already deployed
//   --check              only check that the owner is a controller; change nothing
//   --dry-run            print the commands instead of running them
//
// The owner principal is read from the environment or the command line, never
// from a file in the repository. See docs/icp.md, "Make your Internet Identity
// an owner of the app".
//
// Only the shared canisters below are touched. A person's own space is a
// separate canister they alone control; this script never adds anyone to it.

import { execFileSync } from 'node:child_process';
import { Principal } from '@icp-sdk/core/principal';

/** The canisters every deploy creates (see icp.yaml and backend/canister.yaml). */
export const SHARED_CANISTERS = ['signatures', 'app'];

/**
 * Checks a principal pasted by a person and returns it in canonical form, or
 * throws an Error that says what is wrong in plain words.
 */
export function parseOwner(text) {
  const raw = String(text ?? '').trim();
  if (!raw) {
    throw new Error(
      'No owner principal given. Sign in at https://nns.ic0.app with your Internet Identity, ' +
        'open the account menu (top right), copy "Principal ID", then run:\n' +
        '  OWNER_PRINCIPAL=<that principal> npm run deploy:ic',
    );
  }
  let p;
  try {
    p = Principal.fromText(raw);
  } catch {
    throw new Error(`"${raw}" is not a valid principal. Copy it again from the NNS app; it looks like xxxxx-xxxxx-...-xxx.`);
  }
  if (p.isAnonymous()) throw new Error('That is the anonymous principal, which nobody owns. Copy your own principal from the NNS app.');
  const bytes = p.toUint8Array();
  // Internet Identity and icp-cli identities give self-authenticating principals:
  // 29 bytes ending in 0x02. Anything else is a canister ID or a reserved ID,
  // usually pasted from the wrong field (for example an account ID or canister ID).
  if (bytes.length !== 29 || bytes[28] !== 0x02) {
    throw new Error(
      `"${raw}" is not a person's principal (it looks like a canister or reserved ID). ` +
        'Copy "Principal ID" from the NNS app account menu, not an account ID or canister ID.',
    );
  }
  return p.toText();
}

function parseArgs(argv) {
  const opts = { env: process.env.ICP_ENV || 'ic', owner: process.env.OWNER_PRINCIPAL, deploy: true, check: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--owner') opts.owner = argv[++i];
    else if (a === '-e' || a === '--env') opts.env = argv[++i];
    else if (a === '--skip-deploy') opts.deploy = false;
    else if (a === '--check') { opts.check = true; opts.deploy = false; }
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '-h' || a === '--help') { opts.help = true; }
    else throw new Error(`Unknown option ${a}. Try --help.`);
  }
  return opts;
}

function makeRunner(dryRun) {
  return (args, { capture = false } = {}) => {
    console.log(`$ icp ${args.join(' ')}`);
    if (dryRun) return '';
    return execFileSync('icp', args, { stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit', encoding: 'utf8' });
  };
}

/** True when the status output lists the principal as a controller. */
export function listsController(statusOutput, owner) {
  // The status output names every controller by its text form. Matching the
  // whole text is enough: a principal's text includes a checksum.
  return new RegExp(`(^|[^a-z0-9-])${owner.replace(/-/g, '\\-')}($|[^a-z0-9-])`).test(statusOutput);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(execFileSync('sed', ['-n', '2,20p', new URL(import.meta.url).pathname], { encoding: 'utf8' }).replace(/^\/\/ ?/gm, ''));
    return;
  }
  const owner = parseOwner(opts.owner);
  const icp = makeRunner(opts.dryRun);
  const env = ['-e', opts.env];

  if (opts.deploy) icp(['deploy', ...env]);

  if (!opts.check) {
    for (const c of SHARED_CANISTERS) {
      // --add-controller keeps the deploy key, so code upgrades from the CLI still work.
      icp(['canister', 'settings', 'update', c, '--add-controller', owner, ...env]);
    }
  }

  if (opts.dryRun) return;
  let ok = true;
  for (const c of SHARED_CANISTERS) {
    const out = icp(['canister', 'status', c, '--public', ...env], { capture: true });
    const has = listsController(out, owner);
    console.log(`${has ? 'OK  ' : 'MISSING'} ${c}: ${has ? 'owner is a controller' : 'owner is NOT a controller'}`);
    if (!has) { ok = false; console.log(out); }
  }
  if (!ok) process.exit(1);
  console.log('\nYour Internet Identity now controls the shared canisters. Add them in the NNS app');
  console.log('under Canisters > Link Canister to top them up and see their controllers.');
  for (const c of SHARED_CANISTERS) icp(['canister', 'status', c, '-i', ...env]);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (e) {
    console.error(`\n${e.message}`);
    process.exit(1);
  }
}
