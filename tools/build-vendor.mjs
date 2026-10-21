#!/usr/bin/env node
/**
 * Vendored inference-engine build.
 *
 * Produces a fully self-contained, offline-capable ESM bundle of
 * @huggingface/transformers + onnxruntime-web, plus the matching ONNX Runtime
 * WASM binary, into `vendor/transformers/`.
 *
 * The app itself has no build step -- the artifacts produced here are
 * committed to the repository. Re-run this only when bumping the engine.
 *
 * Usage:
 *   cd tools && npm install && node build-vendor.mjs
 *
 * Pinned upstream:
 *   @huggingface/transformers 3.7.5
 *   onnxruntime-web            1.22.0-dev.20250409-89f8206ba4
 */
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'vendor', 'transformers');
const CACHE_DIR = path.join(__dirname, '.cache');

const TRANSFORMERS_VERSION = '3.7.5';
const ORT_VERSION = '1.22.0-dev.20250409-89f8206ba4';
const ORT_COMMON_VERSION = '1.22.0-dev.20250409-89f8206ba4';
const OPENCC_VERSION = '1.4.1';

const OPENCC_URL = `https://cdn.jsdelivr.net/npm/opencc-js@OPENCC_VERSION@/dist/esm/full.js`;

const TAR_URLS = {
  transformers: `https://registry.npmjs.org/@huggingface/transformers/-/transformers-${TRANSFORMERS_VERSION}.tgz`,
  ort: `https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-${ORT_VERSION}.tgz`,
  ortCommon: `https://registry.npmjs.org/onnxruntime-common/-/onnxruntime-common-${ORT_COMMON_VERSION}.tgz`,
};

/**
 * The upstream prebuilt browser bundle hard-codes a CDN location for the
 * ONNX Runtime WASM binary. We replace it with a local, caller-overridable
 * value so the app never touches the network at runtime.
 */
const WASM_PATHS_PATCH = [
  'b2.wasm.wasmPaths || (b2.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/@huggingface/transformers@${o2.env.version}/dist/`)',
  'b2.wasm.wasmPaths || (b2.wasm.wasmPaths = globalThis.__VTW_WASM_PATHS__ || new URL("./", import.meta.url).href)',
];

/**
 * Thread count is read from the ONNX backend config, which is only created
 * when the backend module initialises. Exposing it as a global lets the
 * worker pick the right value before the first session is created.
 */
const WASM_THREADS_PATCH = [
  'b2.wasm.proxy = false)',
  'b2.wasm.proxy = false, b2.wasm.numThreads = globalThis.__VTW_WASM_THREADS__ || b2.wasm.numThreads)',
];

