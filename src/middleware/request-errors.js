/**
 * Client-side body errors (malformed JSON, body over the parser limit, unsupported charset/encoding).
 *
 * body-parser throws an error with `type` + a 4xx `status`; before this module the final error
 * handler treated them as server faults: answered 500 and wrote an ERROR system event. Anyone
 * (also anonymously — the parsers run before auth/CSRF) could spam the ERROR journal with a broken
 * JSON body. Here they become 400/413/415 and are not reported as unhandled.
 *
 * API clients get the usual `{ ok: false, code, error }` shape; HTML pages get the localized text.
 */
import { ApiErrorCode } from '../api-errors.js';
import { t } from '../i18n.js';

/* body-parser / raw-body error types that are the caller's fault. */
const CLIENT_BODY_ERROR_TYPES = new Set([
  'entity.parse.failed',
  'entity.too.large',
  'entity.verify.failed',
  'charset.unsupported',
  'encoding.unsupported',
  'request.aborted',
  'request.size.invalid'
]);
const CLIENT_BODY_ERROR_STATUSES = new Set([400, 413, 415]);

function errorStatus(error) {
  const status = Number(error?.status || error?.statusCode) || 0;
  return Number.isInteger(status) ? status : 0;
}

/** true for a body-parser client error (4xx, carries `type`; some encodings only carry the status). */
export function isClientRequestError(error) {
  const status = errorStatus(error);
  if (status < 400 || status >= 500) return false;
  if (error?.type && CLIENT_BODY_ERROR_TYPES.has(String(error.type))) return true;
  // raw-body can throw without `type` for an unsupported charset / oversized raw payload
  return CLIENT_BODY_ERROR_STATUSES.has(status);
}

/** Localized message for a client body error. */
export function clientRequestBodyErrorMessage(errorOrStatus) {
  const status = typeof errorOrStatus === 'number' ? errorOrStatus : errorStatus(errorOrStatus);
  if (status === 413) return t('errors.payloadTooLarge');
  if (status === 415) return t('errors.unsupportedMediaType');
  return t('errors.badRequest');
}

/**
 * Answer a client body error. Returns true when the error was handled; false means it is not a
 * client body error (the caller should pass it to the next error middleware).
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Error & { type?: string, status?: number }} error
 * @returns {boolean}
 */
export function sendClientRequestError(req, res, error) {
  if (!isClientRequestError(error)) return false;
  const status = errorStatus(error) || 400;
  const message = clientRequestBodyErrorMessage(status);
  if (res.headersSent) {
    res.end();
    return true;
  }
  if (String(req?.path || '').startsWith('/api/')) {
    res.status(status).json({ ok: false, code: ApiErrorCode.VALIDATION, error: message });
    return true;
  }
  res.status(status).type('text/plain').send(message);
  return true;
}
