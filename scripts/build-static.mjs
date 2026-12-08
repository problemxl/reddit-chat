import { build } from 'esbuild';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const sqlitePackage = join(root, 'node_modules/@sqlite.org/sqlite-wasm');
const sqliteLicense = join(sqlitePackage, 'README.md');
const sqliteLicenseText = `@sqlite.org/sqlite-wasm 3.54.1-build1\nApache-2.0. SQLite and Emscripten license notices are preserved in the bundled worker.`;

await mkdir(dist, { recursive: true });
await cp(join(root, 'web/static.html'), join(dist, 'index.html'));
await cp(join(root, 'web/style.css'), join(dist, 'style.css'));
await cp(join(sqlitePackage, 'dist/sqlite3.wasm'), join(dist, 'sqlite3.wasm'));
await cp(join(root, 'node_modules/fflate/LICENSE'), join(dist, 'fflate-LICENSE'));
await writeFile(join(dist, 'sqlite-wasm-LICENSE.txt'), `${sqliteLicenseText}\n\n${await readFile(sqliteLicense, 'utf8')}`);

const common = { bundle: true, format: 'esm', target: 'es2022', sourcemap: false, legalComments: 'inline' };
await build({ ...common, entryPoints: [join(root, 'web/static-main.js')], outfile: join(dist, 'static-main.js') });
await build({ ...common, entryPoints: [join(root, 'web/local-worker.js')], outfile: join(dist, 'local-worker.js') });
console.log(`Built static browser app in ${dist}`);
