import test from 'node:test';
import assert from 'node:assert/strict';

// Бьём лимитер в лоб > BROWSE_MAX_HITS раз и проверяем, что health/диагностика
// не получают 429.
const { browseLimiter, BROWSE_MAX_HITS, BROWSE_MAX_HITS_AUTH } = await import('../src/middleware/rate-limiter-browse.js');

function makeReq(path, ip = '203.0.113.1') {
  return { path, ip, headers: {}, get() { return undefined; } };
}
function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    set(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(_body) { this.body = _body; return this; }
  };
}

function runLimiter(req) {
  const res = makeRes();
  let nextCalled = false;
  browseLimiter(req, res, () => { nextCalled = true; });
  return { nextCalled, res };
}

test('browseLimiter: /health освобождён от лимита', () => {
  for (let i = 0; i < 500; i++) {
    const res = makeRes();
    let nextCalled = false;
    browseLimiter(makeReq('/health'), res, () => { nextCalled = true; });
    assert.equal(nextCalled, true, `/health отказано на итерации ${i}`);
    assert.equal(res.statusCode, 200);
  }
});

test('browseLimiter: /api/index-status и /ready освобождены', () => {
  for (const path of ['/api/index-status', '/ready', '/health/perf']) {
    for (let i = 0; i < 500; i++) {
      const res = makeRes();
      let nextCalled = false;
      browseLimiter(makeReq(path), res, () => { nextCalled = true; });
      assert.equal(nextCalled, true, `${path} отказано на итерации ${i}`);
    }
  }
});

test('browseLimiter: обычные пути всё ещё ограничиваются', () => {
  let nexts = 0;
  let blocked = 0;
  for (let i = 0; i < 500; i++) {
    const res = makeRes();
    browseLimiter(makeReq('/catalog', '198.51.100.7'), res, () => { nexts++; });
    if (res.statusCode === 429) blocked++;
  }
  assert.ok(blocked > 0, 'ожидаем хотя бы один 429 на /catalog');
  assert.ok(nexts > 0 && nexts < 500, 'часть запросов должна пройти, часть — нет');
});

test('browseLimiter: обложки и портрет не расходуют лимит', () => {
  const ip = '198.51.100.9';
  for (let i = 0; i < 400; i++) {
    const res = makeRes();
    let nextCalled = false;
    browseLimiter(makeReq(`/api/books/book${i}/cover-thumb`, ip), res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(res.statusCode, 200);
  }
  const portrait = makeRes();
  let portraitNext = false;
  browseLimiter(makeReq('/api/authors/portrait', ip), portrait, () => { portraitNext = true; });
  assert.equal(portraitNext, true);

  // Search still limited for this IP after cover flood
  let nexts = 0;
  let blocked = 0;
  for (let i = 0; i < 500; i++) {
    const res = makeRes();
    browseLimiter(makeReq('/api/catalog', ip), res, () => { nexts++; });
    if (res.statusCode === 429) blocked++;
  }
  assert.ok(blocked > 0, 'поиск всё ещё под лимитом');
  assert.ok(nexts > 0, 'часть поисковых запросов проходит');
});

test('browseLimiter: авторизованный клиент имеет больший лимит', () => {
  const anonIp = '198.51.100.21';
  const authIp = '198.51.100.22';
  let anonOk = 0;
  let authOk = 0;
  for (let i = 0; i < 500; i++) {
    const anonRes = makeRes();
    browseLimiter(makeReq('/api/catalog', anonIp), anonRes, () => { anonOk++; });
    const authReq = makeReq('/api/catalog', authIp);
    authReq.user = { username: 'reader' };
    const authRes = makeRes();
    browseLimiter(authReq, authRes, () => { authOk++; });
  }
  assert.ok(authOk > anonOk, `auth (${authOk}) должен пропускать больше, чем anon (${anonOk})`);
});

test('browseLimiter: произвольный Authorization без req.user не повышает лимит', () => {
  const ip = '198.51.100.23';
  for (let i = 0; i < BROWSE_MAX_HITS; i++) {
    const req = makeReq('/catalog', ip);
    req.headers = { authorization: 'Bearer forged-token' };
    req.get = (name) => (String(name).toLowerCase() === 'authorization' ? 'Bearer forged-token' : undefined);
    const { nextCalled } = runLimiter(req);
    assert.equal(nextCalled, true, `запрос ${i + 1} должен пройти`);
  }
  const blockedReq = makeReq('/catalog', ip);
  blockedReq.headers = { authorization: 'Bearer forged-token' };
  const blocked = runLimiter(blockedReq);
  assert.equal(blocked.nextCalled, false);
  assert.equal(blocked.res.statusCode, 429);
});

test('browseLimiter: анонимный клиент получает 429 ровно после анонимного лимита', () => {
  const ip = '198.51.100.31';
  for (let i = 0; i < BROWSE_MAX_HITS; i++) {
    const { nextCalled } = runLimiter(makeReq('/catalog', ip));
    assert.equal(nextCalled, true, `анонимный запрос ${i + 1} должен пройти`);
  }
  const blocked = runLimiter(makeReq('/catalog', ip));
  assert.equal(blocked.nextCalled, false, 'запрос после анонимного лимита должен быть ограничен');
  assert.equal(blocked.res.statusCode, 429);
});

test('browseLimiter: cookie-сессия не упирается в анонимный лимит', () => {
  // attachSessionUser выполняется до лимитера, поэтому браузерная сессия приходит как req.user.
  const ip = '198.51.100.32';
  const sessionReq = () => {
    const req = makeReq('/catalog', ip);
    req.user = { username: 'reader' };
    return req;
  };
  assert.ok(BROWSE_MAX_HITS_AUTH > BROWSE_MAX_HITS, 'лимит сессии должен быть больше анонимного');
  // Регрессия: 181-й запрос залогиненного пользователя получал 429 как у гостя.
  for (let i = 0; i < BROWSE_MAX_HITS + 1; i++) {
    const { nextCalled, res } = runLimiter(sessionReq());
    assert.equal(nextCalled, true, `запрос сессии ${i + 1} должен пройти (status ${res.statusCode})`);
  }
});

test('browseLimiter: статические ассеты не расходуют токены', () => {
  const ip = '198.51.100.33';
  const assets = [
    '/styles.css', '/styles.min.css', '/app.js', '/app.min.js', '/i18n/ru.js', '/i18n/en.js',
    '/reader.js', '/reader-shared/reader-tts.js', '/logo.png', '/favicon-192.png',
    '/book-fallback.webp', '/header-800.webp', '/custom/ui/logo-abcdef12.webp',
    '/fonts/manuscript.woff2', '/sw.js', '/manifest.webmanifest'
  ];
  // Одна страница каталога тянет десяток таких файлов; раньше они опустошали ведро.
  for (let i = 0; i < 400; i++) {
    const path = assets[i % assets.length];
    const { nextCalled } = runLimiter(makeReq(path, ip));
    assert.equal(nextCalled, true, `${path} — статический ассет, он не должен ограничиваться`);
  }
  assert.equal(runLimiter(makeReq('/catalog', ip)).nextCalled, true, 'статика не должна опустошить ведро');
});
