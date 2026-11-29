import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const src = path.join(root, 'src');
const dist = path.join(root, 'dist');
const outfile = path.join(dist, 'dom', 'index.js');
const isInside = (relative) => relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
const isCore = (relative) => isInside(relative) && !['preact', 'dom'].includes(relative.split(path.sep)[0]);

const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/dom/index.ts'],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: false,
  sourcemap: false,
  // Preserve the bundled Preact runtime's copyright and license in the output.
  banner: { js: '/*! Preact (bundled)\n' + fs.readFileSync(path.join(root, 'node_modules/preact/LICENSE'), 'utf8').trim() + '\n*/' },
  metafile: true,
  plugins: [{
    name: 'shared-core',
    setup(build) {
      build.onResolve({ filter: /^\./ }, args => {
        if (!args.importer || !isInside(path.relative(src, args.importer))) return;
        const relative = path.relative(src, path.resolve(args.resolveDir, args.path));
        if (!isCore(relative)) return;
        // Source imports use the emitted .js extension. Resolve relative to
        // the bundle's location, not the original importing component.
        const specifier = path.relative(path.dirname(outfile), path.join(dist, relative)).split(path.sep).join('/');
        return { path: specifier.startsWith('.') ? specifier : './' + specifier, external: true };
      });
    },
  }],
});

for (const input of Object.keys(result.metafile.inputs)) {
  if (isCore(path.relative(src, path.resolve(root, input)))) {
    throw new Error('Core module accidentally bundled: ' + input);
  }
}
