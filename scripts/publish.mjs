// Version-driven releases; main's CI stages the npm package and creates its tag.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const windows = process.platform === 'win32';
const packageName = '@tik-choco/mistai';
const manifests = ['package.json', 'package-lock.json'];
const usage = `Usage: just publish <command>
  status
  beta [minor|patch|major] [--push] [--allow-changes] [--allow-branch]
  stable [--push] [--allow-changes] [--allow-branch]

Without --push, the release commit stays local.
--allow-changes permits unstaged changes, but only the package manifests are committed.
--allow-branch permits other branches; only main triggers a release in CI.`;

export function parseVersion(version) {
  if (typeof version !== 'string') return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/.exec(version);
  if (!match || match[0] !== version) return null;
  return { version, base: match.slice(1, 4).map(BigInt), beta: match[4] === undefined ? null : BigInt(match[4]) };
}

export function compareBase(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

export function compareVersions(a, b) {
  const base = compareBase(a.base, b.base);
  if (base) return base;
  if (a.beta === b.beta) return 0;
  if (a.beta === null) return 1;
  if (b.beta === null) return -1;
  return a.beta < b.beta ? -1 : 1;
}

export function releaseState(current, history = []) {
  const parsed = parseVersion(current);
  if (!parsed) throw new Error(`unsupported package.json version: ${current}`);
  const versions = [...new Set([current, ...history])].map(parseVersion).filter(Boolean).sort(compareVersions);
  const stable = versions.filter(v => v.beta === null).at(-1) || null;
  const open = versions.filter(v => v.beta !== null && (!stable || compareBase(v.base, stable.base) > 0)).at(-1) || null;
  return { current: parsed, versions, stable, open };
}

export function bumpVersion(base, bump) {
  const [major, minor, patch] = base;
  if (bump === 'major') return [major + 1n, 0n, 0n];
  if (bump === 'minor') return [major, minor + 1n, 0n];
  if (bump === 'patch') return [major, minor, patch + 1n];
  throw new Error(`unknown bump: ${bump}`);
}

export function nextBeta(state, bump) {
  const { current, stable, open } = state;
  if (!bump && open) return `${open.base.join('.')}-beta.${open.beta + 1n}`;
  const target = bumpVersion(stable?.base || current.base, bump || 'minor');
  const comparison = open ? compareBase(target, open.base) : 1;
  if (comparison < 0) {
    throw new Error(`open beta line is ${open.version}; ${target.join('.')} is lower`);
  }
  return `${target.join('.')}-beta.${comparison === 0 ? open.beta + 1n : 1n}`;
}

export function nextStable(state) {
  const { current, versions } = state;
  if (current.beta === null) throw new Error('nothing to promote; package.json must be a beta version');
  const target = current.base.join('.');
  if (compareVersions(parseVersion(target), versions.at(-1)) <= 0) {
    throw new Error(`${target} is already released or lower than the latest known version`);
  }
  return target;
}

function run(command, args, options = {}) {
  return spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true, ...options });
}

function failure(command, args, result) {
  return new Error(`${command} ${args.join(' ')} failed: ${result.error?.message || result.stderr?.trim() || `exit ${result.status}`}`);
}

function git(...args) {
  // Avoid index refresh writes even for a read-only status invocation.
  const result = run('git', ['--no-optional-locks', ...args]);
  if (result.status !== 0) throw failure('git', args, result);
  return result.stdout.trim();
}

function npm(args, options = {}) {
  // All arguments are fixed strings or validated numeric versions.
  return windows
    ? run(`npm.cmd ${args.join(' ')}`, [], { shell: true, ...options })
    : run('npm', args, options);
}

function warn(message) {
  console.error(`warning: ${message}`);
}

function publishedVersions(required) {
  const args = ['view', packageName, 'versions', '--json', '--fetch-retries=0', '--fetch-timeout=10000'];
  const result = npm(args, { timeout: 15000 });
  try {
    if (result.status !== 0) throw failure('npm', args, result);
    const json = JSON.parse(result.stdout);
    const versions = typeof json === 'string' ? [json] : json;
    if (!Array.isArray(versions) || !versions.every(v => typeof v === 'string')) throw new Error('unexpected npm version list');
    return versions;
  } catch (error) {
    if (required) throw error;
    warn(`${error.message}; falling back to v* tags`);
    return null;
  }
}

