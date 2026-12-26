#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, statSync, existsSync, readdirSync, watch as watchDirectory } from 'node:fs';
import { createHash } from 'node:crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const publicDir = path.join(projectRoot, 'public');
const stylesPartialsDir = path.join(projectRoot, 'src', 'styles');
const adminStylesPartialsDir = path.join(projectRoot, 'src', 'styles', 'admin');
const clientPartialsDir = path.join(projectRoot, 'src', 'client');
const adminClientPartialsDir = path.join(projectRoot, 'src', 'client', 'admin');
const readerPartialsDir = path.join(projectRoot, 'src', 'reader');

const args = new Set(process.argv.slice(2));
const watch = args.has('--watch');
const ifStale = args.has('--if-stale');

/**
 * When invoked with --if-stale, skip the build if every minified output is at
 * least as new as its source. Used by `npm prestart` so that starting the
 * server never serves stale minified assets but the startup penalty is zero
 * when everything is already fresh.
 */
function isOutputFresh(src, out) {
  try {
    if (!existsSync(out)) return false;
    return statSync(out).mtimeMs >= statSync(src).mtimeMs;
  } catch {
    return false;
  }
}

function getStylePartials() {
  if (!existsSync(stylesPartialsDir)) return [];
  return readdirSync(stylesPartialsDir)
    .filter((name) => name.endsWith('.css'))
    .sort()
    .map((name) => path.join(stylesPartialsDir, name));
}

/**
 * Partials can arrive with different line endings (editors, git autocrlf), so the bundled file
 * must be normalized to one EOL — tests in `test/styles-partials.test.js` compare it that way.
 */
function normalizeEol(text, eol) {
  return text.replace(/\r?\n/g, eol);
}

function assembleStylesCss() {
  const partials = getStylePartials();
  if (!partials.length) return false;
  const stylesOut = path.join(publicDir, 'styles.css');
  const existing = existsSync(stylesOut) ? readFileSync(stylesOut, 'utf8') : '';
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const assembled = partials.map((file) => normalizeEol(readFileSync(file, 'utf8'), eol)).join(eol);
  if (assembled !== existing) {
    writeFileSync(stylesOut, assembled, 'utf8');
    console.log(`[assets] assembled public/styles.css from ${partials.length} partials in src/styles/`);
    return true;
  }
  return false;
}

function getAdminStylePartials() {
  if (!existsSync(adminStylesPartialsDir)) return [];
  return readdirSync(adminStylesPartialsDir)
    .filter((name) => name.endsWith('.css'))
    .sort()
    .map((name) => path.join(adminStylesPartialsDir, name));
}

function assembleAdminCss() {
  const partials = getAdminStylePartials();
  if (!partials.length) return false;
  const adminOut = path.join(publicDir, 'admin.css');
  const existing = existsSync(adminOut) ? readFileSync(adminOut, 'utf8') : '';
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const assembled = partials.map((file) => normalizeEol(readFileSync(file, 'utf8'), eol)).join(eol);
  if (assembled !== existing) {
    writeFileSync(adminOut, assembled, 'utf8');
    console.log(`[assets] assembled public/admin.css from ${partials.length} partials in src/styles/admin/`);
    return true;
  }
  return false;
}

function getClientPartials() {
  if (!existsSync(clientPartialsDir)) return [];
  return readdirSync(clientPartialsDir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => path.join(clientPartialsDir, name));
}

function assembleAppJs() {
  const partials = getClientPartials();
  if (!partials.length) return false;
  const appOut = path.join(publicDir, 'app.js');
  const existing = existsSync(appOut) ? readFileSync(appOut, 'utf8') : '';
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const assembled = partials.map((file) => normalizeEol(readFileSync(file, 'utf8'), eol)).join(eol);
  if (assembled !== existing) {
    writeFileSync(appOut, assembled, 'utf8');
    console.log(`[assets] assembled public/app.js from ${partials.length} partials in src/client/`);
    return true;
  }
  return false;
}

