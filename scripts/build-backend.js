/**
 * Production backend build/verification step.
 *
 * Historically this script was referenced by `npm run build:backend` but did not
 * exist, which left the checked-in `server.cjs` stale (it predates Tasks 04/05/06).
 *
 * TD-20 resolution: production Electron now runs TypeScript source directly via
 * `tsx` (same path as development: `node --import tsx src/api/server.ts`). There
 * is no separate bundling step — the source tree is the artifact.
 *
 * This script performs a reproducible verification that the backend TypeScript
 * compiles without errors, so `electron:build` fails fast if the source is broken.
 */
import { execSync } from 'child_process';
import { stdout, stderr, exit } from 'process';

console.log('[build:backend] Verifying backend TypeScript compilation...');
try {
  execSync('npx tsc --noEmit', { stdio: 'inherit', cwd: process.cwd() });
  console.log('[build:backend] PASS — server.ts compiles cleanly.');
} catch {
  console.error('[build:backend] FAIL — see errors above.');
  exit(1);
}
