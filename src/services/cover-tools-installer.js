/**
 * Status & optional one-click installer for PDF/DJVU first-page cover rendering CLI tools
 * (`pdftoppm` / `gs` for PDF, `ddjvu` for DJVU).
 */
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { db, getMeta, setMeta } from '../db.js';
import { detectCoverRenderTools, resetCoverRenderToolsCache } from '../fb2.js';

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 3_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const INSTALL_LEASE_MS = 90_000;
const INSTALL_HEARTBEAT_MS = 30_000;
const INSTALLER_CAP_CACHE_MS = 30_000;
const INSTALL_LEASE_KEY = 'cover_tools_install_lock';
const INSTALL_STATE_KEY = 'cover_tools_install_state';

let _cachedTools = { pdftoppm: null, gs: null, ddjvu: null };
let _cachedInstallerCap = null;
let _installerCapPromise = null;
let _installerCapAt = 0;
let _probeStarted = false;
let _installing = false;
let _installPromise = null;
let _activeLeaseToken = null;
let _leaseHeartbeat = null;
let _lastAppliedInstallMarker = null;
let _installProgress = {
  running: false,
  phase: 'idle',
  currentTool: null,
  doneCount: 0,
  total: 0,
  message: '',
  ok: null
};

function parseStoredJson(raw) {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function readInstallLease() {
  try {
    return parseStoredJson(getMeta(INSTALL_LEASE_KEY));
  } catch {
    return null;
  }
}

function installLeaseActive(now = Date.now()) {
  const lease = readInstallLease();
  return Boolean(lease?.token && Number(lease.expiresAt) > now);
}

function tryAcquireInstallLease() {
  const token = `${process.pid}:${randomUUID()}`;
  const now = Date.now();
  let acquired = false;
  try {
    db.transaction(() => {
      const lease = readInstallLease();
      if (lease?.token && Number(lease.expiresAt) > now) return;
      setMeta(INSTALL_LEASE_KEY, JSON.stringify({ token, expiresAt: now + INSTALL_LEASE_MS, ownerPid: process.pid }));
      acquired = true;
    }).immediate();
  } catch (err) {
    if (err?.code === 'SQLITE_BUSY' || err?.code === 'SQLITE_LOCKED') return null;
    // Unit tools / a not-yet-initialized DB: the in-process _installing guard
    // still gives single-flight semantics for this worker.
    return `local:${token}`;
  }
  return acquired ? token : null;
}

/**
 * Conditional single-statement lease update: a late heartbeat of a worker whose lease
 * already expired must not overwrite (or delete) the lease another worker acquired meanwhile.
 * The old read-compare-write outside a transaction could clobber a newer token between the
 * two statements, letting a third install run concurrently.
 */
export function renewInstallLeaseToken(token, expiresAt = Date.now() + INSTALL_LEASE_MS) {
  if (!token) return false;
  try {
    const info = db.prepare(`
      UPDATE meta
      SET value = json_set(value, '$.expiresAt', ?)
      WHERE key = ? AND CASE WHEN json_valid(value) THEN json_extract(value, '$.token') END = ?
    `).run(expiresAt, INSTALL_LEASE_KEY, String(token));
    return Number(info.changes) > 0;
  } catch {
    /* the next renew/finalizer can recover; an expired lease just allows a retry */
    return false;
  }
}

export function releaseInstallLeaseToken(token) {
  if (!token) return;
  try {
    db.prepare(`
      DELETE FROM meta
      WHERE key = ? AND CASE WHEN json_valid(value) THEN json_extract(value, '$.token') END = ?
    `).run(INSTALL_LEASE_KEY, String(token));
  } catch {
    /* ignore */
  }
}

function renewInstallLease(token) {
  if (!token || _activeLeaseToken !== token) return;
  renewInstallLeaseToken(token, Date.now() + INSTALL_LEASE_MS);
}

function releaseInstallLease(token) {
  if (!token) return;
  releaseInstallLeaseToken(token);
}

function startLeaseHeartbeat(token) {
  stopLeaseHeartbeat();
  _activeLeaseToken = token;
  _leaseHeartbeat = setInterval(() => renewInstallLease(token), INSTALL_HEARTBEAT_MS);
  _leaseHeartbeat.unref?.();
}

function stopLeaseHeartbeat() {
  if (_leaseHeartbeat) clearInterval(_leaseHeartbeat);
  _leaseHeartbeat = null;
}

function readSharedInstallState() {
  try {
    return parseStoredJson(getMeta(INSTALL_STATE_KEY));
  } catch {
    return null;
  }
}

function writeSharedInstallState(state) {
  try {
    setMeta(INSTALL_STATE_KEY, JSON.stringify(state));
  } catch {
    /* installation still works; another worker just won't see progress */
  }
}

export function applyCompletedInstallIfNew(state) {
  if (!state || state.running) return false;
  // A partial install (some packages failed, some were installed) still produces a
  // revision. Its terminal phase stays 'error' with ok:false for the UI, but other
  // workers must invalidate their probe/capability caches just like a full success.
  const completed = (state.phase === 'done' && state.ok) ||
    (state.revision && (state.phase === 'done' || state.phase === 'error'));
  if (!completed) return false;
  const marker = String(state.revision || state.updatedAt || '');
  if (!marker || marker === _lastAppliedInstallMarker) return false;
  _lastAppliedInstallMarker = marker;
  // Tools were installed by another worker/process: forget the old negative
  // probe result and capability cache before answering the next status poll.
  resetCoverRenderToolsCache();
  _installerCapPromise = null;
  _cachedInstallerCap = null;
  return true;
}

function setProgress(patch) {
  _installProgress = { ..._installProgress, ...patch };
  const state = {
    ..._installProgress,
    updatedAt: Date.now(),
    owner: _activeLeaseToken || null
  };
  writeSharedInstallState(state);
  if (state.revision && !state.running && (state.phase === 'done' || state.phase === 'error')) {
    _lastAppliedInstallMarker = String(state.revision);
  }
  return _installProgress;
}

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
  const shared = readSharedInstallState();
  const localActive = Boolean(_installing || _installProgress.running);
  const sharedActive = installLeaseActive();
  const effectiveInstalling = Boolean(installing || localActive || sharedActive);
  const progress = localActive || !shared ? { ..._installProgress } : { ...shared };
  delete progress.owner;
  delete progress.updatedAt;
  // A process can die mid-install. After its SQLite lease expires nobody owns the
  // work, so stale starting/installing progress must not keep the admin page polling
  // forever or leave its retry button disabled.
  if (!effectiveInstalling &&
      (progress.running || progress.phase === 'starting' || progress.phase === 'installing')) {
    progress.running = false;
    progress.phase = 'error';
    progress.ok = false;
    progress.currentTool = null;
    progress.revision = null;
    progress.message = progress.message || 'Installation was interrupted';
  }
  return {
    pdf: { available: pdfAvailable, tool: shortToolName(pdfTool) },
    djvu: { available: djvuAvailable, tool: shortToolName(djvuTool) },
    allAvailable: pdfAvailable && djvuAvailable,
    canInstall: Boolean(cap?.canInstall),
    installing: effectiveInstalling,
    installHint: cap?.installHint || 'sudo apt-get update && sudo apt-get install -y poppler-utils djvulibre-bin',
    progress
  };
}