function getAdminClientPartials() {
  if (!existsSync(adminClientPartialsDir)) return [];
  return readdirSync(adminClientPartialsDir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => path.join(adminClientPartialsDir, name));
}

function assembleAdminJs() {
  const partials = getAdminClientPartials();
  if (!partials.length) return false;
  const adminOut = path.join(publicDir, 'admin.js');
  const existing = existsSync(adminOut) ? readFileSync(adminOut, 'utf8') : '';
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const assembled = partials.map((file) => normalizeEol(readFileSync(file, 'utf8'), eol)).join(eol);
  if (assembled !== existing) {
    writeFileSync(adminOut, assembled, 'utf8');
    console.log(`[assets] assembled public/admin.js from ${partials.length} partials in src/client/admin/`);
    return true;
  }
  return false;
}

function getReaderPartials() {
  if (!existsSync(readerPartialsDir)) return [];
  return readdirSync(readerPartialsDir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => path.join(readerPartialsDir, name));
}

function assembleReaderJs() {
  const partials = getReaderPartials();
  if (!partials.length) return false;
  const readerOut = path.join(publicDir, 'reader.js');
  const existing = existsSync(readerOut) ? readFileSync(readerOut, 'utf8') : '';
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const assembled = partials.map((file) => normalizeEol(readFileSync(file, 'utf8'), eol)).join(eol);
  if (assembled !== existing) {
    writeFileSync(readerOut, assembled, 'utf8');
    console.log(`[assets] assembled public/reader.js from ${partials.length} partials in src/reader/`);
    return true;
  }
  return false;
}

function getReaderSharedFiles() {
  const dir = path.join(publicDir, 'reader-shared');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => path.join(dir, name));
}

function isSwFresh() {
  const swPath = path.join(publicDir, 'sw.js');
  const inputs = [
    path.join(publicDir, 'app.js'),
    path.join(publicDir, 'styles.css'),
    path.join(publicDir, 'admin.js'),
    path.join(publicDir, 'admin.css'),
    path.join(publicDir, 'decor.js'),
    path.join(publicDir, 'reader.js'),
    path.join(publicDir, 'reader.css'),
    path.join(publicDir, 'lite.css'),
    path.join(publicDir, 'reader-shortcuts.js'),
    path.join(publicDir, 'position-sync.js'),
    ...getReaderSharedFiles()
  ];
  return inputs.every((src) => isOutputFresh(src, swPath));
}

