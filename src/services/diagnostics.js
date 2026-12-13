/**
 * Admin diagnostic report builder with strict secret redaction.
 * Never includes passwords, tokens, SMTP credentials, OIDC secrets, or Telegram tokens.
 */
import os from 'node:os';

const SECRET_JSON_KEY_RE = /("(?:[^"]*(?:pass(?:word|wd)?|secret|token|cookie|authorization|api[_-]?key|client_secret|smtp_pass|bot_token|private_key)[^"]*)"\s*:\s*)"(?:\\.|[^"\\])*"/gi;
const SECRET_KV_RE = /(\b(?:pass(?:word|wd)?|secret|token|authorization|cookie|smtp_pass|bot_token|client_secret|api[_-]?key)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const AUTH_HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const TELEGRAM_BOT_TOKEN_RE = /\b\d{6,12}:[A-Za-z0-9_-]{20,}\b/g;

export function redactDiagnosticText(input) {
  let text = String(input ?? '');
  if (!text) return '';
  text = text.replace(AUTH_HEADER_RE, '$1 [REDACTED]');
  text = text.replace(TELEGRAM_BOT_TOKEN_RE, '[REDACTED_BOT_TOKEN]');
  text = text.replace(SECRET_JSON_KEY_RE, '$1"[REDACTED]"');
  text = text.replace(SECRET_KV_RE, '$1[REDACTED]');
  return text;
}

export function buildDiagnosticReport({
  appVersion = '?',
  inDocker = false,
  debugLogging = false,
  stats = {},
  recentEvents = [],
  runtimeLogTail = '',
} = {}) {
  const mem = process.memoryUsage();
  const mb = (n) => `${(Number(n || 0) / (1024 * 1024)).toFixed(1)} MB`;
  const lines = [
    '=== INPX Library Server Diagnostics ===',
    `Generated: ${new Date().toISOString()}`,
    `App version: ${appVersion}`,
    `Node.js: ${process.version}`,
    `Platform: ${process.platform} ${process.arch} (${os.release()})`,
    `Docker: ${inDocker ? 'yes' : 'no'}`,
    `Debug logging: ${debugLogging ? 'enabled' : 'disabled'}`,
    `Uptime: ${Math.round(process.uptime())} s`,
    `Memory: rss=${mb(mem.rss)}, heapUsed=${mb(mem.heapUsed)}, heapTotal=${mb(mem.heapTotal)}`,
    '',
    '=== Library / DB Stats ===',
    `Books: ${Number(stats.totalBooks ?? stats.books ?? 0)}`,
    `Authors: ${Number(stats.totalAuthors ?? stats.authors ?? 0)}`,
    `Series: ${Number(stats.totalSeries ?? stats.series ?? 0)}`,
    `Genres: ${Number(stats.totalGenres ?? stats.genres ?? 0)}`,
    `Sources: ${Number(stats.totalSources ?? stats.sources ?? 0)}`,
    '',
    `=== Recent System Events (${Array.isArray(recentEvents) ? recentEvents.length : 0}) ===`,
  ];

  if (Array.isArray(recentEvents) && recentEvents.length) {
    for (const ev of recentEvents) {
      const ts = ev.createdAt || ev.created_at || '';
      const lvl = String(ev.level || 'info').toUpperCase();
      const cat = ev.category || 'app';
      const msg = redactDiagnosticText(ev.message || '');
      let details = '';
      if (ev.details) {
        try {
          const raw = typeof ev.details === 'string' ? ev.details : JSON.stringify(ev.details);
          details = ` | ${redactDiagnosticText(raw)}`;
        } catch {
          details = ' | [details]';
        }
      }
      lines.push(`[${ts}] ${lvl} [${cat}] ${msg}${details}`);
    }
  } else {
    lines.push('(no recent system events)');
  }

  lines.push('', '=== Runtime Log Tail ===');
  const redactedLog = redactDiagnosticText(runtimeLogTail).trim();
  lines.push(redactedLog || '(runtime log is empty)');
  lines.push('');

  return lines.join('\n');
}
