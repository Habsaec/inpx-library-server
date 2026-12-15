/**
 * Status & optional one-click installer for PDF/DJVU first-page cover rendering CLI tools
 * (`pdftoppm` / `gs` for PDF, `ddjvu` for DJVU).
 */
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { db } from '../db.js';
import { detectCoverRenderTools, resetCoverRenderToolsCache } from '../fb2.js';

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 3_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;

let _cachedTools = { pdftoppm: null, gs: null, ddjvu: null };
let _cachedInstallerCap = null;
let _installerCapPromise = null;
let _probeStarted = false;
let _installing = false;
let _installPromise = null;
let _installProgress = {
  running: false,
  phase: 'idle',
  currentTool: null,
  doneCount: 0,
  total: 0,
  message: '',
  ok: null
};

function windowsWingetEnv() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return process.env;
  const winApps = path.join(localAppData, 'Microsoft', 'WindowsApps');
  const currentPath = process.env.PATH || process.env.Path || '';
  if (currentPath.toLowerCase().includes(winApps.toLowerCase())) {
    return process.env;
  }
  return { ...process.env, PATH: `${winApps};${currentPath}` };
}

async function hasBinary(cmd, args = ['--version'], env = process.env, { requireExitZero = false } = {}) {
  try {
    await execFileAsync(cmd, args, { timeout: PROBE_TIMEOUT_MS, windowsHide: true, env });
    return true;
  } catch (err) {
    if (requireExitZero) return false;
    return Boolean(err && err.code !== 'ENOENT' && err.code !== 'EACCES' && !err.killed);
  }
}

async function detectInstallerCapability(platform = process.platform, uid = process.getuid?.()) {
  if (platform === 'win32') {
    const hasWinget = await hasBinary('cmd.exe', ['/d', '/c', 'winget', '--version'], windowsWingetEnv(), { requireExitZero: true });
    return {
      canInstall: hasWinget,
      installer: hasWinget ? 'winget' : null,
      installHint: hasWinget
        ? 'winget install --id oschwartz10612.Poppler -e && winget install --id DjVuLibre.DjView -e'
        : 'winget install --id oschwartz10612.Poppler -e && winget install --id DjVuLibre.DjView -e (requires winget / App Installer)'
    };
  }
  if (platform === 'linux') {
    const isRoot = uid === 0;
    const hasApt = isRoot ? await hasBinary('apt-get', ['--version']) : false;
    return {
      canInstall: isRoot && hasApt,
      installer: isRoot && hasApt ? 'apt-get' : null,
      installHint: 'sudo apt-get update && sudo apt-get install -y poppler-utils djvulibre-bin'
    };
  }
  if (platform === 'darwin') {
    return {
      canInstall: false,
      installer: null,
      installHint: 'brew install poppler djvulibre'
    };
  }
  return {
    canInstall: false,
    installer: null,
    installHint: 'Install poppler-utils (pdftoppm) and djvulibre (ddjvu) using your system package manager'
  };
}

function shortToolName(toolPath) {
  if (!toolPath) return null;
  const base = path.basename(String(toolPath).replace(/\\/g, '/'));
  return base.replace(/\.exe$/i, '');
}

export function buildCoverToolsStatus(tools, cap, installing = _installing) {
  const pdfTool = tools?.pdftoppm || tools?.gs || null;
  const djvuTool = tools?.ddjvu || null;
  const pdfAvailable = Boolean(pdfTool);
  const djvuAvailable = Boolean(djvuTool);
  return {
    pdf: { available: pdfAvailable, tool: shortToolName(pdfTool) },
    djvu: { available: djvuAvailable, tool: shortToolName(djvuTool) },
    allAvailable: pdfAvailable && djvuAvailable,
    canInstall: Boolean(cap?.canInstall),
    installing: Boolean(installing),
    installHint: cap?.installHint || 'sudo apt-get update && sudo apt-get install -y poppler-utils djvulibre-bin',
    progress: { ..._installProgress }
  };
}

/** Refresh cached tool & installer capability detection asynchronously (fast after first probe). */
export async function refreshCoverToolsStatus() {
  _probeStarted = true;
  if (!_installerCapPromise) {
    _installerCapPromise = detectInstallerCapability().catch(() => ({
      canInstall: false,
      installer: null,
      installHint: ''
    }));
  }
  const [tools, cap] = await Promise.all([
    detectCoverRenderTools().catch(() => ({ pdftoppm: null, gs: null, ddjvu: null })),
    _installerCapPromise
  ]);
  _cachedTools = tools;
  _cachedInstallerCap = cap;
  return buildCoverToolsStatus(_cachedTools, _cachedInstallerCap, _installing);
}

/**
 * Synchronous snapshot of PDF/DJVU cover-tool availability and installer capability.
 * Triggers an initial background probe on first call if not yet warmed up.
 */
export function getCoverToolsStatus() {
  if (!_probeStarted) {
    void refreshCoverToolsStatus();
  }
  return buildCoverToolsStatus(_cachedTools, _cachedInstallerCap, _installing);
}

/**
 * Install missing PDF/DJVU cover-rendering CLI tools when supported by the current OS/environment.
 * Single-flight guarded so concurrent requests never spawn duplicate installers.
 */
