// Packs the production build (dist/) for the controller's flash: every file is
// gzip-compressed into ../firmware/data/www/, which `pio run -t uploadfs`
// writes to the LittleFS partition. The controller serves the .gz files with
// Content-Encoding: gzip.
//
//   npm run build:device   (= vite build + this script)

import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, '..', 'dist');
const out = join(here, '..', '..', 'firmware', 'data', 'www');
// LittleFS partition minus room for filesystem metadata.
const BUDGET = 1900 * 1024;

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

rmSync(out, { recursive: true, force: true });
let total = 0;
for (const file of walk(dist)) {
  const rel = relative(dist, file).replaceAll('\\', '/');
  // LittleFS limits names to 31 characters per path component.
  for (const part of `${rel}.gz`.split('/')) {
    if (part.length > 31) throw new Error(`file name too long for LittleFS: ${part}`);
  }
  const packed = gzipSync(readFileSync(file), { level: 9 });
  const target = join(out, `${rel}.gz`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, packed);
  total += packed.length;
  console.log(`${String(packed.length).padStart(8)}  ${rel}`);
}
console.log(`${String(total).padStart(8)}  total (budget ${BUDGET})`);
if (total > BUDGET) throw new Error('web app does not fit the LittleFS partition');
console.log(`\nWritten to ${out}\nUpload with:  cd firmware && pio run -t uploadfs`);
