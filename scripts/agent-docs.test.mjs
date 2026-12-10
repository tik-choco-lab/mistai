// Keeps the agent-facing docs (llms.txt, AGENTS.md, skills/) consistent with the package.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8');
const pkg = JSON.parse(read('package.json'));
const repoBlob = 'https://github.com/tik-choco-lab/mistai/blob/main/';
const skillDirs = readdirSync(join(root, 'skills'), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
const agentDocs = ['llms.txt', 'AGENTS.md', 'skills/README.md', ...skillDirs.map(d => `skills/${d}/SKILL.md`)];
const readmes = ['README.md', 'README.ja.md', 'README.zh.md'];
const docs = readdirSync(join(root, 'docs')).filter(f => f.endsWith('.md')).map(f => `docs/${f}`);

/** Repository-relative targets of local markdown links and links to this repository's main branch. */
function localLinks(file) {
  const targets = [];
  for (const [, href] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
    const path = href.split('#')[0];
    if (!path) continue;
    if (path.startsWith(repoBlob)) targets.push(path.slice(repoBlob.length));
    else if (!/^[a-z]+:/.test(path)) targets.push(normalize(join(dirname(file), path)));
  }
  return targets;
}

/** Export names listed under one entry point in docs/exports.md. */
function exportsOf(entry) {
  const section = read('docs/exports.md').split(/^## /m).find(s => s.startsWith('`' + entry + '`'));
  return new Set([...(section ?? '').matchAll(/`([A-Za-z_$][\w$]*)`/g)].map(m => m[1]));
}

describe('agent docs', () => {
  it.each([...agentDocs, ...readmes])('%s links only to files that exist', file => {
    const missing = localLinks(file).filter(target => !existsSync(join(root, target)));
    expect(missing).toEqual([]);
  });

  it.each(agentDocs)('%s names only real entry points and no hard-coded install version', file => {
    const text = read(file);
    for (const [, subpath] of text.matchAll(/(?<!node_modules\/)@tik-choco\/mistai(\/[\w.-]+)/g)) {
      expect(Object.keys(pkg.exports), `${file}: ${subpath}`).toContain('.' + subpath);
    }
    expect(text).not.toMatch(/@tik-choco\/mistai@\d/);
  });

  it('llms.txt entry-point bullets list exports of that entry point', () => {
    for (const line of read('llms.txt').split('\n')) {
      const entry = /^- `(@tik-choco\/mistai(?:\/[\w-]+)?)`:/.exec(line)?.[1];
      if (!entry || entry.endsWith('.css')) continue;
      const known = exportsOf(entry);
      expect(known.size, entry).toBeGreaterThan(0);
      const names = [...line.matchAll(/`([A-Za-z][\w]*)`/g)].map(m => m[1]);
      expect(names.filter(name => !known.has(name)), entry).toEqual([]);
    }
  });

  it.each(skillDirs)('skills/%s/SKILL.md has valid Agent Skills front matter', dir => {
    const match = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(read(`skills/${dir}/SKILL.md`));
    expect(match?.[1]).toBe(dir);
    expect(dir).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(match?.[2].length).toBeGreaterThan(20);
    expect(match?.[2].length).toBeLessThanOrEqual(1024);
  });

  it('ships the files the agent docs link to', () => {
    const shipped = new Set(pkg.files);
    const linked = new Set(agentDocs.filter(f => f !== 'AGENTS.md').flatMap(localLinks).map(t => t.split(/[\\/]/)[0]));
    linked.add('llms.txt');
    linked.add('skills');
    const unshipped = [...linked].filter(top => !shipped.has(top) && !/^(README|LICENSE)/i.test(top) && top !== 'package.json');
    expect(unshipped).toEqual([]);
  });

  it.each([...readmes, ...docs])('%s does not pin the package version in its title', file => {
    const title = read(file).split('\n').find(line => line.startsWith('# '));
    expect(title ?? '').not.toMatch(/\d+\.\d+\.\d+/);
  });
});
