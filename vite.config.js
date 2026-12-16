import { execFileSync } from 'node:child_process';
import { defineConfig } from 'vite';

// Internet Identity: the origins that may share this app's sign-in, served
// from the app's primary (derivation) origin. See docs/icp.md.
function iiAlternativeOrigins() {
  const origins = (process.env.II_ALTERNATIVE_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return {
    name: 'ii-alternative-origins',
    generateBundle() {
      if (!origins.length) return;
      this.emitFile({
        type: 'asset',
        fileName: '.well-known/ii-alternative-origins',
        source: `${JSON.stringify({ alternativeOrigins: origins }, null, 2)}\n`,
      });
    },
  };
}

// `npm run dev` next to a running local ICP network (`icp network start`):
// hand the browser the canister ID and root key the way an ICP-hosted copy
// gets them, and proxy /api to the local replica. Without a network running
// the app simply starts without the Internet Identity features.
function localIcp() {
  const env = process.env.ICP_ENVIRONMENT || 'local';
  try {
    const icp = (...args) => execFileSync('icp', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const status = JSON.parse(icp('network', 'status', '-e', env, '--json'));
    const canisterId = icp('canister', 'status', 'signatures', '-e', env, '-i');
    const cookie = encodeURIComponent(`PUBLIC_CANISTER_ID:signatures=${canisterId}&ic_root_key=${status.root_key}`);
    console.log(`ICP: using signatures canister ${canisterId} on ${status.api_url}`);
    return {
      headers: { 'Set-Cookie': `ic_env=${cookie}; SameSite=Lax;` },
      proxy: { '/api': { target: status.api_url, changeOrigin: true } },
    };
  } catch {
    return {};
  }
}

// Relative base so the build works from any folder or sub-path
// (GitHub Pages, Netlify, a USB stick, an ICP canister, etc.).
export default defineConfig(({ command }) => ({
  base: './',
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
  plugins: [iiAlternativeOrigins()],
  server: command === 'serve' ? localIcp() : {},
}));
