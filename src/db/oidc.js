import crypto from 'node:crypto';

export const OIDC_PROVIDER = 'oidc';

export function sanitizeOidcUsername(raw, fallback = 'user') {
  let base = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/@.*$/, '')
    .replace(/[^a-z0-9_.-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 40);
  if (base.length < 5) {
    base = `${String(fallback || 'user').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8) || 'user'}_${crypto.randomBytes(3).toString('hex')}`;
  }
  if (base.length < 5) base = `user_${crypto.randomBytes(4).toString('hex')}`;
  return base.slice(0, 50);
}

export function oidcAdminClaimMatches(claims, claimName, claimValue) {
  const name = String(claimName || '').trim();
  const want = String(claimValue || '').trim();
  if (!name || !want || !claims || typeof claims !== 'object') return false;
  const raw = claims[name];
  if (raw == null) return false;
  if (Array.isArray(raw)) return raw.map((v) => String(v)).includes(want);
  const asString = String(raw);
  if (asString === want) return true;
  if (asString.includes(' ') || asString.includes(',')) {
    return asString.split(/[\s,]+/).filter(Boolean).includes(want);
  }
  return false;
}

export function createOidcStore({
  db,
  getSetting,
  setSetting,
  encryptValue,
  decryptValue,
  normalizeLookupEmail,
  getUserByUsername,
  hashPassword,
  resetUserStmt
}) {
  let _stmtGetUserByEmail = null;
  let _stmtGetOauthUser = null;

  function getOidcSettings() {
    return {
      enabled: getSetting('oidc_enabled') === '1',
      issuer: String(getSetting('oidc_issuer') || '').trim(),
      clientId: String(getSetting('oidc_client_id') || '').trim(),
      clientSecret: decryptValue(getSetting('oidc_client_secret')) || '',
      redirectUri: String(getSetting('oidc_redirect_uri') || '').trim(),
      scopes: String(getSetting('oidc_scopes') || 'openid profile email').trim() || 'openid profile email',
      adminClaim: String(getSetting('oidc_admin_claim') || '').trim(),
      adminValue: String(getSetting('oidc_admin_value') || '').trim(),
      usernameClaim: String(getSetting('oidc_username_claim') || '').trim(),
      blockLocalRegister: getSetting('oidc_block_local_register') === '1',
      requireEmailVerified: getSetting('oidc_require_email_verified') !== '0'
    };
  }

  function setOidcSettings({
    enabled,
    issuer,
    clientId,
    clientSecret,
    redirectUri,
    scopes,
    adminClaim,
    adminValue,
    usernameClaim,
    blockLocalRegister,
    requireEmailVerified
  } = {}) {
    if (enabled !== undefined) setSetting('oidc_enabled', enabled ? '1' : '0');
    if (issuer !== undefined) setSetting('oidc_issuer', String(issuer || '').trim().replace(/\/+$/, ''));
    if (clientId !== undefined) setSetting('oidc_client_id', String(clientId || '').trim());
    if (clientSecret !== undefined) {
      const secret = String(clientSecret || '');
      if (secret) setSetting('oidc_client_secret', encryptValue(secret));
    }
    if (redirectUri !== undefined) setSetting('oidc_redirect_uri', String(redirectUri || '').trim());
    if (scopes !== undefined) {
      setSetting('oidc_scopes', String(scopes || 'openid profile email').trim() || 'openid profile email');
    }
    if (adminClaim !== undefined) setSetting('oidc_admin_claim', String(adminClaim || '').trim());
    if (adminValue !== undefined) setSetting('oidc_admin_value', String(adminValue || '').trim());
    if (usernameClaim !== undefined) setSetting('oidc_username_claim', String(usernameClaim || '').trim());
    if (blockLocalRegister !== undefined) {
      setSetting('oidc_block_local_register', blockLocalRegister ? '1' : '0');
    }
    if (requireEmailVerified !== undefined) {
      setSetting('oidc_require_email_verified', requireEmailVerified ? '1' : '0');
    }
  }

  function isOidcRegistrationBlocked() {
    return getSetting('oidc_block_local_register') === '1';
  }

  function getUserByEmail(email) {
    const normalized = normalizeLookupEmail(email);
    if (!normalized) return null;
    _stmtGetUserByEmail ??= db.prepare(`
      SELECT username, password_hash AS passwordHash, role, created_at AS createdAt,
             COALESCE(session_gen, 0) AS sessionGen, COALESCE(blocked, 0) AS blocked,
             telegram_id AS telegramId, telegram_linked_at AS telegramLinkedAt,
             COALESCE(telegram_bot_allowed, 1) AS telegramBotAllowed,
             COALESCE(ereader_email_allowed, 1) AS ereaderEmailAllowed,
             COALESCE(email, '') AS email,
             COALESCE(has_local_password, 1) AS hasLocalPassword
      FROM users
      WHERE lower(email) = ?
      LIMIT 1
    `);
    return _stmtGetUserByEmail.get(normalized);
  }

  function getOauthUser(provider, providerUserId) {
    const p = String(provider || '').trim();
    const id = String(providerUserId || '').trim();
    if (!p || !id) return null;
    _stmtGetOauthUser ??= db.prepare(`
      SELECT provider, provider_user_id AS providerUserId, username, email, display_name AS displayName
      FROM oauth_users
      WHERE provider = ? AND provider_user_id = ?
    `);
    return _stmtGetOauthUser.get(p, id);
  }

  function linkOauthUser({ provider, providerUserId, username, email = '', displayName = '' }) {
    db.prepare(`
      INSERT INTO oauth_users(provider, provider_user_id, username, email, display_name)
      VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(provider, provider_user_id) DO UPDATE SET
        username = excluded.username,
        email = excluded.email,
        display_name = excluded.display_name
    `).run(
      String(provider),
      String(providerUserId),
      String(username),
      String(email || ''),
      String(displayName || '')
    );
  }

  function allocateUniqueUsername(preferred) {
    const candidate = sanitizeOidcUsername(preferred);
    if (!getUserByUsername(candidate)) return candidate;
    for (let i = 0; i < 20; i += 1) {
      const suffix = crypto.randomBytes(2).toString('hex');
      const next = sanitizeOidcUsername(`${candidate.slice(0, 40)}_${suffix}`);
      if (!getUserByUsername(next)) return next;
    }
    return `user_${crypto.randomBytes(8).toString('hex')}`;
  }

  function createOidcUser({
    preferredUsername = '',
    email = '',
    displayName = '',
    providerUserId,
    role = 'user'
  } = {}) {
    const sub = String(providerUserId || '').trim();
    if (!sub) throw new Error('OIDC subject is required');
    const normalizedEmail = normalizeLookupEmail(email);
    if (normalizedEmail && getUserByEmail(normalizedEmail)) {
      throw new Error('EMAIL_EXISTS');
    }
    if (normalizedEmail && db.prepare(`
      SELECT username FROM users
      WHERE TRIM(COALESCE(ereader_email, '')) != '' AND LOWER(TRIM(ereader_email)) = ?
      LIMIT 1
    `).get(normalizedEmail)) {
      throw new Error('EMAIL_EXISTS');
    }
    const username = allocateUniqueUsername(preferredUsername || normalizedEmail || `u${sub.slice(0, 8)}`);
    const randomSecret = `${crypto.randomBytes(32).toString('base64url')}Aa1!`;
    const passwordHash = hashPassword(randomSecret);
    const normalizedRole = role === 'admin' ? 'admin' : 'user';
    db.prepare(`
      INSERT INTO users(username, password_hash, role, email, has_local_password, password_relaxed, session_gen)
      VALUES(?, ?, ?, ?, 0, 0, ?)
    `).run(username, passwordHash, normalizedRole, normalizedEmail || '', crypto.randomInt(1, 0x7fffffff));
    linkOauthUser({
      provider: OIDC_PROVIDER,
      providerUserId: sub,
      username,
      email: normalizedEmail || '',
      displayName: String(displayName || '')
    });
    return getUserByUsername(username);
  }

  function promoteUserToAdmin(username) {
    const user = getUserByUsername(username);
    if (!user) return null;
    if (user.role === 'admin') return user;
    // A linked local login must meet the same password policy as manual promotion.
    db.prepare(`
      UPDATE users SET role = 'admin'
      WHERE username = ? AND (has_local_password = 0 OR password_relaxed = 0)
    `).run(username);
    resetUserStmt?.();
    return getUserByUsername(username);
  }

  function resolveOrProvisionOidcUser(claims, { adminClaim = '', adminValue = '', usernameClaim = '', requireEmailVerified = true } = {}) {
    const sub = String(claims?.sub || '').trim();
    if (!sub) throw new Error('OIDC_MISSING_SUB');

    const emailRaw = String(claims.email || '').trim();
    const email = normalizeLookupEmail(emailRaw);
    const emailVerified = claims.email_verified === true || claims.email_verified === 'true';
    if (requireEmailVerified && email && !emailVerified) {
      throw new Error('OIDC_EMAIL_UNVERIFIED');
    }

    const existingLink = getOauthUser(OIDC_PROVIDER, sub);
    if (existingLink?.username) {
      const user = getUserByUsername(existingLink.username);
      if (!user) throw new Error('OIDC_LINK_ORPHAN');
      if (user.blocked) throw new Error('OIDC_USER_BLOCKED');
      if (oidcAdminClaimMatches(claims, adminClaim, adminValue)) {
        return promoteUserToAdmin(user.username) || user;
      }
      return user;
    }

    if (email) {
      const byEmail = getUserByEmail(email);
      if (byEmail) {
        throw new Error('OIDC_EMAIL_EXISTS');
      }
    }

    const customClaim = String(usernameClaim || '').trim();
    const claimText = (key) => {
      const v = claims[key];
      return typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
    };
    const claimUsername =
      (customClaim && claimText(customClaim))
      || claimText('preferred_username')
      || claimText('username')
      || claimText('nickname');
    const preferred = claimUsername || email || `user_${sub.slice(0, 8)}`;
    const displayName = String(claims.name || claimUsername).trim();
    const wantAdmin = oidcAdminClaimMatches(claims, adminClaim, adminValue);
    return createOidcUser({
      preferredUsername: preferred,
      email,
      displayName,
      providerUserId: sub,
      role: wantAdmin ? 'admin' : 'user'
    });
  }

  function resetStatements() {
    _stmtGetUserByEmail = null;
    _stmtGetOauthUser = null;
  }

  return {
    getOidcSettings,
    setOidcSettings,
    isOidcRegistrationBlocked,
    getUserByEmail,
    getOauthUser,
    linkOauthUser,
    allocateUniqueUsername,
    createOidcUser,
    promoteUserToAdmin,
    resolveOrProvisionOidcUser,
    resetStatements
  };
}
