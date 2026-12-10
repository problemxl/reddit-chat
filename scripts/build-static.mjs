import { build } from 'esbuild';
import { cp, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const sqlitePackage = join(root, 'node_modules/@sqlite.org/sqlite-wasm');
const sqliteLicense = join(sqlitePackage, 'README.md');
const transformersPackage = join(root, 'node_modules/@huggingface/transformers');
const transformersLicense = join(transformersPackage, 'LICENSE');
const onnxLicense = 'onnxruntime-web package metadata declares MIT; the bundled runtime is included by @huggingface/transformers.';
const sqliteLicenseText = `@sqlite.org/sqlite-wasm 3.54.1-build1\nApache-2.0. SQLite and Emscripten license notices are preserved in the bundled worker.`;
const transformersRuntimeFiles = [
  'ort-wasm-simd-threaded.jsep.mjs',
  'ort-wasm-simd-threaded.jsep.wasm',
];

await mkdir(dist, { recursive: true });
// copyFile replaces an existing destination without the remove/chmod window that
// makes concurrent browser-suite builds race with one another.
await copyFile(join(root, 'web/static.html'), join(dist, 'index.html'));
await copyFile(join(root, 'web/style.css'), join(dist, 'style.css'));
await copyFile(join(root, 'web/link-library.css'), join(dist, 'link-library.css'));
await copyFile(join(root, 'web/reddit-data.css'), join(dist, 'reddit-data.css'));
await cp(join(sqlitePackage, 'dist/sqlite3.wasm'), join(dist, 'sqlite3.wasm'));
await cp(join(root, 'node_modules/fflate/LICENSE'), join(dist, 'fflate-LICENSE'));
await mkdir(join(dist, 'transformers'), { recursive: true });
for (const file of transformersRuntimeFiles) await cp(join(transformersPackage, 'dist', file), join(dist, 'transformers', file));
await writeFile(join(dist, 'sqlite-wasm-LICENSE.txt'), `${sqliteLicenseText}\n\n${await readFile(sqliteLicense, 'utf8')}`);
await writeFile(join(dist, 'transformers-LICENSE.txt'), `@huggingface/transformers 3.8.1\nApache-2.0\n\n${await readFile(transformersLicense, 'utf8')}`);
await writeFile(join(dist, 'onnxruntime-web-LICENSE.txt'), `onnxruntime-web (bundled by @huggingface/transformers)\nMIT\n\n${onnxLicense}\nSee the pinned npm package metadata and source distribution for the complete notice.`);

const common = { bundle: true, format: 'esm', target: 'es2022', sourcemap: false, legalComments: 'inline' };
await build({ ...common, entryPoints: [join(root, 'web/static-main.js')], outfile: join(dist, 'static-main.js') });
await build({ ...common, entryPoints: [join(root, 'web/local-worker.js')], outfile: join(dist, 'local-worker.js') });
await build({ ...common, entryPoints: [join(root, 'web/reddit-data-worker.js')], outfile: join(dist, 'reddit-data-worker.js') });
await build({
  ...common,
  entryPoints: [join(root, 'web/reddit-data-import-worker.js')],
  outfile: join(dist, 'reddit-data-import-worker.js'),
});
await build({ ...common, entryPoints: [join(root, 'web/semantic-worker.js')], outfile: join(dist, 'semantic-worker.js') });
console.log(`Built static browser app in ${dist}`);
