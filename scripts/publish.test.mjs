import { describe, expect, test } from 'vitest';
import { nextBeta, nextStable, parseArgs, parseVersion, releaseState } from './publish.mjs';

describe('release versions', () => {
  const stable = '0.10.5';
  const beta = (current, history = [stable]) => releaseState(current, history);

  test('defaults to a minor beta from the manifest version', () => {
    expect(nextBeta(releaseState(stable))).toBe('0.11.0-beta.1');
    expect(nextBeta(releaseState(stable, ['0.8.0']), 'patch')).toBe('0.10.6-beta.1');
  });

  test('increments an open beta, even before it is published', () => {
    expect(nextBeta(beta('0.11.0-beta.1'))).toBe('0.11.0-beta.2');
    expect(nextBeta(beta('0.11.0-beta.2'), 'minor')).toBe('0.11.0-beta.3');
  });

  test('does not regress to a lower beta line', () => {
    expect(() => nextBeta(beta('0.11.0-beta.2'), 'patch')).toThrow(/lower/);
  });

  test('can open a major beta instead', () => {
    expect(nextBeta(releaseState(stable), 'major')).toBe('1.0.0-beta.1');
    expect(nextBeta(beta('0.11.0-beta.2'), 'major')).toBe('1.0.0-beta.1');
  });

  test('accounts for newer published and staged beta versions', () => {
    const state = beta('0.11.0-beta.2', [stable, '0.11.0-beta.9', '0.11.0-beta.10']);
    expect(state.open.version).toBe('0.11.0-beta.10');
    expect(nextBeta(state)).toBe('0.11.0-beta.11');
  });

  test('promotes only the manifest beta to stable', () => {
    expect(nextStable(beta('0.11.0-beta.2'))).toBe('0.11.0');
    expect(() => nextStable(beta(stable, ['0.11.0-beta.1']))).toThrow(/nothing to promote/);
    expect(() => nextStable(beta('0.11.0-beta.2', ['0.11.0']))).toThrow(/already released/);
    expect(() => nextStable(beta('0.11.0-beta.2', ['1.0.0-beta.1']))).toThrow(/lower/);
  });

  test('ignores beta lines closed by a stable release', () => {
    const state = releaseState('0.11.0', [stable, '0.11.0-beta.5']);
    expect(state.open).toBeNull();
    expect(nextBeta(state)).toBe('0.12.0-beta.1');
  });

  test('rejects unsupported versions', () => {
    for (const invalid of [undefined, 'v0.10.5', '0.10', '0.01.5', '0.10.5-beta', '0.10.5-beta.01', '0.10.5-rc.1', '0.10.5\n']) {
      expect(parseVersion(invalid)).toBeNull();
      expect(() => releaseState(invalid)).toThrow(/unsupported/);
    }
  });
});

describe('release arguments', () => {
  test('accepts supported commands and options', () => {
    expect(parseArgs(['status']).command).toBe('status');
    expect(parseArgs(['beta', 'patch', '--push', '--allow-changes'])).toEqual({
      command: 'beta', bump: 'patch', flags: new Set(['--push', '--allow-changes']),
    });
    expect(parseArgs(['stable', '--allow-branch']).command).toBe('stable');
  });

  test('rejects unknown, duplicate, or misplaced arguments', () => {
    for (const args of [[], ['unknown'], ['status', '--push'], ['stable', 'minor'], ['beta', 'minor', 'patch'], ['beta', '--push', '--push'], ['beta', '--unknown']]) {
      expect(() => parseArgs(args)).toThrow(/invalid/);
    }
  });
});
