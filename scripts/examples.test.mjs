// Runs the documented scripts the way an agent or CI would: as separate Node processes.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const node = (...args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 25_000 });

it('examples/headless-room-chat.mjs completes a room chat through the built package', () => {
  expect(existsSync(`${root}dist/index.js`), 'dist/ is missing; run npm run build first').toBe(true);
  const result = node('examples/headless-room-chat.mjs');
  expect(result.stderr).toBe('');
  expect(result.stdout).toContain('OK headless room chat');
  expect(result.status).toBe(0);
}, 30_000);

it('docs/exports.md matches the public entry points (run npm run api:list if this fails)', () => {
  const result = node('scripts/export-list.mjs', '--check');
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
}, 30_000);