function remoteTags(required) {
  const args = ['ls-remote', '--tags', '--refs', 'origin', 'refs/tags/v*'];
  const result = run('git', args, { timeout: 15000 });
  if (result.status !== 0) {
    const error = failure('git', args, result);
    if (required) throw error;
    warn(`${error.message}; using local tags only`);
    return [];
  }
  return result.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => line.split(/\s+/)[1].replace(/^refs\/tags\//, ''));
}

function checkRemoteHead(branch, allowBranch) {
  if (!branch && allowBranch) return;
  const args = ['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${branch}`];
  const result = run('git', args, { timeout: 15000 });
  if (result.status === 2 && allowBranch) {
    warn(`no remote branch ${branch}; skipping remote HEAD check`);
    return;
  }
  if (result.status === 2) throw new Error(`push ${branch} first`);
  if (result.status !== 0) throw failure('git', args, result);
  // A version commit must start at the remote tip, not ahead or behind it.
  if (git('rev-parse', 'HEAD') !== result.stdout.trim().split(/\s+/)[0]) {
    throw new Error(`HEAD is not synchronized with origin/${branch}; sync the branch first`);
  }
}

function checkStagedFiles() {
  const staged = git('diff', '--cached', '--name-only', '--no-renames', '-z').split('\0').filter(Boolean);
  const unrelated = staged.filter(file => !manifests.includes(file));
  if (unrelated.length) throw new Error(`unrelated staged files; unstage them before releasing: ${unrelated.join(', ')}`);
}

export function parseArgs(args) {
  const [command, ...rest] = args;
  if (!['status', 'beta', 'stable'].includes(command)) throw new Error('invalid command');
  let bump;
  const flags = new Set();
  for (const arg of rest) {
    if (command !== 'status' && ['--push', '--allow-changes', '--allow-branch'].includes(arg) && !flags.has(arg)) flags.add(arg);
    else if (command === 'beta' && ['minor', 'patch', 'major'].includes(arg) && !bump) bump = arg;
    else throw new Error(`invalid argument: ${arg}`);
  }
  return { command, bump, flags };
}

function main(args) {
  if (args.length === 1 && ['help', '-h', '--help'].includes(args[0])) {
    console.log(usage);
    return;
  }
  let options;
  try { options = parseArgs(args); }
  catch (error) {
    console.error(usage);
    throw error;
  }
  const { command, bump, flags } = options;
  const status = command === 'status';
  const branch = git('branch', '--show-current');
  const dirty = Boolean(git('status', '--porcelain'));
  const current = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version;
  if (!parseVersion(current)) throw new Error(`unsupported package.json version: ${current}`);

  if (!status) {
    if (branch !== 'main' && !flags.has('--allow-branch')) {
      throw new Error(`${command} requires main; current branch is ${branch || 'detached HEAD'} (use --allow-branch to override)`);
    }
    if (dirty && !flags.has('--allow-changes')) throw new Error('working tree is dirty; use --allow-changes to override');
    checkStagedFiles();
    checkRemoteHead(branch, flags.has('--allow-branch'));
  }
  const published = publishedVersions(!status);
  const local = git('tag', '--list', 'v*').split(/\r?\n/).filter(Boolean);
  const remote = remoteTags(!status);
  const tags = [...new Set([...local, ...remote])];
  // CI can tag a staged version before npm approval, so include remote tags too.
  const history = [...(published || []), ...(remote.length ? remote : local).map(tag => tag.slice(1))];
  const state = releaseState(current, history);

  if (status) {
    const line = (key, value) => console.log(`${key.padEnd(18)}${value}`);
    line('package.json', current);
    line('npm versions', published ? (published.join(', ') || 'none') : `unavailable (tags: ${tags.join(', ') || 'none'})`);
    line('branch', branch || '(detached HEAD)');
    line('working tree', dirty ? 'dirty' : 'clean');
    line('open beta', state.open?.version || 'none');
    line('next beta', nextBeta(state));
    try { line('next stable', nextStable(state)); }
    catch (error) { line('next stable', `none (${error.message})`); }
    return;
  }

  const version = command === 'beta' ? nextBeta(state, bump) : nextStable(state);
  const tag = `v${version}`;
  if (published.includes(version)) throw new Error(`${version} already exists on npm`);
  if (tags.includes(tag)) throw new Error(`tag ${tag} already exists`);
  if (compareVersions(parseVersion(version), state.versions.at(-1)) <= 0) throw new Error(`${version} is not newer than the latest known version`);
  if (dirty) warn('only package.json and package-lock.json will be committed');
  checkStagedFiles();
  const versionArgs = ['version', version, '--no-git-tag-version'];
  const updated = npm(versionArgs, { stdio: 'inherit' });
  if (updated.status !== 0) throw failure('npm', versionArgs, updated);
  git('add', '--', ...manifests);
  checkStagedFiles();
  const push = flags.has('--push');
  const guruArgs = ['s', '-s', ...(push ? [] : ['--no-push']), '-y', `release: ${tag}`];
  const committed = run('guru', guruArgs, { stdio: 'inherit' });
  if (committed.status !== 0) throw failure('guru', guruArgs, committed);
  if (push) {
    console.log(`Pushed release ${tag}. On main, CI stages the package; approve it on npmjs.com (Staged Packages).\nhttps://github.com/tik-choco-lab/mistai/actions`);
  } else {
    console.log(`Created release commit ${tag} (local only).\nPush with guru s -y when ready.\nUndo if it is still the latest unpushed commit: git reset --soft HEAD^ (keeps manifest changes staged).`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error(`error: ${error.message}`);
    process.exitCode = 1;
  }
}
