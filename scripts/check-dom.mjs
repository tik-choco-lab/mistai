import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const entry = path.join(dist, 'dom', 'index.js');
const js = fs.readFileSync(entry, 'utf8');
const imports = source => ts.preProcessFile(source, true, true).importedFiles.map(item => item.fileName);
const specifiers = [...new Set(imports(js))].sort();
assert(!/\beval\b|\bnew\s+Function\b/.test(js), 'DOM bundle must not use eval or new Function');
for (const specifier of specifiers) {
  assert(specifier.startsWith('.'), 'Unexpected bare import: ' + specifier);
  const target = path.resolve(path.dirname(entry), specifier);
  const relative = path.relative(dist, target);
  assert(!relative.startsWith('..') && !path.isAbsolute(relative), 'Import outside dist: ' + specifier);
  assert(!['preact', 'dom'].includes(relative.split(path.sep)[0]), 'Unbundled UI module: ' + specifier);
  assert(fs.statSync(target).isFile(), 'Missing core module: ' + specifier);
}
for (const required of ['../llm-config.js', '../model-catalog.js', '../rooms.js']) {
  assert(specifiers.includes(required), 'Core import missing: ' + required);
}

// Verify the entire declaration dependency graph, not just the entry file.
const visited = new Set();
function checkDeclaration(file) {
  if (visited.has(file)) return;
  visited.add(file);
  for (const specifier of imports(fs.readFileSync(file, 'utf8'))) {
    assert(specifier.startsWith('.'), 'Unexpected declaration import in ' + file + ': ' + specifier);
    checkDeclaration(path.resolve(path.dirname(file), specifier.replace(/\.js$/, '.d.ts')));
  }
}
checkDeclaration(path.join(dist, 'dom', 'index.d.ts'));
console.log('DOM bundle verified; core imports: ' + specifiers.join(', '));
console.log('DOM declarations verified (' + visited.size + ' files; no Preact imports)');