async function main() {
  const stylesPartials = getStylePartials();
  const adminStylesPartials = getAdminStylePartials();
  const clientPartials = getClientPartials();
  const adminClientPartials = getAdminClientPartials();
  const readerPartials = getReaderPartials();
  const stylesCssPath = path.join(publicDir, 'styles.css');
  const stylesMinCssPath = path.join(publicDir, 'styles.min.css');
  const adminCssPath = path.join(publicDir, 'admin.css');
  const adminMinCssPath = path.join(publicDir, 'admin.min.css');
  const appJsPath = path.join(publicDir, 'app.js');
  const appMinJsPath = path.join(publicDir, 'app.min.js');
  const adminJsPath = path.join(publicDir, 'admin.js');
  const adminMinJsPath = path.join(publicDir, 'admin.min.js');
  const decorJsPath = path.join(publicDir, 'decor.js');
  const decorMinJsPath = path.join(publicDir, 'decor.min.js');
  const readerJsPath = path.join(publicDir, 'reader.js');
  const readerMinJsPath = path.join(publicDir, 'reader.min.js');
  const readerCssPath = path.join(publicDir, 'reader.css');
  const readerMinCssPath = path.join(publicDir, 'reader.min.css');
  const liteCssPath = path.join(publicDir, 'lite.css');
  const liteMinCssPath = path.join(publicDir, 'lite.min.css');
  if (ifStale && !watch) {
    const freshStylePartials = stylesPartials.every((src) => isOutputFresh(src, stylesMinCssPath));
    const freshAdminStylePartials = adminStylesPartials.every((src) => isOutputFresh(src, adminMinCssPath));
    const freshClientPartials = clientPartials.every((src) => isOutputFresh(src, appMinJsPath));
    const freshAdminClientPartials = adminClientPartials.every((src) => isOutputFresh(src, adminMinJsPath));
    const freshReaderPartials = readerPartials.every((src) => isOutputFresh(src, readerMinJsPath));
    const freshJs = freshClientPartials && isOutputFresh(appJsPath, appMinJsPath);
    const freshAdminJs = freshAdminClientPartials && isOutputFresh(adminJsPath, adminMinJsPath);
    const freshCss = freshStylePartials && isOutputFresh(stylesCssPath, stylesMinCssPath);
    const freshAdminCss = freshAdminStylePartials && isOutputFresh(adminCssPath, adminMinCssPath);
    const freshDecor = isOutputFresh(decorJsPath, decorMinJsPath);
    const freshReaderJs = freshReaderPartials && isOutputFresh(readerJsPath, readerMinJsPath);
    const freshReaderCss = isOutputFresh(readerCssPath, readerMinCssPath);
    const freshLiteCss = isOutputFresh(liteCssPath, liteMinCssPath);
    const freshSw = isSwFresh();
    if (freshJs && freshAdminJs && freshCss && freshAdminCss && freshDecor && freshReaderJs && freshReaderCss && freshLiteCss && freshSw) {
      console.log('[assets] up-to-date, skipping rebuild');
      return;
    }
    console.log('[assets] source newer than bundle — rebuilding…');
  }
  assembleStylesCss();
  assembleAdminCss();
  assembleAppJs();
  assembleAdminJs();
  assembleReaderJs();
  let esbuild;
  try {
    esbuild = await import('esbuild');
  } catch {
    console.error('[assets] esbuild is not installed. Run: npm install');
    process.exitCode = 1;
    return;
  }

  const common = {
    bundle: false,
    minify: true,
    legalComments: 'none',
    target: 'es2020',
    logLevel: 'info'
  };

  const jobs = [
    {
      entryPoints: [path.join(publicDir, 'app.js')],
      outfile: path.join(publicDir, 'app.min.js'),
      loader: { '.js': 'js' },
      ...common
    },
    {
      entryPoints: [path.join(publicDir, 'styles.css')],
      outfile: path.join(publicDir, 'styles.min.css'),
      loader: { '.css': 'css' },
      ...common
    },
    {
      entryPoints: [path.join(publicDir, 'admin.js')],
      outfile: path.join(publicDir, 'admin.min.js'),
      loader: { '.js': 'js' },
      ...common
    },
    {
      entryPoints: [path.join(publicDir, 'admin.css')],
      outfile: path.join(publicDir, 'admin.min.css'),
      loader: { '.css': 'css' },
      ...common
    },
    {
      entryPoints: [path.join(publicDir, 'decor.js')],
      outfile: path.join(publicDir, 'decor.min.js'),
      loader: { '.js': 'js' },
      ...common
    },
    {
      entryPoints: [path.join(publicDir, 'reader.js')],
      outfile: path.join(publicDir, 'reader.min.js'),
      loader: { '.js': 'js' },
      ...common
    },
    {
      entryPoints: [path.join(publicDir, 'reader.css')],
      outfile: path.join(publicDir, 'reader.min.css'),
      loader: { '.css': 'css' },
      ...common
    },
    {
      entryPoints: [path.join(publicDir, 'lite.css')],
      outfile: path.join(publicDir, 'lite.min.css'),
      loader: { '.css': 'css' },
      ...common
    }
  ];

  if (watch) {
    const contexts = await Promise.all(jobs.map((cfg) => esbuild.context(cfg)));
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    // esbuild watches the assembled bundles only; re-assemble them when a partial changes.
    let pending = null;
    const reassemble = () => {
      clearTimeout(pending);
      pending = setTimeout(() => {
        assembleStylesCss();
        assembleAdminCss();
        assembleAppJs();
        assembleAdminJs();
        assembleReaderJs();
      }, 120);
      pending.unref?.();
    };
    for (const dir of [stylesPartialsDir, adminStylesPartialsDir, clientPartialsDir, adminClientPartialsDir, readerPartialsDir]) {
      try {
        watchDirectory(dir, reassemble).unref?.();
      } catch {
        /* directory absent on a trimmed checkout */
      }
    }
    console.log('[assets] watching public/app.js, public/styles.css and src/{client,styles,reader} partials ...');
    return;
  }

  await Promise.all(jobs.map(async (cfg) => {
    const result = await esbuild.build({ ...cfg, write: false });
    const out = result.outputFiles?.[0];
    if (!out) throw new Error(`esbuild produced no output for ${cfg.outfile}`);
    writeFileSync(cfg.outfile, out.contents);
  }));
  console.log('[assets] built public/app.min.js, public/styles.min.css, public/admin.min.js, public/admin.min.css, public/decor.min.js, public/reader.min.js, public/reader.min.css and public/lite.min.css');

  // Обновляем CACHE_NAME в sw.js хешем от собранного кода: и клиентского JS,
  // и reader.js (последний обслуживается как отдельный файл, не входит в
  // app.min.js), чтобы Service Worker гарантированно инвалидировал кэш при
  // любых изменениях клиентского кода. Также миксуем hash styles.min.css,
  // reader-shortcuts.js, position-sync.js и reader-shared/*.
  const readerSharedInputs = readdirSync(publicDir, { withFileTypes: true })
    .flatMap((entry) => {
      if (entry.isDirectory() && entry.name === 'reader-shared') {
        return readdirSync(path.join(publicDir, 'reader-shared'))
          .filter((name) => name.endsWith('.js'))
          .sort()
          .map((name) => readFileSync(path.join(publicDir, 'reader-shared', name), 'utf8'));
      }
      return [];
    });
  const hashInputs = [
    readFileSync(path.join(publicDir, 'app.min.js'), 'utf8'),
    readFileSync(path.join(publicDir, 'styles.min.css'), 'utf8'),
    readFileSync(path.join(publicDir, 'admin.min.js'), 'utf8'),
    readFileSync(path.join(publicDir, 'admin.min.css'), 'utf8'),
    readFileSync(path.join(publicDir, 'decor.min.js'), 'utf8'),
    readFileSync(path.join(publicDir, 'reader.min.js'), 'utf8'),
    readFileSync(path.join(publicDir, 'reader.min.css'), 'utf8'),
    readFileSync(path.join(publicDir, 'lite.min.css'), 'utf8'),
    readFileSync(path.join(publicDir, 'reader-shortcuts.js'), 'utf8'),
    readFileSync(path.join(publicDir, 'position-sync.js'), 'utf8'),
    ...readerSharedInputs
  ].join('\n');
  const swPath = path.join(publicDir, 'sw.js');
  const hash = createHash('md5').update(normalizeEol(hashInputs, '\n')).digest('hex').slice(0, 8);
  let sw = readFileSync(swPath, 'utf8');
  const cacheNameLine = `const CACHE_NAME = \`inpx-v1-${hash}\`;`;
  const cacheNamePattern = /^const CACHE_NAME = [^\r\n]*;/m;
  if (!cacheNamePattern.test(sw)) {
    console.warn('[assets] WARNING: could not update CACHE_NAME in sw.js — regex did not match');
  } else if (sw.includes(cacheNameLine)) {
    console.log(`[assets] sw.js CACHE_NAME already up-to-date: inpx-v1-${hash}`);
  } else {
    sw = sw.replace(cacheNamePattern, cacheNameLine);
    writeFileSync(swPath, sw, 'utf8');
    console.log(`[assets] sw.js CACHE_NAME → inpx-v1-${hash}`);
  }
}

main().catch((error) => {
  console.error('[assets] build failed:', error?.message || error);
  process.exitCode = 1;
});
