/**
 * Email service: SMTP transport factory.
 * Centralizes nodemailer transport creation to avoid duplication.
 */
import nodemailer from 'nodemailer';
import { getSmtpSettings } from '../db.js';

/**
 * Create a nodemailer transport from the current SMTP settings.
 * @returns {{ transporter: import('nodemailer').Transporter, senderEmail: string }}
 * @throws {Error} if SMTP is not configured
 */
export function createSmtpTransport() {
  const smtp = getSmtpSettings();
  if (!smtp.host) {
    throw new Error('SMTP не настроен. Попросите администратора задать настройки почты в разделе Админ → Почта.');
  }
  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: smtp.user ? { user: smtp.user, pass: (smtp.pass || '').replace(/\s/g, '') } : undefined,
    dnsTimeout: 10_000,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000
  });
  const senderEmail = smtp.from || smtp.user || 'library@localhost';
  return { transporter, senderEmail };
}

/**
 * Extract non-sensitive SMTP error fields for system_events diagnostics.
 * Never includes credentials or auth payloads.
 */
export function formatSmtpErrorMeta(error) {
  const meta = { error: String(error?.message || error || 'unknown error').slice(0, 500) };
  if (error?.code) meta.code = String(error.code);
  if (error?.command) meta.command = String(error.command);
  if (Number.isFinite(error?.responseCode)) meta.responseCode = Number(error.responseCode);
  if (error?.errno !== undefined) meta.errno = String(error.errno);
  if (error?.syscall) meta.syscall = String(error.syscall);
  return meta;
}

/**
 * Verify SMTP connection.
 * @throws {Error} on connection failure
 */
export async function verifySmtpConnection() {
  const { transporter } = createSmtpTransport();
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('SMTP connection timeout (15s)')), 15_000);
    timer.unref?.();
  });
  try {
    await Promise.race([transporter.verify(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    try { transporter.close(); } catch { /* ignore */ }
  }
}