/** Refresh cached tool & installer capability detection asynchronously (fast after first probe). */
export async function refreshCoverToolsStatus({ forceProbe = false } = {}) {
  _probeStarted = true;
  const shared = readSharedInstallState();
  applyCompletedInstallIfNew(shared);
  const now = Date.now();
  if (forceProbe) {
    // Manual installs (brew / sudo apt-get) are the only path on macOS and
    // non-root Linux. Re-probe when the admin opens/reloads Sources instead
    // of keeping the first negative result for the lifetime of the process.
    if (!installLeaseActive()) resetCoverRenderToolsCache();
    _installerCapPromise = null;
  } else if (_installerCapPromise && now - _installerCapAt >= INSTALLER_CAP_CACHE_MS) {
    _installerCapPromise = null;
  }
  if (!_installerCapPromise) {
    _installerCapAt = now;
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
  const shared = readSharedInstallState();
  applyCompletedInstallIfNew(shared);
  return buildCoverToolsStatus(_cachedTools, _cachedInstallerCap, _installing);
}

/**
 * Install missing PDF/DJVU cover-rendering CLI tools when supported by the current OS/environment.
 * Single-flight guarded locally and through a short SQLite lease shared by cluster workers.
 */
export async function installMissingCoverTools({ target = 'all', _deps, _leaseToken } = {}) {
  if (_installing) {
    return {
      ok: false,
      installed: [],
      message: 'Installation is already in progress',
      status: getCoverToolsStatus()
    };
  }

  const leaseToken = _leaseToken || tryAcquireInstallLease();
  if (!leaseToken) {
    return {
      ok: false,
      installed: [],
      message: 'Installation is already in progress',
      status: getCoverToolsStatus()
    };
  }

  _installing = true;
  startLeaseHeartbeat(leaseToken);
  if (!_installProgress.running) {
    setProgress({
      running: true,
      phase: 'starting',
      currentTool: null,
      doneCount: 0,
      total: 0,
      message: '',
      ok: null,
      revision: null
    });
  }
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
      setProgress({
        running: false,
        phase: 'done',
        currentTool: null,
        doneCount: 0,
        total: 0,
        message: 'All requested cover tools are already installed',
        ok: true,
        revision: null
      });
      return {
        ok: true,
        installed: [],
        message: 'All requested cover tools are already installed',
        status: buildCoverToolsStatus(currentTools, cap, false)
      };
    }

    if (!cap?.canInstall || !cap?.installer) {
      const message = cap?.installHint || 'Automatic installation is not available in this environment';
      setProgress({
        running: false,
        phase: 'error',
        currentTool: null,
        doneCount: 0,
        total: 0,
        message,
        ok: false,
        revision: null
      });
      return {
        ok: false,
        installed: [],
        message,
        status: buildCoverToolsStatus(currentTools, cap, false)
      };
    }

    const installed = [];
    const errors = [];

    if (cap.installer === 'winget') {
      const pkgs = [];
      if (needPdf) pkgs.push({ key: 'pdf', id: 'oschwartz10612.Poppler' });
      if (needDjvu) pkgs.push({ key: 'djvu', id: 'DjVuLibre.DjView' });
      setProgress({
        running: true,
        phase: 'installing',
        currentTool: pkgs[0]?.id || null,
        doneCount: 0,
        total: pkgs.length,
        message: '',
        ok: null
      });
      for (const pkg of pkgs) {
        setProgress({ currentTool: pkg.id });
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
        setProgress({ doneCount: (Number(_installProgress.doneCount) || 0) + 1 });
      }
    } else if (cap.installer === 'apt-get') {
      const aptPkgs = [];
      if (needPdf) aptPkgs.push('poppler-utils');
      if (needDjvu) aptPkgs.push('djvulibre-bin');
      const aptEnv = { ...process.env, DEBIAN_FRONTEND: 'noninteractive' };
      setProgress({
        running: true,
        phase: 'installing',
        currentTool: aptPkgs.join(', '),
        doneCount: 0,
        total: aptPkgs.length,
        message: '',
        ok: null
      });
      try {
        await execFn('apt-get', ['update'], { timeout: INSTALL_TIMEOUT_MS, windowsHide: true, env: aptEnv });
        await execFn('apt-get', ['install', '-y', '--no-install-recommends', ...aptPkgs], {
          timeout: INSTALL_TIMEOUT_MS,
          windowsHide: true,
          env: aptEnv
        });
        if (needPdf) installed.push('pdf');
        if (needDjvu) installed.push('djvu');
        setProgress({ doneCount: aptPkgs.length });
      } catch (err) {
        errors.push(err?.message || 'apt-get install failed');
      }
    }

    resetCacheFn();
    if (installed.length > 0) {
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
    const revision = installed.length ? `${Date.now()}:${randomUUID()}` : null;
    setProgress({
      running: false,
      phase: ok ? 'done' : 'error',
      currentTool: null,
      doneCount: Number(_installProgress.total) || 0,
      message: resultMessage,
      ok,
      revision
    });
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
    stopLeaseHeartbeat();
    releaseInstallLease(leaseToken);
    _installing = false;
    _installPromise = null;
    if (_installProgress.running) setProgress({ running: false });
    _activeLeaseToken = null;
  }
}

