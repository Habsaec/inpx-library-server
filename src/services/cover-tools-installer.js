/**
 * Status & optional one-click installer for PDF/DJVU first-page cover rendering CLI tools
 * (`pdftoppm` / `gs` for PDF, `ddjvu` for DJVU).
 */
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { detectCoverRenderTools, resetCoverRenderToolsCache } from '../fb2.js';

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 3_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;

let _cachedTools = { pdftoppm: null, gs: null, ddjvu: null };
let _cachedInstallerCap = null;
let _installerCapPromise = null;
let _probeStarted = false;
let _installing = false;

async function hasBinary(cmd, args = ['--version']) {
  try {
    await execFileAsync(cmd, args, { timeout: PROBE_TIMEOUT_MS, windowsHide: true });
    return true;
  } catch (err) {
    return Boolean(err && err.code !== 'ENOENT' && err.code !== 'EACCES' && !err.killed);
  }
}

async function detectInstallerCapability(platform = process.platform, uid = process.getuid?.()) {
  if (platform === 'win32') {
    const hasWinget = await hasBinary('winget', ['--version']);
    return {
      canInstall: hasWinget,
      installer: hasWinget ? 'winget' : null,
      installHint: hasWinget
        ? 'winget install --id oschwartz10612.Poppler -e && winget install --id DjVuLibre.DjVuLibre -e'
        : 'winget install --id oschwartz10612.Poppler -e && winget install --id DjVuLibre.DjVuLibre -e (requires winget / App Installer)'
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
  const base = path.basename(String(toolPath));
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
    installHint: cap?.installHint || 'sudo apt-get update && sudo apt-get install -y poppler-utils djvulibre-bin'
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
      if (needDjvu) pkgs.push({ key: 'djvu', id: 'DjVuLibre.DjVuLibre' });
      for (const pkg of pkgs) {
        try {
          await execFn(
            'winget',
            ['install', '--id', pkg.id, '-e', '--accept-package-agreements', '--accept-source-agreements', '--silent'],
            { timeout: INSTALL_TIMEOUT_MS, windowsHide: true }
          );
          installed.push(pkg.key);
        } catch (err) {
          errors.push(`${pkg.id}: ${err?.message || 'install failed'}`);
        }
      }
    } else if (cap.installer === 'apt-get') {
      const aptPkgs = [];
      if (needPdf) aptPkgs.push('poppler-utils');
      if (needDjvu) aptPkgs.push('djvulibre-bin');
      const aptEnv = { ...process.env, DEBIAN_FRONTEND: 'noninteractive' };
      try {
        await execFn('apt-get', ['update'], { timeout: INSTALL_TIMEOUT_MS, windowsHide: true, env: aptEnv });
        await execFn('apt-get', ['install', '-y', '--no-install-recommends', ...aptPkgs], {
          timeout: INSTALL_TIMEOUT_MS,
          windowsHide: true,
          env: aptEnv
        });
        if (needPdf) installed.push('pdf');
        if (needDjvu) installed.push('djvu');
      } catch (err) {
        errors.push(err?.message || 'apt-get install failed');
      }
    }

    resetCacheFn();
    const freshTools = await detectToolsFn();
    _cachedTools = freshTools;
    const freshStatus = buildCoverToolsStatus(freshTools, cap, false);

    if (errors.length) {
      return {
        ok: false,
        installed,
        message: errors.join('; '),
        status: freshStatus
      };
    }
    return {
      ok: true,
      installed,
      message: installed.length ? `Installed: ${installed.join(', ')}` : 'Done',
      status: freshStatus
    };
  } finally {
    _installing = false;
  }
}