export async function installMissingCoverTools({ target = 'all', _deps } = {}) {
  if (_installing) {
    return {
      ok: false,
      installed: [],
      message: 'Installation is already in progress',
      status: getCoverToolsStatus()
    };
  }

  _installing = true;
  try {
    const execFn = _deps?.execFileAsync || execFileAsync;
    const detectToolsFn = _deps?.detectCoverRenderTools || detectCoverRenderTools;
    const resetCacheFn = _deps?.resetCoverRenderToolsCache || resetCoverRenderToolsCache;
    const detectCapFn = _deps?.detectInstallerCapability || detectInstallerCapability;

    const currentTools = await detectToolsFn();
    const cap = await detectCapFn();
    _cachedTools = currentTools;
    _cachedInstallerCap = cap;

    const wantPdf = target === 'all' || target === 'pdf';
    const wantDjvu = target === 'all' || target === 'djvu';
    const needPdf = wantPdf && !currentTools?.pdftoppm && !currentTools?.gs;
    const needDjvu = wantDjvu && !currentTools?.ddjvu;

    if (!needPdf && !needDjvu) {
      return {
        ok: true,
        installed: [],
        message: 'All requested cover tools are already installed',
        status: buildCoverToolsStatus(currentTools, cap, false)
      };
    }

    if (!cap?.canInstall || !cap?.installer) {
      return {
        ok: false,
        installed: [],
        message: cap?.installHint || 'Automatic installation is not available in this environment',
        status: buildCoverToolsStatus(currentTools, cap, false)
      };
    }

    const installed = [];
    const errors = [];

    if (cap.installer === 'winget') {
      const pkgs = [];
      if (needPdf) pkgs.push({ key: 'pdf', id: 'oschwartz10612.Poppler' });
      if (needDjvu) pkgs.push({ key: 'djvu', id: 'DjVuLibre.DjView' });
      _installProgress = {
        running: true,
        phase: 'installing',
        currentTool: pkgs[0]?.id || null,
        doneCount: 0,
        total: pkgs.length,
        message: '',
        ok: null
      };
      for (const pkg of pkgs) {
        _installProgress = { ..._installProgress, currentTool: pkg.id };
        try {
          await execFn(
            'cmd.exe',
            ['/d', '/c', 'winget', 'install', '--id', pkg.id, '-e', '--accept-package-agreements', '--accept-source-agreements', '--silent'],
            { timeout: INSTALL_TIMEOUT_MS, windowsHide: true, env: windowsWingetEnv() }
          );
          installed.push(pkg.key);
        } catch (err) {
          errors.push(`${pkg.id}: ${err?.message || 'install failed'}`);
        }
        _installProgress = { ..._installProgress, doneCount: _installProgress.doneCount + 1 };
      }
    } else if (cap.installer === 'apt-get') {
      const aptPkgs = [];
      if (needPdf) aptPkgs.push('poppler-utils');
      if (needDjvu) aptPkgs.push('djvulibre-bin');
      const aptEnv = { ...process.env, DEBIAN_FRONTEND: 'noninteractive' };
      _installProgress = {
        running: true,
        phase: 'installing',
        currentTool: aptPkgs.join(', '),
        doneCount: 0,
        total: aptPkgs.length,
        message: '',
        ok: null
      };
      try {
        await execFn('apt-get', ['update'], { timeout: INSTALL_TIMEOUT_MS, windowsHide: true, env: aptEnv });
        await execFn('apt-get', ['install', '-y', '--no-install-recommends', ...aptPkgs], {
          timeout: INSTALL_TIMEOUT_MS,
          windowsHide: true,
          env: aptEnv
        });
        if (needPdf) installed.push('pdf');
        if (needDjvu) installed.push('djvu');
        _installProgress = { ..._installProgress, doneCount: aptPkgs.length };
      } catch (err) {
        errors.push(err?.message || 'apt-get install failed');
      }
    }

    resetCacheFn();
    if (errors.length === 0 && installed.length > 0) {
      const exts = [];
      if (installed.includes('pdf')) exts.push('pdf');
      if (installed.includes('djvu')) exts.push('djvu', 'djv');
      if (exts.length) {
        try {
          const placeholders = exts.map(() => '?').join(', ');
          db.prepare(`
            DELETE FROM book_details_cache
            WHERE cover_data IS NULL
              AND book_id IN (SELECT id FROM books WHERE LOWER(ext) IN (${placeholders}))
          `).run(...exts);
        } catch {
          /* cache cleanup is best-effort */
        }
      }
    }
    const freshTools = await detectToolsFn();
    _cachedTools = freshTools;
    const resultMessage = errors.length
      ? errors.join('; ')
      : (installed.length ? `Installed: ${installed.join(', ')}` : 'Done');
    const ok = errors.length === 0;
    _installProgress = {
      running: false,
      phase: ok ? 'done' : 'error',
      currentTool: null,
      doneCount: _installProgress.total,
      total: _installProgress.total,
      message: resultMessage,
      ok
    };
    const freshStatus = buildCoverToolsStatus(freshTools, cap, false);

    if (!ok) {
      return {
        ok: false,
        installed,
        message: resultMessage,
        status: freshStatus
      };
    }
    return {
      ok: true,
      installed,
      message: resultMessage,
      status: freshStatus
    };
  } finally {
    _installing = false;
    _installProgress = { ..._installProgress, running: false };
    _installPromise = null;
  }
}

/**
 * Start installing missing cover tools in the background (single-flight).
 * Returns immediately with `{ started, status }` so UI can poll progress.
 */
export function startInstallMissingCoverTools({ target = 'all', _deps } = {}) {
  if (_installPromise) {
    return { started: false, status: getCoverToolsStatus() };
  }
  _installProgress = {
    running: true,
    phase: 'starting',
    currentTool: null,
    doneCount: 0,
    total: 0,
    message: '',
    ok: null
  };
  _installPromise = installMissingCoverTools({ target, _deps }).catch((err) => {
    _installProgress = {
      ..._installProgress,
      running: false,
      phase: 'error',
      message: err?.message || 'install failed',
      ok: false
    };
  });
  return { started: true, status: getCoverToolsStatus() };
}