/**
 * Best-effort completion notification for both the sync and background install paths.
 * A partial install still changed the machine, so callers must invalidate caches and
 * broadcast even when the overall result is ok:false.
 */
export function notifyCoverToolsInstalled(result, onInstalled) {
  if (!result?.installed?.length) return false;
  try {
    onInstalled?.(result);
  } catch {
    /* cache invalidation / IPC is best-effort */
  }
  return true;
}

/**
 * Start installing missing cover tools in the background (single-flight).
 * Returns immediately with `{ started, status }` so UI can poll progress.
 */
export function startInstallMissingCoverTools({ target = 'all', _deps, onInstalled } = {}) {
  if (_installPromise || installLeaseActive()) {
    return { started: false, status: getCoverToolsStatus() };
  }
  const leaseToken = tryAcquireInstallLease();
  if (!leaseToken) {
    return { started: false, status: getCoverToolsStatus() };
  }
  _activeLeaseToken = leaseToken;
  setProgress({
    running: true,
    phase: 'starting',
    currentTool: null,
    doneCount: 0,
    total: 0,
    message: '',
    ok: null,
    revision: null
  });
  const job = installMissingCoverTools({ target, _deps, _leaseToken: leaseToken })
    .then((result) => {
      notifyCoverToolsInstalled(result, onInstalled);
      return result;
    })
    .catch((err) => {
      setProgress({
        running: false,
        phase: 'error',
        currentTool: null,
        message: err?.message || 'install failed',
        ok: false
      });
    });
  _installPromise = job;
  job.finally(() => {
    if (_installPromise === job) _installPromise = null;
  }).catch(() => {});
  return { started: true, status: getCoverToolsStatus() };
}