async function download(name, url) {
  const tarPath = path.join(CACHE_DIR, `${name}.tgz`);
  await mkdir(CACHE_DIR, { recursive: true });
  try {
    const s = await stat(tarPath);
    if (s.size > 0) {
      console.log(`  ${name}: cached (${(s.size / 1e6).toFixed(1)} MB)`);
      return tarPath;
    }
  } catch { /* not cached */ }
  console.log(`  ${name}: downloading...`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed ${url}: ${res.status}`);
  await pipeline(res.body, createWriteStream(tarPath));
  return tarPath;
}

async function extract(tarPath, destDir) {
  await rm(destDir, { recursive: true, force: true });
  await mkdir(destDir, { recursive: true });
  execFileSync('tar', ['-xzf', tarPath, '-C', destDir]);
}

async function main() {
  console.log('Vendoring inference engine...');
  const work = path.join(CACHE_DIR, 'work');
  await mkdir(work, { recursive: true });

  const tj = await download('transformers', TAR_URLS.transformers);
  const ort = await download('ort', TAR_URLS.ort);
  const common = await download('ort-common', TAR_URLS.ortCommon);

  const tjDir = path.join(work, 'transformers');
  const ortDir = path.join(work, 'ort');
  const commonDir = path.join(work, 'ort-common');
  await extract(tj, tjDir);
  await extract(ort, ortDir);
  await extract(common, commonDir);

  const tjPkg = path.join(tjDir, 'package');
  const ortPkg = path.join(ortDir, 'package');
  const commonPkg = path.join(commonDir, 'package');

  // Sanity-check the pinned layout before bundling.
  for (const p of [
    path.join(tjPkg, 'dist', 'transformers.web.min.js'),
    path.join(ortPkg, 'dist', 'ort.webgpu.bundle.min.mjs'),
    path.join(commonPkg, 'dist', 'esm', 'index.js'),
    path.join(tjPkg, 'dist', 'ort-wasm-simd-threaded.jsep.mjs'),
    path.join(tjPkg, 'dist', 'ort-wasm-simd-threaded.jsep.wasm'),
  ]) {
    await stat(p); // throws if missing
  }

  // --- bundle -------------------------------------------------------------
  const entry = path.join(work, 'entry.js');
  await writeFile(entry, `export * from ${JSON.stringify(path.join(tjPkg, 'dist', 'transformers.web.min.js'))};\n`);

  const require = createRequire(import.meta.url);
  let esbuildBin;
  try {
    esbuildBin = require.resolve('esbuild/bin/esbuild');
  } catch {
    throw new Error('esbuild not installed. Run: cd tools && npm install');
  }

  const outFile = path.join(work, 'transformers.bundle.js');
  execFileSync(esbuildBin, [
    entry,
    '--bundle',
    '--format=esm',
    '--platform=browser',
    '--target=es2022',
    `--alias:onnxruntime-web=${path.join(ortPkg, 'dist', 'ort.webgpu.bundle.min.mjs')}`,
    `--alias:onnxruntime-common=${path.join(commonPkg, 'dist', 'esm', 'index.js')}`,
    `--outfile=${outFile}`,
    '--legal-comments=inline',
  ], { stdio: ['ignore', 'inherit', 'inherit'] });

  // --- patch the CDN wasm location ---------------------------------------
  let code = await readFile(outFile, 'utf8');
  for (const [from, to] of [WASM_PATHS_PATCH, WASM_THREADS_PATCH]) {
    const occurrences = code.split(from).length - 1;
    if (occurrences !== 1) {
      throw new Error(
        `Patch target not found exactly once (found ${occurrences}) for: ${from.slice(0, 60)}… ` +
        'Upstream layout changed -- update the patch constants in this script.'
      );
    }
    code = code.replace(from, to);
  }
  await writeFile(outFile, code);

  // --- publish ------------------------------------------------------------
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(path.join(OUT_DIR, 'transformers.bundle.js'), code);
  await writeFile(
    path.join(OUT_DIR, 'ort-wasm-simd-threaded.jsep.mjs'),
    await readFile(path.join(tjPkg, 'dist', 'ort-wasm-simd-threaded.jsep.mjs'))
  );
  await writeFile(
    path.join(OUT_DIR, 'ort-wasm-simd-threaded.jsep.wasm'),
    await readFile(path.join(tjPkg, 'dist', 'ort-wasm-simd-threaded.jsep.wasm'))
  );

  for (const f of ['transformers.bundle.js', 'ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm']) {
    const s = await stat(path.join(OUT_DIR, f));
    console.log(`  ${f}  ${(s.size / 1e6).toFixed(2)} MB`);
  }

  // --- OpenCC (traditional -> simplified Chinese) ------------------------
  const openccDir = path.join(ROOT, 'vendor', 'opencc');
  await mkdir(openccDir, { recursive: true });
  const res = await fetch(OPENCC_URL.replace('OPENCC_VERSION@', OPENCC_VERSION));
  if (!res.ok) throw new Error(`opencc download failed: ${res.status}`);
  const opencc = Buffer.from(await res.arrayBuffer());
  await writeFile(path.join(openccDir, 'opencc.esm.js'), opencc);
  console.log(`  opencc.esm.js  ${(opencc.length / 1e6).toFixed(2)} MB`);

  console.log('Done. Remember to commit vendor/.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
