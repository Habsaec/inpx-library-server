function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function syncReadingOffset() {
  const cookie = 'readingOffset=' + (-new Date().getTimezoneOffset());
  if ((document.cookie || '').split('; ').includes(cookie)) return;
  document.cookie = cookie + '; Path=/; SameSite=Lax';
  if (location.pathname === '/profile' && document.cookie.split('; ').includes(cookie)) location.reload();
}
window.addEventListener('pageshow', syncReadingOffset);

let _homeRecTimer = 0;
window.addEventListener('pagehide', () => { if (_homeRecTimer) { clearTimeout(_homeRecTimer); _homeRecTimer = 0; } });

/** Chrome rejects ViewTransition promises with AbortError when a cross-document
 *  transition is skipped (back/forward, rapid nav, timeout). Harmless — silence it. */
function silenceSkippedViewTransitions() {
  const swallow = (vt) => {
    if (!vt) return;
    Promise.resolve(vt.ready).catch(() => {});
    Promise.resolve(vt.finished).catch(() => {});
  };
  window.addEventListener('pageswap', (e) => swallow(e.viewTransition));
  window.addEventListener('pagereveal', (e) => swallow(e.viewTransition));
  window.addEventListener('unhandledrejection', (e) => {
    const err = e.reason;
    if (err && err.name === 'AbortError' && String(err.message || '').includes('Transition was skipped')) {
      e.preventDefault();
    }
  });
}

async function loadHomeRecommendationsProgressively(attempt = 0) {
  const section = document.querySelector('[data-home-recommendations]');
  if (!section || section.dataset.loaded === '1') return;
  const gridMount = section.querySelector('[data-home-recommendations-grid]');
  if (!gridMount) return;
  try {
    const r = await fetch('/api/library/recommended?page=1&pageSize=8', { credentials: 'same-origin' });
    if (!r.ok) {
      section.remove();
      return;
    }
    const data = await r.json();
    if (data.computing) {
      if (attempt < 10) {
        if (_homeRecTimer) clearTimeout(_homeRecTimer);
        _homeRecTimer = setTimeout(() => {
          _homeRecTimer = 0;
          if (document.querySelector('[data-home-recommendations]')) {
            loadHomeRecommendationsProgressively(attempt + 1);
          }
        }, 2000);
      }
      return;
    }
    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) {
      gridMount.innerHTML = '';
      section.remove();
      return;
    }
    const listMode = section.dataset.homeView === 'list';
    const batchSelect = Boolean(section.closest('.batch-select-scope'));
    const tmp = document.createElement('div');
    tmp.innerHTML = listMode
      ? `<div class="author-flibusta-list catalog-book-list home-reveal"><section class="author-flibusta-group catalog-book-list-group"><ul class="author-flibusta-books catalog-book-list-ul">${items.map((b) => renderListRowHtml(b, { batchSelect })).join('')}</ul></section></div>`
      : `<div class="grid home-reveal">${items.map((b) => renderCardHtml(b, { batchSelect })).join('')}</div>`;
    const grid = tmp.firstElementChild;
    if (!grid) return;
    gridMount.replaceWith(grid);
    attachCoverErrorFallback(grid);
    attachDownloadMenus(grid);
    if (!listMode) loadCardDetails(grid.querySelectorAll('.card'));
    revealHomeBlock(grid);
    revealHomeBlock(section);
    section.dataset.loaded = '1';
  } catch {
    section.remove();
  }
}

function hydrateSsrContinueHeroChrome(root, items, total) {
  const multi = items.length > 1;
  if (multi) root.setAttribute('aria-roledescription', 'carousel');
  else root.removeAttribute('aria-roledescription');
  const head = root.querySelector('.hero-carousel-head');
  if (head) {
    let status = head.querySelector('[data-hero-status]');
    if (multi) {
      const statusText = uiTp('home.heroSlide', { current: 1, total: items.length });
      if (!status) {
        status = document.createElement('p');
        status.className = 'hero-carousel-status';
        status.dataset.heroStatus = '';
        status.setAttribute('aria-live', 'polite');
        head.append(status);
      }
      status.textContent = statusText;
    } else {
      status?.remove();
    }
    let more = head.querySelector('.hero-carousel-all');
    if (total > items.length) {
      if (!more) {
        more = document.createElement('a');
        more.className = 'hero-carousel-all';
        more.href = '/library/continue';
        more.textContent = uiT('home.showAll');
        head.append(more);
      }
    } else {
      more?.remove();
    }
  }
  let dotsWrap = root.querySelector('[data-hero-dots]');
  if (multi) {
    if (!dotsWrap) {
      dotsWrap = document.createElement('div');
      dotsWrap.className = 'hero-carousel-dots';
      dotsWrap.dataset.heroDots = '';
      root.append(dotsWrap);
    }
    if (dotsWrap.querySelectorAll('[data-hero-dot]').length !== items.length) {
      dotsWrap.innerHTML = items.map((_, index) => `
        <button type="button" class="hero-carousel-dot${index === 0 ? ' is-active' : ''}" data-hero-dot="${index}" aria-label="${escapeHtml(uiTp('home.heroGoTo', { n: index + 1 }))}" ${index === 0 ? 'aria-current="true"' : ''}></button>`).join('');
    }
  } else {
    dotsWrap?.remove();
  }
}

async function loadHomeContinueProgressively() {
  const mount = document.querySelector('[data-home-continue]');
  if (!mount || mount.dataset.loaded === '1') return;
  const isSsrContinue = mount.dataset.homeContinueSsr === '1';
  if (isSsrContinue) {
    attachCoverErrorFallback(mount);
    const ssrBookId = String(mount.dataset.heroBookId || '');
    const ssrTotal = Math.max(1, Number(mount.dataset.heroTotal) || 1);
    if (ssrTotal <= 1) {
      const slot = mount.querySelector('[data-hero-annotation]');
      if (slot && slot.hidden && ssrBookId) void fetchHeroBookAnnotation(ssrBookId, slot);
      mount.dataset.loaded = '1';
      return;
    }
  }
  try {
    const r = await fetch('/api/library/continue?page=1&pageSize=24', { credentials: 'same-origin' });
    if (!r.ok) {
      if (!isSsrContinue) revealHomeBlock(mount);
      return;
    }
    const data = await r.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) {
      if (!isSsrContinue) revealHomeBlock(mount);
      return;
    }
    const total = Number(data?.total) || items.length;
    if (isSsrContinue && String(items[0].id) === String(mount.dataset.heroBookId || '')) {
      hydrateSsrContinueHeroChrome(mount, items, total);
      if (items.length > 1) initHeroCarousel(mount, items);
      else applyHeroBookAnnotation(items[0], mount);
      mount.dataset.loaded = '1';
      return;
    }
    const heroTmp = document.createElement('div');
    heroTmp.innerHTML = renderPremiumHeroCarouselHtml(items, total);
    const heroCard = heroTmp.firstElementChild;
    if (!heroCard) {
      if (!isSsrContinue) revealHomeBlock(mount);
      return;
    }
    if (!isSsrContinue) heroCard.classList.add('home-reveal');
    heroCard.dataset.loaded = '1';
    mount.replaceWith(heroCard);
    attachCoverErrorFallback(heroCard);
    if (items.length > 1) initHeroCarousel(heroCard, items);
    else applyHeroBookAnnotation(items[0], heroCard);
    if (!isSsrContinue) revealHomeBlock(heroCard);
  } catch {
    if (!isSsrContinue) revealHomeBlock(mount); /* keep the welcome quote */
  }
}

function revealHomeBlock(el) {
  if (!el) return;
  if (!el.classList.contains('home-reveal')) el.classList.add('home-reveal');
  requestAnimationFrame(() => {
    requestAnimationFrame(() => el.classList.add('home-reveal-active'));
  });
}

/* Faint Pochaevsk wash of the Tale, repeated until it nearly fills the page. */
function fillManuscript(el) {
  const passage = el.dataset.passage || '';
  if (!passage || el.clientHeight < 8 || el.clientWidth < 8) return;
  const style = getComputedStyle(el);
  const fontSize = parseFloat(style.fontSize) || 21;
  const lineHeight = parseFloat(style.lineHeight) || fontSize * 1.7;
  const cols = Math.max(1, parseInt(style.columnCount, 10) || 1);
  const lines = Math.ceil(el.clientHeight / lineHeight) + 2;
  const charsPerLine = Math.max(16, Math.floor((el.clientWidth / cols) / (fontSize * 0.42)));
  const copies = Math.min(80, Math.max(1, Math.ceil((lines * charsPerLine * cols) / passage.length)));
  const next = copies === 1 ? passage : Array.from({ length: copies }, () => passage).join(' ');
  if (el.textContent !== next) el.textContent = next;
}

/* Minified CSS stores the passage as \41d\435 escapes. getPropertyValue
   keeps those escapes, so they must be decoded or the page prints the codes. */
function decodeCssManuscript(raw) {
  let text = String(raw || '').trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1);
  }
  return text.replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

/** Бренд сайдбара повторяет высоту шапки, чтобы меню начиналось у контента. */
function syncSidebarBrandToHeader() {
  const banner = document.querySelector('.site-header-banner');
  if (!banner) return;
  const root = document.documentElement;
  const apply = () => {
    const height = banner.getBoundingClientRect().height;
    if (height > 0) root.style.setProperty('--site-header-h', `${Math.round(height)}px`);
  };
  apply();
  const img = banner.querySelector('img');
  if (img && !img.complete) img.addEventListener('load', apply, { once: true });
  if (typeof ResizeObserver === 'function') new ResizeObserver(apply).observe(banner);
  window.addEventListener('resize', apply);
}

function mountManuscriptWash() {
  const root = document.documentElement;
  if (root.dataset.eink === '1' || root.dataset.uiManuscript === '0') {
    document.querySelectorAll('.magic-manuscript').forEach((el) => el.remove());
    return;
  }
  const text = decodeCssManuscript(getComputedStyle(root).getPropertyValue('--magic-manuscript'));
  if (!text) {
    document.querySelectorAll('.magic-manuscript').forEach((el) => el.remove());
    return;
  }
  for (const host of document.querySelectorAll('.main-wrap, .login-shell')) {
    let el = host.querySelector('.magic-manuscript');
    if (!el) {
      el = document.createElement('p');
      el.className = 'magic-manuscript';
      el.setAttribute('aria-hidden', 'true');
      host.prepend(el);
      const paint = () => fillManuscript(el);
      requestAnimationFrame(paint);
      if (document.fonts?.ready) document.fonts.ready.then(paint);
      if (typeof ResizeObserver === 'function') new ResizeObserver(paint).observe(host);
    }
    if (el.dataset.passage !== text) {
      el.dataset.passage = text;
      el.textContent = text;
    }
    const paint = () => fillManuscript(el);
    requestAnimationFrame(paint);
    if (document.fonts?.ready) document.fonts.ready.then(paint);
  }
}

function initHomeWelcomeReveal() {
  const banner = document.querySelector('.welcome-hero-banner.home-reveal:not([data-home-continue])');
  if (banner) revealHomeBlock(banner);
}

const HOME_ROTATE_MS = 12000;
const HOME_QUOTE_FADE_MS = 650;

function initHomeQuoteRotation() {
  const banner = document.querySelector('.welcome-hero-banner');
  const data = banner?.querySelector('[data-home-quotes]');
  const quoteEl = banner?.querySelector('.welcome-hero-quote');
  const authorEl = banner?.querySelector('.welcome-hero-author');
  const coverEl = banner?.querySelector('.welcome-hero-mark');
  const coverTitleEl = coverEl?.querySelector('.cover-fallback-title');
  const portraitTitleEl = coverEl?.querySelector('.welcome-hero-mark-title');
  if (!data || !quoteEl || !authorEl) return;
  if (document.documentElement.dataset.eink === '1') return;
  let pool = [];
  try { pool = JSON.parse(data.textContent || '[]'); } catch { return; }
  if (!Array.isArray(pool) || pool.length < 2) return;
  let current = Math.max(0, pool.findIndex((q) => q.quote === quoteEl.textContent));
  let paused = false;
  const pause = () => { paused = true; };
  const resume = () => { paused = banner.matches(':hover') || banner.contains(document.activeElement); };
  banner.addEventListener('pointerenter', pause);
  banner.addEventListener('pointerleave', resume);
  banner.addEventListener('focusin', pause);
  banner.addEventListener('focusout', () => setTimeout(resume, 0));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const portraits = new Map();
  const loadPortrait = ({ author, href }) => {
    if (!coverEl || !href || !author) return Promise.resolve(null);
    if (!portraits.has(author)) {
      portraits.set(author, new Promise((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img.src);
        img.onerror = () => resolve(null);
        img.src = `/api/authors/portrait?name=${encodeURIComponent(author)}`;
      }));
    }
    return Promise.race([portraits.get(author), wait(2500).then(() => null)]);
  };
  const pickNext = () => {
    const next = Math.floor(Math.random() * (pool.length - 1));
    return next >= current ? next + 1 : next;
  };
  const swap = (next, portrait) => {
    current = next;
    const { quote, author, href } = pool[current];
    quoteEl.textContent = quote;
    authorEl.textContent = '';
    if (href) {
      const a = document.createElement('a');
      a.href = href;
      a.textContent = author;
      authorEl.append(a);
    } else {
      authorEl.textContent = author;
    }
    if (coverTitleEl && author) coverTitleEl.textContent = author;
    if (portraitTitleEl) portraitTitleEl.textContent = author;
    if (coverEl) {
      if (href) coverEl.setAttribute('href', href);
      else coverEl.removeAttribute('href');
      coverEl.querySelector('.cover-image')?.remove();
      if (portrait) {
        const img = document.createElement('img');
        img.className = 'cover-image is-loaded';
        img.alt = '';
        img.src = portrait;
        coverEl.prepend(img);
      }
    }
  };
  let swapping = false;
  const timer = setInterval(() => {
    if (!banner.isConnected) { clearInterval(timer); return; }
    if (paused || document.hidden || swapping) return;
    const next = pickNext();
    const portrait = loadPortrait(pool[next]);
    swapping = true;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      portrait.then((src) => { swap(next, src); swapping = false; });
      return;
    }
    banner.classList.add('is-quote-swapping');
    Promise.all([portrait, wait(HOME_QUOTE_FADE_MS)]).then(([src]) => {
      swap(next, src);
      banner.classList.remove('is-quote-swapping');
      swapping = false;
    });
  }, HOME_ROTATE_MS);
}

/* Feeds --mx/--my to the pointer-lit covers and panels in styles.css. */
function attachPointerSpotlight() {
  if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  if (document.documentElement.dataset.eink === '1') return;
  let target = null;
  let x = 0;
  let y = 0;
  let frame = 0;
  const apply = () => {
    frame = 0;
    if (!target) return;
    const r = target.getBoundingClientRect();
    target.style.setProperty('--mx', `${Math.round(x - r.left)}px`);
    target.style.setProperty('--my', `${Math.round(y - r.top)}px`);
  };
  document.addEventListener('pointermove', (e) => {
    target = e.target instanceof Element ? e.target.closest('.cover, .admin-card, .book-detail-main') : null;
    if (!target) return;
    x = e.clientX;
    y = e.clientY;
    if (!frame) frame = requestAnimationFrame(apply);
  }, { passive: true });
}

function renderCoverRatingBadgeHtml(libRate) {
  const n = Math.max(0, Math.min(5, Math.floor(Number(libRate) || 0)));
  if (!n) return '';
  return `<span class="cover-rating-wrapper"><span class="cover-rating-badge cover-rating-${n}">${Array.from({ length: n }, () => '<span>★</span>').join('')}</span></span>`;
}

function coverFallbackPair() {
  const root = document.documentElement;
  const dark = root.getAttribute('data-cover-fallback') || '/book-fallback.png';
  const light = root.getAttribute('data-cover-fallback-light') || '/book-fallback-light.png';
  return { dark, light };
}

function coverFallbackImageHtml() {
  const { dark, light } = coverFallbackPair();
  if (dark === light) {
    return `<img class="cover-fallback-image" draggable="false" src="${escapeHtml(dark)}" alt="">`;
  }
  return `<img class="cover-fallback-image cover-fallback-image--dark" draggable="false" src="${escapeHtml(dark)}" alt=""><img class="cover-fallback-image cover-fallback-image--light" draggable="false" src="${escapeHtml(light)}" alt="">`;
}

function syncCoverFallbackImages(dark, light) {
  const root = document.documentElement;
  root.setAttribute('data-cover-fallback', dark);
  root.setAttribute('data-cover-fallback-light', light);
  const html = coverFallbackImageHtml();
  document.querySelectorAll('.cover-fallback').forEach((plate) => {
    plate.querySelectorAll('.cover-fallback-image').forEach((img) => img.remove());
    const overlay = plate.querySelector('.cover-fallback-overlay');
    if (overlay) overlay.insertAdjacentHTML('beforebegin', html);
    else plate.insertAdjacentHTML('afterbegin', html);
  });
}

function heroCoverWashValue(book) {
  const url = String(apiBookPath(book?.id, 'cover-thumb') || '').replace(/"/g, '%22');
  return url ? `url('${url}')` : 'none';
}

function renderHeroCoverWashHtml(book) {
  return `<div class="hero-cover-wash" style="--hero-cover:${heroCoverWashValue(book)}" aria-hidden="true"></div>`;
}

function renderHeroSlideInnerHtml(book, { eager = false, heading = 'h1', showKicker = false } = {}) {
  const readLabel = pageReadLabel(book, 'home.heroReadBook');
  const title = escapeHtml(book.title || '');
  const progress = Math.max(0, Math.min(100, Math.round(Number(book.readProgress) || 0)));
  const coverSrc = apiBookPath(book.id, 'cover-thumb');
  const coverRating = renderCoverRatingBadgeHtml(book.libRate);
  const headingTag = heading === 'h1' ? 'h1' : 'h2';
  const kicker = showKicker
    ? `<div class="hero-card-kicker">${escapeHtml(uiT('home.heroKicker'))}</div>`
    : '';
  return `
    <div class="hero-card-cover-side book-3d"><div class="book-3d-body">
      <a class="hero-cover-link cover" href="${bookPagePath(book.id)}">
        <img class="cover-image hero-cover-image" loading="${eager ? 'eager' : 'lazy'}" decoding="async" draggable="false" data-img-loaded-class="is-loaded" src="${coverSrc}" data-cover-src="${coverSrc}" alt="${escapeHtml(uiCoverAlt(book))}">
        <span class="cover-fallback hero-cover-fallback" hidden>
          ${coverFallbackImageHtml()}
          <span class="cover-fallback-overlay"></span>
          <span class="cover-fallback-copy"><span class="cover-fallback-title">${title}</span><span class="cover-fallback-author">${escapeHtml(uiFormatAuthorsLabel(book.authorsList, book.authors) || uiT('book.authorUnknown'))}</span></span>
        </span>
        ${coverRating}
      </a>
    </div></div>
    <div class="hero-card-info-side">
      ${kicker}
      <${headingTag} class="hero-card-title">${title}</${headingTag}>
      <div class="hero-card-author">${book.authors ? uiRenderAuthorLinks(book.authorsList, book.authors, `hero-a-${safeDomIdPart(book.id)}`) : escapeHtml(uiT('book.authorUnknown'))}</div>
      <p class="hero-card-annotation" data-hero-annotation hidden></p>
      <div class="hero-card-progress">
        <div class="hero-card-progress-bar" role="progressbar" aria-label="${escapeHtml(uiTp('home.heroProgress', { pct: progress }))}" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100"><div class="hero-card-progress-fill" style="width:${progress}%"></div></div>
        <span class="hero-card-progress-label">${escapeHtml(uiTp('home.heroProgress', { pct: progress }))}</span>
      </div>
      <div class="hero-card-actions">
        ${readLabel ? `<a class="button button-primary hero-read-btn" href="${readPagePath(book.id)}">${READ_BOOK_ICON_SVG}${escapeHtml(readLabel)}</a>` : ''}
        <a class="button button-secondary hero-about-btn" href="${bookPagePath(book.id)}">${escapeHtml(uiT('home.heroAboutBook'))}</a>
      </div>
    </div>`;
}

function renderPremiumHeroCarouselHtml(books, total) {
  if (!books.length) return '';
  const multi = books.length > 1;
  const slides = `
    <article class="hero-carousel-slide" data-hero-slide>
      ${renderHeroSlideInnerHtml(books[0], { eager: true, heading: 'h2' })}
    </article>`;
  const dots = multi ? books.map((_, index) => `
    <button type="button" class="hero-carousel-dot${index === 0 ? ' is-active' : ''}" data-hero-dot="${index}" aria-label="${escapeHtml(uiTp('home.heroGoTo', { n: index + 1 }))}" ${index === 0 ? 'aria-current="true"' : ''}></button>`).join('') : '';
  const more = total > books.length
    ? `<a class="hero-carousel-all" href="/library/continue">${escapeHtml(uiT('home.showAll'))}</a>`
    : '';
  // One book uses the same markup as the carousel (cover, hover, layout), just without dots and counter.
  return `<section class="premium-hero-card hero-carousel" data-hero-carousel${multi ? ' aria-roledescription="carousel"' : ''} aria-label="${escapeHtml(uiT('home.shelfContinue'))}">
    ${renderHeroCoverWashHtml(books[0])}
    <div class="hero-carousel-head">
      <div class="hero-card-kicker">${escapeHtml(uiT('home.heroKicker'))}</div>
      ${multi ? `<p class="hero-carousel-status" data-hero-status aria-live="polite">${escapeHtml(uiTp('home.heroSlide', { current: 1, total: books.length }))}</p>` : ''}
      ${more}
    </div>
    <div class="hero-carousel-viewport" data-hero-viewport tabindex="0">
      <div class="hero-carousel-track" data-hero-track>${slides}</div>
    </div>
    ${multi ? `<div class="hero-carousel-dots" data-hero-dots>${dots}</div>` : ''}
  </section>`;
}

function formatHeroAnnotationText(raw, isHtml) {
  let text = String(raw || '').trim();
  if (!text) return '';
  if (isHtml) {
    const el = document.createElement('div');
    el.innerHTML = text;
    text = el.textContent || '';
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > 320) text = `${text.slice(0, 317)}…`;
  return text;
}

const heroAnnotationCache = new Map();

function paintHeroAnnotation(slot, text) {
  if (!slot?.isConnected || !text) return;
  slot.textContent = text;
  slot.hidden = false;
}

function applyHeroBookAnnotation(book, root = document) {
  const slot = root.querySelector('[data-hero-annotation]');
  if (!slot || !book) return;
  if (heroAnnotationCache.has(book.id)) {
    paintHeroAnnotation(slot, heroAnnotationCache.get(book.id));
    return;
  }
  const text = formatHeroAnnotationText(book.annotation, book.annotationIsHtml);
  if (text) {
    heroAnnotationCache.set(book.id, text);
    paintHeroAnnotation(slot, text);
    return;
  }
  const existing = !slot.hidden ? String(slot.textContent || '').trim() : '';
  if (existing && String(root.closest?.('[data-hero-book-id]')?.dataset?.heroBookId || '') === String(book.id)) {
    heroAnnotationCache.set(book.id, existing);
    return;
  }
  void fetchHeroBookAnnotation(book.id, slot);
}

function warmHeroAnnotation(book) {
  if (!book || heroAnnotationCache.has(book.id) || book.annotation) return;
  void fetchHeroBookAnnotation(book.id, null);
}

async function fetchHeroBookAnnotation(bookId, slotEl) {
  if (!bookId) return;
  if (heroAnnotationCache.has(bookId)) {
    paintHeroAnnotation(slotEl, heroAnnotationCache.get(bookId));
    return;
  }
  try {
    const r = await fetch(apiBookPath(bookId, 'details'), { credentials: 'same-origin' });
    if (!r.ok) return;
    const data = await r.json();
    const text = formatHeroAnnotationText(data.annotation, data.annotationIsHtml);
    heroAnnotationCache.set(bookId, text);
    paintHeroAnnotation(slotEl, text);
  } catch { /* ignore */ }
}

function initHeroCarousel(root, books) {
  const slide = root.querySelector('[data-hero-slide]');
  const dots = [...root.querySelectorAll('[data-hero-dot]')];
  const status = root.querySelector('[data-hero-status]');
  const viewport = root.querySelector('[data-hero-viewport]');
  if (!slide || books.length < 2) {
    applyHeroBookAnnotation(books[0], root);
    return;
  }
  let index = 0;
  let pending = null;
  let fading = false;
  let swapTimer = 0;
  let pointerStartX = 0;
  let pointerDelta = 0;
  let pointerActive = false;
  let timer = 0;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const stopAuto = () => {
    if (timer) {
      clearInterval(timer);
      timer = 0;
    }
  };
  const startAuto = () => {
    if (reduceMotion || document.hidden || root.matches(':hover, :focus-within')) return;
    stopAuto();
    timer = window.setInterval(() => go(index + 1, { fromAuto: true }), HOME_ROTATE_MS);
  };

  const show = (nextIndex) => {
    index = nextIndex;
    slide.innerHTML = renderHeroSlideInnerHtml(books[index], { eager: true, heading: 'h2' });
    attachCoverErrorFallback(slide);
    dots.forEach((dot, i) => {
      const on = i === index;
      dot.classList.toggle('is-active', on);
      if (on) dot.setAttribute('aria-current', 'true');
      else dot.removeAttribute('aria-current');
    });
    if (status) status.textContent = uiTp('home.heroSlide', { current: index + 1, total: books.length });
    const wash = root.querySelector('.hero-cover-wash');
    if (wash) wash.style.setProperty('--hero-cover', heroCoverWashValue(books[index]));
    applyHeroBookAnnotation(books[index], slide);
    warmHeroAnnotation(books[(index + 1) % books.length]);
    root.classList.remove('is-hero-swapping');
  };

  const commit = () => {
    fading = false;
    swapTimer = 0;
    const target = pending;
    pending = null;
    if (target == null || target === index) {
      root.classList.remove('is-hero-swapping');
      return;
    }
    show(target);
  };

  const go = (next, { fromAuto = false } = {}) => {
    const count = books.length;
    const target = ((next % count) + count) % count;
    if (!fromAuto) {
      stopAuto();
      startAuto();
    }
    if (target === index && !fading) return;
    pending = target;
    if (reduceMotion) {
      commit();
      return;
    }
    if (fading) return;
    fading = true;
    root.classList.add('is-hero-swapping');
    swapTimer = window.setTimeout(commit, HOME_QUOTE_FADE_MS);
  };

  dots.forEach((dot) => {
    dot.addEventListener('click', () => go(Number(dot.dataset.heroDot) || 0));
  });
  viewport?.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      go(index - 1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      go(index + 1);
    }
  });
  viewport?.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    pointerActive = true;
    pointerStartX = event.clientX;
    pointerDelta = 0;
    stopAuto();
  });
  viewport?.addEventListener('pointerup', (event) => {
    if (!pointerActive) return;
    pointerActive = false;
    pointerDelta = event.clientX - pointerStartX;
    if (pointerDelta > 48) go(index - 1);
    else if (pointerDelta < -48) go(index + 1);
    else startAuto();
  });
  viewport?.addEventListener('pointercancel', () => {
    pointerActive = false;
    startAuto();
  });
  root.addEventListener('mouseenter', stopAuto);
  root.addEventListener('mouseleave', startAuto);
  root.addEventListener('focusin', stopAuto);
  root.addEventListener('focusout', (event) => {
    if (!root.contains(event.relatedTarget)) startAuto();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopAuto();
    else startAuto();
  });
  window.addEventListener('pagehide', () => {
    stopAuto();
    if (swapTimer) clearTimeout(swapTimer);
  });
  applyHeroBookAnnotation(books[0], slide);
  warmHeroAnnotation(books[1]);
  startAuto();
}

function safeDomIdPart(value) {
  const s = String(value ?? '').trim().replace(/\s+/g, '_');
  const t = s.replace(/[^a-zA-Z0-9_-]/g, '_');
  return t || 'field';
}

(() => {
  // Dictionary comes from the cached /i18n/<locale>.js (window.__UI_I18N__); the inline JSON is a fallback.
  if (window.__UI_I18N__ && window.__UI_I18N__.strings) {
    window.__I18N = window.__UI_I18N__;
    return;
  }
  const el = document.getElementById('ui-i18n-json');
  try {
    window.__I18N = el && el.textContent ? JSON.parse(el.textContent) : { locale: 'ru', strings: {} };
  } catch {
    window.__I18N = { locale: 'ru', strings: {} };
  }
})();

function getUiLocale() {
  return window.__I18N?.locale === 'en' ? 'en' : 'ru';
}

function uiT(key) {
  const s = window.__I18N?.strings;
  if (!s || !Object.prototype.hasOwnProperty.call(s, key)) return key;
  const v = s[key];
  if (v === undefined || v === null) return key;
  return v;
}

function uiTp(key, vars = {}) {
  let str = uiT(key);
  for (const [k, v] of Object.entries(vars)) {
    str = str.split(`{{${k}}}`).join(String(v));
  }
  return str;
}

function formatIndexArchiveLine(status) {
  const stage = status?.currentStage;
  if (stage?.key) {
    const params = { ...(stage.params || {}) };
    if (params.labelKey) {
      params.label = uiT(String(params.labelKey));
      delete params.labelKey;
    }
    if (params.phaseKey) {
      params.phase = uiT(String(params.phaseKey));
      delete params.phaseKey;
    }
    return uiTp(stage.key, params);
  }
  return status?.currentArchive ? String(status.currentArchive) : '';
}

function uiPlural(type, n) {
  const lang = getUiLocale();
  const v = Math.floor(Math.abs(Number(n) || 0));
  if (lang === 'en') {
    return uiT(`plural.${type}.${v === 1 ? 'one' : 'other'}`);
  }
  const m10 = v % 10;
  const m100 = v % 100;
  let suf;
  if (m100 >= 11 && m100 <= 14) suf = 'many';
  else if (m10 === 1) suf = 'one';
  else if (m10 >= 2 && m10 <= 4) suf = 'few';
  else suf = 'many';
  return uiT(`plural.${type}.${suf}`);
}

function uiCountLabel(type, n) {
  const v = Math.max(0, Math.floor(Number(n) || 0));
  const loc = getUiLocale() === 'en' ? 'en-US' : 'ru-RU';
  return `${v.toLocaleString(loc)} ${uiPlural(type, v)}`;
}

function formatClientInt(n) {
  const v = Math.max(0, Math.floor(Number(n) || 0));
  return v.toLocaleString(getUiLocale() === 'en' ? 'en-US' : 'ru-RU');
}

function getCsrfTokenFromPage() {
  const m = document.querySelector('meta[name="csrf-token"]');
  const t = m && m.getAttribute('content');
  return t && String(t).trim() ? String(t).trim() : '';
}

(() => {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function patchedFetch(input, init) {
    const opts = init === undefined ? {} : { ...init };
    const method = String(opts.method || 'GET').toUpperCase();
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      const token = getCsrfTokenFromPage();
      if (token) {
        const headers = new Headers(opts.headers);
        if (!headers.has('X-CSRF-Token')) {
          headers.set('X-CSRF-Token', token);
        }
        opts.headers = headers;
      }
    }
    return nativeFetch(input, opts);
  };
})();

function renderIndexStatsBlock(stats) {
  if (!stats || typeof stats !== 'object') {
    return '';
  }
  return `<div class="index-banner-stats">
    <span><strong>${uiCountLabel('book', stats.totalBooks)}</strong></span>
    <span><strong>${uiCountLabel('author', stats.totalAuthors)}</strong></span>
    <span><strong>${uiCountLabel('series', stats.totalSeries)}</strong></span>
  </div>`;
}

function syncProfilePageCounters() {
  const root = document.querySelector('[data-profile-page-stats]');
  if (!root) return;
  const reading = Math.max(0, parseInt(root.dataset.readingTotal, 10) || 0);
  const readerBm = Math.max(0, parseInt(root.dataset.readerBmTotal, 10) || 0);
  const readerNotes = Math.max(0, parseInt(root.dataset.readerNotesTotal, 10) || 0);

  const link = document.querySelector('[data-profile-reading-all-link]');
  if (link) {
    link.textContent = uiTp('profile.readingAll', { n: formatClientInt(reading), books: uiPlural('book', reading) });
    if (reading > 0) link.removeAttribute('hidden');
    else link.setAttribute('hidden', '');
  }

  // Счётчики могут встречаться в нескольких местах (плитка + заголовок секции).
  document.querySelectorAll('[data-profile-reading-count]').forEach((el) => { el.textContent = formatClientInt(reading); });
  document.querySelectorAll('[data-profile-reader-bm-count]').forEach((el) => { el.textContent = formatClientInt(readerBm); });
  document.querySelectorAll('[data-profile-reader-notes-count]').forEach((el) => { el.textContent = formatClientInt(readerNotes); });
}

function bumpProfileReadingTotal(delta) {
  const root = document.querySelector('[data-profile-page-stats]');
  if (!root) return;
  const next = Math.max(0, (parseInt(root.dataset.readingTotal, 10) || 0) + delta);
  root.dataset.readingTotal = String(next);
  syncProfilePageCounters();
}

function bumpProfileReaderBmTotal(delta) {
  const root = document.querySelector('[data-profile-page-stats]');
  if (!root) return;
  const next = Math.max(0, (parseInt(root.dataset.readerBmTotal, 10) || 0) + delta);
  root.dataset.readerBmTotal = String(next);
  syncProfilePageCounters();
}

async function loadBookPageReview() {
  const mount = document.querySelector('[data-book-review-mount]');
  if (!mount) return;
  const id = mount.dataset.bookReviewFor ? decodeURIComponent(mount.dataset.bookReviewFor).replace(/\uFFFD/g, '\0') : null;
  const heading = mount.dataset.reviewHeading || '';
  if (!id) {
    mount.remove();
    return;
  }
  try {
    const r = await fetch(`${apiBookPath(id, 'review')}`, { credentials: 'same-origin' });
    if (!r.ok) {
      mount.remove();
      return;
    }
    const data = await r.json();
    const html = typeof data.html === 'string' ? data.html.trim() : '';
    if (!html) {
      mount.remove();
      return;
    }
    const unifiedRoot = document.querySelector('[data-fantlab-root]');
    if (unifiedRoot && unifiedRoot.querySelector('[data-fantlab-tab="local"]')) {
      unifiedRoot._localReviewHtml = html;
      unifiedRoot.dispatchEvent(new CustomEvent('inpx-local-review-ready', { detail: { html } }));
      mount.remove();
      return;
    }
    const section = document.createElement('section');
    section.className = 'book-detail-side-block book-detail-review-block';
    const details = document.createElement('details');
    details.className = 'book-detail-disclosure book-detail-review-disclosure';
    const summary = document.createElement('summary');
    const titleSpan = document.createElement('span');
    titleSpan.className = 'book-detail-disclosure-title';
    titleSpan.textContent = heading;
    summary.appendChild(titleSpan);
    const bodyEl = document.createElement('div');
    bodyEl.className = 'book-detail-review';
    bodyEl.innerHTML = html;
    details.appendChild(summary);
    details.appendChild(bodyEl);
    section.appendChild(details);
    mount.replaceWith(section);
  } catch (e) {
    console.error(e);
    mount.remove();
  }
}

function initBookFantlab() {
  const root = document.querySelector('[data-fantlab-root]');
  if (!root) return;
  const bookId = root.dataset.fantlabFor ? decodeURIComponent(root.dataset.fantlabFor).replace(/\uFFFD/g, '\0') : '';
  const body = root.querySelector('[data-fantlab-body]');
  const topRatingEl = root.querySelector('[data-fantlab-top-rating]');
  const tabBtns = Array.from(root.querySelectorAll('[data-fantlab-tab]'));
  if (!bookId || !body || !tabBtns.length) return;

  const fantlabOn = root.dataset.fantlabEnabled === '1';
  const litresOn = root.dataset.litresEnabled === '1';
  const canLink = root.dataset.fantlabCanLink === '1';
  const localTabBtn = root.querySelector('[data-fantlab-tab="local"]');
  let localReviewHtml = typeof root._localReviewHtml === 'string' ? root._localReviewHtml : '';
  const sources = [];
  if (localReviewHtml) sources.push('local');
  if (fantlabOn) sources.push('fantlab');
  if (litresOn) sources.push('litres');
  if (!sources.length && !localTabBtn) return;

  function enableLocalTab(html) {
    if (!html || !localTabBtn) return;
    localReviewHtml = html;
    localTabBtn.hidden = false;
    if (!sources.includes('local')) sources.unshift('local');
  }
  if (localReviewHtml) enableLocalTab(localReviewHtml);
  root.addEventListener('inpx-local-review-ready', (e) => {
    const html = typeof e?.detail?.html === 'string' ? e.detail.html : '';
    enableLocalTab(html);
  });

  const makeSourceState = () => ({
    loaded: false,
    loading: false,
    status: 'idle', // 'idle' | 'loading' | 'error' | 'not_found' | 'candidates' | 'linked'
    errorMsg: '',
    sort: 'rating',
    requestedSort: 'rating',
    page: 1,
    hasMore: false,
    work: null,
    candidates: [],
    items: [],
    totalCount: null,
    retryRefresh: false,
    retryAuto: true
  });

  const sourceStates = {
    fantlab: makeSourceState(),
    litres: makeSourceState()
  };
  let activeSource = null; // null = collapsed

  function csrfHeaders(json = false) {
    const csrf = getCsrfTokenFromPage();
    const h = {};
    if (json) h['Content-Type'] = 'application/json';
    if (csrf) h['X-CSRF-Token'] = csrf;
    return h;
  }

  async function readReviewError(r) {
    let msg = uiT('book.fantlab.error');
    try {
      const err = await r.json();
      if (err && typeof err.error === 'string' && err.error) msg = err.error;
    } catch {}
    return msg;
  }

  function formatInt(n) {
    try {
      return Number(n || 0).toLocaleString(getUiLocale() === 'en' ? 'en-US' : 'ru-RU');
    } catch {
      return String(n || 0);
    }
  }

  function syncTabButtons() {
    root.classList.toggle('is-open', activeSource !== null);
    for (const btn of tabBtns) {
      const isAct = btn.dataset.fantlabTab === activeSource;
      btn.classList.toggle('is-active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
      btn.setAttribute('aria-expanded', isAct ? 'true' : 'false');
    }
  }

  function syncTopRating() {
    if (!topRatingEl) return;
    if (!activeSource || activeSource === 'local') {
      topRatingEl.innerHTML = '';
      return;
    }
    const st = sourceStates[activeSource];
    if (st.status !== 'linked' || !st.work) {
      topRatingEl.innerHTML = '';
      return;
    }
    const w = st.work;
    const scale = Number(w.ratingScale) || 10;
    const ratingVal = w.rating != null && Number.isFinite(Number(w.rating))
      ? (scale <= 5 ? Number(w.rating).toFixed(1) : Number(w.rating).toFixed(2))
      : null;
    const parts = [];
    if (ratingVal) {
      parts.push(`<span class="book-fantlab-rating" title="${escapeHtml(uiT('book.fantlab.ratingTitle'))}">★ ${escapeHtml(ratingVal)}/${scale}</span>`);
    }
    if (w.voters) {
      parts.push(`<span class="book-fantlab-voters muted">${escapeHtml(formatInt(w.voters))}</span>`);
    }
    topRatingEl.innerHTML = parts.join('<span class="book-fantlab-dot muted" aria-hidden="true">·</span>');
  }

  function renderReviewItem(item) {
    const scale = Number(item.markScale) || 10;
    const mark = item.mark != null && Number(item.mark) > 0
      ? `<span class="book-fantlab-review-mark">${escapeHtml(uiTp('book.fantlab.mark', { n: item.mark, scale }))}</span>`
      : '';
    const votes = item.votes != null && Number(item.votes) !== 0
      ? `<span class="book-fantlab-review-votes muted">${escapeHtml(uiTp('book.fantlab.votes', { n: item.votes }))}</span>`
      : '';
    const date = item.date ? `<span class="book-fantlab-review-date muted">${escapeHtml(item.date)}</span>` : '';
    return `<article class="book-fantlab-review">
      <header class="book-fantlab-review-head">
        <strong class="book-fantlab-review-author">${escapeHtml(item.userName || '')}</strong>
        ${date}
        ${mark}
        ${votes}
      </header>
      <div class="book-fantlab-review-text book-detail-annotation--html">${item.textHtml || ''}</div>
    </article>`;
  }

  function renderActiveSource() {
    syncTabButtons();
    syncTopRating();
    if (!activeSource) {
      body.hidden = true;
      return;
    }
    if (activeSource === 'local') {
      body.hidden = false;
      body.innerHTML = `<div class="book-fantlab-local-review book-detail-annotation--html">${localReviewHtml}</div>`;
      return;
    }
    const st = sourceStates[activeSource];
    let content = '';
    if (st.status === 'loading' || st.status === 'idle') {
      content = `<div class="book-fantlab-status muted">${escapeHtml(uiT('book.fantlab.loading'))}</div>`;
    } else if (st.status === 'error') {
      content = `<div class="book-fantlab-status book-fantlab-error"><span>${escapeHtml(st.errorMsg || uiT('book.fantlab.error'))}</span> <button type="button" class="button button-small" data-fantlab-retry>${escapeHtml(uiT('book.fantlab.retry'))}</button></div>`;
    } else if (st.status === 'not_found') {
      content = `<div class="book-fantlab-status muted">${escapeHtml(uiT('book.fantlab.notFound'))}</div>`;
    } else if (st.status === 'candidates') {
      const rows = (st.candidates || []).map((c) => {
        const meta = [c.author, c.type, c.year].filter(Boolean).join(' · ');
        const scale = Number(c.ratingScale) || 10;
        const ratingText = c.rating != null && Number.isFinite(Number(c.rating))
          ? `<span class="book-fantlab-cand-rating">★ ${escapeHtml(scale <= 5 ? Number(c.rating).toFixed(1) : Number(c.rating).toFixed(2))}/${scale}${c.voters ? ` (${escapeHtml(formatInt(c.voters))})` : ''}</span>`
          : '';
        const candidateMain = `
          <span class="book-fantlab-cand-main">
            <strong class="book-fantlab-cand-title">${escapeHtml(c.name || c.nameOrig || '')}</strong>
            ${c.nameOrig && c.nameOrig !== c.name ? `<span class="book-fantlab-cand-orig muted">${escapeHtml(c.nameOrig)}</span>` : ''}
            ${meta ? `<span class="book-fantlab-cand-meta muted">${escapeHtml(meta)}</span>` : ''}
          </span>
          ${ratingText}`;
        return canLink
          ? `<button type="button" class="book-fantlab-candidate" data-fantlab-pick="${escapeHtml(String(c.workId))}">${candidateMain}</button>`
          : `<div class="book-fantlab-candidate" style="cursor:default">${candidateMain}</div>`;
      }).join('');
      content = `<div class="book-fantlab-panel">
        <div class="book-fantlab-pick-title">${escapeHtml(uiT(canLink ? 'book.fantlab.pickTitle' : 'book.fantlab.pickTitleReadOnly'))}</div>
        <div class="book-fantlab-candidates">${rows}</div>
      </div>`;
    } else if (st.status === 'linked') {
      const w = st.work || {};
      const openLabel = activeSource === 'litres' ? uiT('book.fantlab.openOnLitres') : uiT('book.fantlab.openOnFantlab');
      const workTitle = [w.name, w.year ? `(${w.year})` : ''].filter(Boolean).join(' ');
      const workLink = w.url
        ? `<a class="book-fantlab-ext-link" href="${escapeHtml(w.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(openLabel)}">${escapeHtml(workTitle || openLabel)} ↗</a>`
        : workTitle
          ? `<span class="book-fantlab-work-title">${escapeHtml(workTitle)}</span>`
          : '';
      const countText = st.totalCount != null
        ? `<span class="book-fantlab-count muted">${escapeHtml(uiTp('book.fantlab.reviewsCount', { n: formatInt(st.totalCount) }))}</span>`
        : '';
      const listHtml = st.items.length
        ? st.items.map(renderReviewItem).join('')
        : `<div class="book-fantlab-status muted">${escapeHtml(uiT('book.fantlab.noReviews'))}</div>`;
      const loadMoreHtml = st.hasMore
        ? `<div class="book-fantlab-more-wrap"><button type="button" class="button button-small" data-fantlab-more>${escapeHtml(uiT('book.fantlab.loadMore'))}</button></div>`
        : '';
      content = `<div class="book-fantlab-panel">
        <div class="book-fantlab-subbar">
          <div class="book-fantlab-meta">
            ${workLink}
            ${countText}
          </div>
          <div class="book-fantlab-controls">
            <div class="book-fantlab-sort" role="group">
              <button type="button" class="book-fantlab-sort-btn${st.sort === 'rating' ? ' is-active' : ''}" data-fantlab-sort="rating">${escapeHtml(uiT('book.fantlab.sortRating'))}</button>
              <button type="button" class="book-fantlab-sort-btn${st.sort === 'date' ? ' is-active' : ''}" data-fantlab-sort="date">${escapeHtml(uiT('book.fantlab.sortDate'))}</button>
            </div>
            <button type="button" class="book-fantlab-action-btn" data-fantlab-refresh title="${escapeHtml(uiT('book.fantlab.refresh'))}">${escapeHtml(uiT('book.fantlab.refresh'))}</button>
            ${canLink ? `<button type="button" class="book-fantlab-action-btn" data-fantlab-unlink title="${escapeHtml(uiT('book.fantlab.changeWork'))}">${escapeHtml(uiT('book.fantlab.changeWork'))}</button>` : ''}
          </div>
        </div>
        <div class="book-fantlab-list" data-fantlab-list>${listHtml}</div>
        ${st.errorMsg ? `<div class="book-fantlab-status book-fantlab-error" role="alert" data-fantlab-more-error><span>${escapeHtml(st.errorMsg)}</span></div>` : ''}
        ${loadMoreHtml}
      </div>`;
    }
    body.hidden = false;
    body.innerHTML = content;
  }

  function applyPayload(src, data, append = false) {
    const st = sourceStates[src];
    if (!data || data.status === 'not_found') {
      st.status = 'not_found';
      st.loaded = true;
      st.work = null;
      st.items = [];
      st.candidates = [];
      st.hasMore = false;
      st.totalCount = null;
      st.errorMsg = '';
      if (src === activeSource) renderActiveSource();
      return;
    }
    if (data.status === 'candidates') {
      st.status = 'candidates';
      st.candidates = data.candidates || [];
      st.loaded = true;
      st.work = null;
      st.items = [];
      st.hasMore = false;
      st.totalCount = null;
      st.errorMsg = '';
      if (src === activeSource) renderActiveSource();
      return;
    }
    if (data.status === 'linked') {
      st.status = 'linked';
      st.loaded = true;
      st.work = data.work || st.work;
      const rev = data.reviews || {};
      st.page = Number(rev.page) || 1;
      st.hasMore = Boolean(rev.hasMore);
      st.totalCount = rev.totalCount == null ? null : Number(rev.totalCount);
      if (rev.sort === 'rating' || rev.sort === 'date') st.sort = rev.sort;
      st.errorMsg = '';
      const incoming = Array.isArray(rev.items) ? rev.items : [];
      if (append) {
        st.items = st.items.concat(incoming);
        if (src === activeSource) {
          const listEl = body.querySelector('[data-fantlab-list]');
          const moreWrap = body.querySelector('.book-fantlab-more-wrap');
          if (listEl) {
            listEl.insertAdjacentHTML('beforeend', incoming.map(renderReviewItem).join(''));
            const errEl = body.querySelector('[data-fantlab-more-error]');
            if (errEl) errEl.remove();
            if (moreWrap) {
              if (!st.hasMore) moreWrap.remove();
              else {
                const btn = moreWrap.querySelector('[data-fantlab-more]');
                if (btn) btn.disabled = false;
              }
            }
            return;
          }
          renderActiveSource();
        }
        return;
      }
      st.items = incoming;
      if (src === activeSource) renderActiveSource();
      return;
    }
    st.status = 'error';
    st.errorMsg = uiT('book.fantlab.error');
    if (src === activeSource) renderActiveSource();
  }

  async function fetchSource(src, { page = 1, sort = sourceStates[src].sort, refresh = 0, append = false, auto = true } = {}) {
    const st = sourceStates[src];
    if (st.loading) return;
    st.loading = true;
    st.errorMsg = '';
    const requestedSort = sort === 'date' ? 'date' : 'rating';
    let appendFailed = false;
    if (!append) {
      st.requestedSort = requestedSort;
      st.status = 'loading';
      st.retryRefresh = Boolean(refresh);
      st.retryAuto = auto !== false;
      if (src === activeSource) renderActiveSource();
    }
    try {
      const qs = new URLSearchParams({ page: String(page), sort: requestedSort, refresh: refresh ? '1' : '0' });
      if (auto === false) qs.set('auto', '0');
      const r = await fetch(`${apiBookPath(bookId, src)}?${qs.toString()}`, {
        credentials: 'same-origin',
        headers: csrfHeaders(false)
      });
      if (!r.ok) {
        st.errorMsg = await readReviewError(r);
        if (append) appendFailed = true;
        else st.status = 'error';
        return;
      }
      const data = await r.json();
      applyPayload(src, data, append);
    } catch {
      st.errorMsg = uiT('book.fantlab.error');
      if (append) appendFailed = true;
      else st.status = 'error';
    } finally {
      st.loading = false;
      if (src === activeSource && (append ? appendFailed : true)) renderActiveSource();
    }
  }

  async function linkWork(src, workId) {
    const st = sourceStates[src];
    if (st.loading || !canLink) return;
    st.loading = true;
    st.status = 'loading';
    st.errorMsg = '';
    st.retryRefresh = false;
    st.retryAuto = false;
    if (src === activeSource) renderActiveSource();
    try {
      const r = await fetch(apiBookPath(bookId, `${src}/link`), {
        method: 'POST',
        credentials: 'same-origin',
        headers: csrfHeaders(true),
        body: JSON.stringify({ workId: Number(workId), sort: st.sort })
      });
      if (!r.ok) {
        st.status = 'error';
        st.errorMsg = await readReviewError(r);
        return;
      }
      const data = await r.json();
      applyPayload(src, data, false);
    } catch {
      st.status = 'error';
      st.errorMsg = uiT('book.fantlab.error');
    } finally {
      st.loading = false;
      if (src === activeSource) renderActiveSource();
    }
  }

  async function unlinkWork(src) {
    const st = sourceStates[src];
    if (st.loading || !canLink) return;
    st.loading = true;
    st.status = 'loading';
    st.errorMsg = '';
    st.retryRefresh = false;
    st.retryAuto = false;
    let deleted = false;
    if (src === activeSource) renderActiveSource();
    try {
      const r = await fetch(apiBookPath(bookId, `${src}/link`), {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: csrfHeaders(false)
      });
      if (!r.ok) {
        st.status = 'error';
        st.errorMsg = await readReviewError(r);
        return;
      }
      st.status = 'idle';
      st.work = null;
      st.items = [];
      st.page = 1;
      st.hasMore = false;
      st.totalCount = null;
      st.candidates = [];
      st.loaded = false;
      deleted = true;
    } catch {
      st.status = 'error';
      st.errorMsg = uiT('book.fantlab.error');
    } finally {
      st.loading = false;
      if (src === activeSource && !deleted) renderActiveSource();
    }
    if (deleted) {
      await fetchSource(src, { page: 1, sort: st.sort, refresh: 0, append: false, auto: false });
    }
  }

  root.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-fantlab-tab]');
    if (tabBtn) {
      const nextSrc = tabBtn.dataset.fantlabTab;
      if (!nextSrc || !sources.includes(nextSrc)) return;
      if (activeSource === nextSrc) {
        activeSource = null;
        renderActiveSource();
        return;
      }
      activeSource = nextSrc;
      if (activeSource === 'local') {
        renderActiveSource();
        return;
      }
      const st = sourceStates[activeSource];
      if (!st.loaded && !st.loading) {
        fetchSource(activeSource, { page: 1, sort: st.sort, refresh: 0, append: false });
      } else {
        renderActiveSource();
      }
      return;
    }
    if (!activeSource) return;
    const src = activeSource;
    const st = sourceStates[src];
    if (st.loading) return;
    const pickBtn = e.target.closest('[data-fantlab-pick]');
    if (pickBtn) {
      if (canLink) linkWork(src, pickBtn.dataset.fantlabPick);
      return;
    }
    if (e.target.closest('[data-fantlab-retry]')) {
      fetchSource(src, {
        page: 1,
        sort: st.requestedSort || st.sort,
        refresh: st.retryRefresh ? 1 : 0,
        append: false,
        auto: st.retryAuto !== false
      });
      return;
    }
    if (e.target.closest('[data-fantlab-refresh]')) {
      fetchSource(src, { page: 1, sort: st.sort, refresh: 1, append: false });
      return;
    }
    if (e.target.closest('[data-fantlab-unlink]')) {
      if (canLink) unlinkWork(src);
      return;
    }
    const sortBtn = e.target.closest('[data-fantlab-sort]');
    if (sortBtn) {
      const nextSort = sortBtn.dataset.fantlabSort === 'date' ? 'date' : 'rating';
      if (nextSort !== st.sort) {
        fetchSource(src, { page: 1, sort: nextSort, refresh: 0, append: false });
      }
      return;
    }
    const moreBtn = e.target.closest('[data-fantlab-more]');
    if (moreBtn && st.hasMore && !st.loading) {
      moreBtn.disabled = true;
      fetchSource(src, { page: st.page + 1, sort: st.sort, refresh: 0, append: true });
    }
  });
}

/** Year + ISBN on the book page when the server rendered it without them (Flibusta, old cache rows). */
async function loadBookPagePublishInfo() {
  const mount = document.querySelector('[data-publish-info-for]');
  if (!mount) return;
  const id = decodeURIComponent(mount.dataset.publishInfoFor || '').replace(/\uFFFD/g, '\0');
  mount.removeAttribute('data-publish-info-for');
  if (!id) return;
  try {
    const r = await fetch(apiBookPath(id, 'publish-info'), { credentials: 'same-origin' });
    if (!r.ok) return;
    const data = await r.json();
    const bits = [];
    const year = Number(data?.publishYear) || 0;
    const isbn = typeof data?.isbn === 'string' ? data.isbn.trim() : '';
    if (year && !mount.querySelector('[data-publish-year]')) {
      const el = document.createElement('span');
      el.setAttribute('data-publish-year', '');
      el.title = mount.dataset.publishYearHint || '';
      el.textContent = String(year);
      bits.push(el);
    }
    if (isbn && !mount.querySelector('[data-publish-isbn]')) {
      const el = document.createElement('span');
      el.setAttribute('data-publish-isbn', '');
      el.textContent = `ISBN\u00a0${isbn}`;
      bits.push(el);
    }
    if (!bits.length) return;
    // After the format (or first), before the genres — same order as the server-rendered line.
    const anchor = [...mount.children].find((el) => el.tagName === 'A' && /\/facet\/genres\//.test(el.getAttribute('href') || ''));
    for (const el of bits) {
      const sep = document.createElement('span');
      sep.className = 'book-detail-sep';
      sep.textContent = '\u00b7';
      if (anchor) {
        anchor.before(el);
        anchor.before(sep);
      } else {
        if (mount.lastChild) mount.append(sep);
        mount.append(el);
      }
    }
  } catch (e) {
    console.error(e);
  }
}

function setCoverFallbackState(rootNode, showFallback) {
  const root = rootNode instanceof Element ? rootNode : null;
  if (!root) return;
  const cover = root.matches('.cover') ? root : root.querySelector('.cover');
  if (!cover) return;
  const fallback = cover.querySelector('.cover-fallback');
  if (showFallback) {
    cover.classList.add('cover-fallback-active');
    if (fallback) {
      fallback.hidden = false;
      fallback.setAttribute('aria-hidden', 'false');
    }
  } else {
    cover.classList.remove('cover-fallback-active');
    if (fallback) {
      fallback.hidden = true;
      fallback.setAttribute('aria-hidden', 'true');
    }
  }
}

const _coverFallbackPending = new Map(); // img -> { host, deadline }
let _coverFallbackTimer = 0;

function _scheduleCoverFallbackFlush() {
  if (_coverFallbackTimer) return;
  const now = performance.now();
  let nextDeadline = Infinity;
  for (const [, entry] of _coverFallbackPending) {
    nextDeadline = Math.min(nextDeadline, entry.deadline);
  }
  if (nextDeadline === Infinity) return;
  const delay = Math.max(0, nextDeadline - now);
  _coverFallbackTimer = window.setTimeout(_flushCoverFallbacks, delay);
}

function _flushCoverFallbacks() {
  _coverFallbackTimer = 0;
  const now = performance.now();
  for (const [img, entry] of _coverFallbackPending) {
    if (img.complete) {
      _coverFallbackPending.delete(img);
      if (img.naturalWidth > 0) img.classList.add('is-loaded');
      setCoverFallbackState(entry.host, !(img.naturalWidth > 0));
      continue;
    }
    if (now >= entry.deadline) {
      setCoverFallbackState(entry.host, true);
      _coverFallbackPending.delete(img);
    }
  }
  _scheduleCoverFallbackFlush();
}

/**
 * Book/series pages render the already-cached cover thumbnail first, then upgrade to the full cover
 * in the background. Without this the detail page asked for a different URL than the catalog and
 * showed the fallback plate until the server produced the full image.
 */
const fullCoverUpgrades = new WeakSet();

function upgradeBookCoverQuality(scope = document) {
  if (navigator.connection?.saveData) return;
  scope.querySelectorAll('img[data-full-cover-src]').forEach((img) => {
    if (fullCoverUpgrades.has(img)) return;
    fullCoverUpgrades.add(img);
    const full = img.getAttribute('data-full-cover-src');
    if (!full) return;
    const preload = new Image();
    preload.decoding = 'async';
    preload.onload = () => {
      if (!img.isConnected) return;
      const thumbnail = img.getAttribute('src');
      if (thumbnail && thumbnail !== full) {
        const restoreThumbnail = (event) => {
          if (img.getAttribute('src') !== full) return;
          event.stopImmediatePropagation();
          img.src = thumbnail;
        };
        img.addEventListener('error', restoreThumbnail, { capture: true, once: true });
        img.addEventListener('load', () => img.removeEventListener('error', restoreThumbnail, true), { once: true });
      }
      img.src = full;
      img.removeAttribute('data-full-cover-src');
    };
    preload.src = full;
  });
}

/** Декоративная обложка в разметке; при error /cover-thumb (404 без обложки) и при coverAvailable=false не подменяем заглушкой с API. */
function attachCoverErrorFallback(scope = document) {
  const root = scope && scope.querySelectorAll ? scope : document;
  const imgs = root.querySelectorAll('.cover .cover-image');
  let added = false;
  for (const img of imgs) {
    if (img.dataset.coverErrBound === '1') continue;
    img.dataset.coverErrBound = '1';
    const host = img.closest('.card, .book-detail-main, .cover');
    const removePending = () => { _coverFallbackPending.delete(img); };
    img.addEventListener('load', () => {
      removePending();
      img.classList.add('is-loaded');
      setCoverFallbackState(host, false);
    }, { once: true });
    img.addEventListener('error', () => {
      removePending();
      setCoverFallbackState(host, true);
    }, { once: true });
    if (img.complete) {
      removePending();
      if (img.naturalWidth > 0) img.classList.add('is-loaded');
      setCoverFallbackState(host, !(img.naturalWidth > 0));
    } else {
      _coverFallbackPending.set(img, { host, deadline: performance.now() + 2000 });
      added = true;
    }
  }
  if (added) _scheduleCoverFallbackFlush();
}

/**
 * Cover images already expose their availability through normal load/error
 * events. The old details-batch hydration also extracted annotations and opened
 * archives for every visible card, duplicating cover work and blocking small
 * NAS CPUs. Keep this compatibility hook as a no-op for existing callers.
 */
function loadCardDetails() {
  return Promise.resolve();
}

function getCurrentFavoritesView() {
  return document.querySelector('[data-favorites-view]')?.dataset.favoritesView || '';
}

function pulseUi(el, className = 'ui-feedback-pulse') {
  if (!el) return;
  el.classList.remove(className);
  // force reflow so repeated toggles restart the animation
  void el.offsetWidth;
  el.classList.add(className);
  window.setTimeout(() => el.classList.remove(className), 360);
}

function attachCatalogFilters() {
  const panel = document.querySelector('[data-catalog-filters]');
  if (!panel) return;
  const root = panel.closest('.catalog-page-intro') || panel;
  const list = root.querySelector('.catalog-genre-list');
  const search = root.querySelector('[data-catalog-genre-search]');

  const bindGenreSearch = () => {
    const options = [...root.querySelectorAll('.catalog-genre-option')];
    if (!search || !options.length) return;
    search.oninput = () => {
      const q = search.value.trim().toLowerCase();
      for (const opt of options) {
        const hay = String(opt.dataset.genreSearch || '');
        opt.hidden = Boolean(q) && !hay.includes(q);
      }
    };
  };
  bindGenreSearch();

  if (panel.getAttribute('data-catalog-genres-lazy') !== '1' || !list) return;
  const params = new URLSearchParams();
  const q = panel.getAttribute('data-genres-q') || '';
  if (q) params.set('q', q);
  const lang = panel.getAttribute('data-genres-lang') || '';
  const format = panel.getAttribute('data-genres-format') || '';
  const year = panel.getAttribute('data-genres-year') || '';
  const minRate = panel.getAttribute('data-genres-min-rate') || '';
  const hasSeries = panel.getAttribute('data-genres-has-series') || '';
  if (lang) params.set('lang', lang);
  if (format) params.set('format', format);
  if (year) params.set('year', year);
  if (minRate) params.set('minRate', minRate);
  if (hasSeries !== '') params.set('hasSeries', hasSeries);
  const selected = new Set(
    [...root.querySelectorAll('input[name="genre"]:checked')].map((el) => el.value)
  );
  fetch(`/api/search/genres?${params.toString()}`, { credentials: 'same-origin' })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const loading = list.querySelector('[data-catalog-genres-loading]');
      if (loading) loading.remove();
      const items = Array.isArray(data?.items) ? data.items : [];
      const formId = panel.id || 'catalog-filters';
      const html = items.map((g) => {
        const name = String(g.name || '');
        if (!name || selected.has(name)) return '';
        const label = String((document.documentElement.lang === 'en' && g.displayNameEn) || g.displayName || name);
        const count = Number.isFinite(Number(g.bookCount)) ? Math.max(0, Math.floor(Number(g.bookCount))) : null;
        const searchHay = `${name} ${label}`.toLowerCase();
        const countHtml = count != null
          ? `<span class="catalog-genre-count muted">${escapeHtml(String(count))}</span>`
          : '';
        return `<label class="catalog-genre-option" data-genre-search="${escapeHtml(searchHay)}"><input type="checkbox" name="genre" value="${escapeHtml(name)}" form="${escapeHtml(formId)}"><span class="catalog-genre-label">${escapeHtml(label)}</span>${countHtml}</label>`;
      }).join('');
      if (html) list.insertAdjacentHTML('beforeend', html);
      else if (!list.querySelector('.catalog-genre-option')) {
        list.insertAdjacentHTML('beforeend', `<span class="muted">${escapeHtml(uiT('browse.empty') || '—')}</span>`);
      }
      bindGenreSearch();
    })
    .catch(() => {
      const loading = list.querySelector('[data-catalog-genres-loading]');
      if (loading) loading.textContent = uiT('app.loadFailed') || '…';
    });
}

/* Three states like the Android app: light → dark → system. «System» = no saved preference,
   the page follows prefers-color-scheme (also live, while the tab is open). */
function attachThemeToggle() {
  const root = document.documentElement;
  const buttons = [...document.querySelectorAll('[data-theme-toggle]')];
  const setupTheme = document.getElementById('setup-theme');
  if (!buttons.length && !setupTheme) return;

  const NEXT = { light: 'dark', dark: 'system', system: 'light' };
  const LABEL = { light: 'app.themeLight', dark: 'app.themeDark', system: 'app.themeSystem' };

  const THEME_SUN_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>';
  const THEME_MOON_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
  const THEME_AUTO_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" stroke="none"/></svg>';
  const ICON = { light: THEME_SUN_SVG, dark: THEME_MOON_SVG, system: THEME_AUTO_SVG };

  const render = () => {
    const { themePreference: pref, theme } = root.dataset;
    if (setupTheme) setupTheme.value = pref;
    const current = pref === 'system' ? uiTp(LABEL.system, { theme: uiT(LABEL[theme]) }) : uiT(LABEL[pref]);
    const label = `${current}. ${uiT('app.themeToggleHint')}`;
    for (const button of document.querySelectorAll('[data-theme-toggle]')) {
      const labelNode = button.querySelector('[data-theme-toggle-label]');
      if (labelNode) {
        labelNode.innerHTML = ICON[pref];
      }
      button.dataset.themePreference = pref;
      button.setAttribute('aria-label', label);
      button.setAttribute('title', label);
    }
  };

  render();
  new MutationObserver(render).observe(root, {
    attributes: true, attributeFilter: ['data-theme', 'data-theme-preference']
  });
  setupTheme?.addEventListener('change', () => window.inpxSetTheme(setupTheme.value));
  for (const button of buttons) {
    button.addEventListener('click', () => window.inpxSetTheme(NEXT[root.dataset.themePreference]));
  }
}

const _downloadMenuCloseTimers = new WeakMap();
const _downloadMenuAll = new WeakSet();

function _closeAllDownloadMenus(except = null) {
  // WeakSet не итерируется, поэтому используем живую NodeList
  for (const menu of document.querySelectorAll('.download-menu')) {
    if (menu !== except) {
      const timerId = _downloadMenuCloseTimers.get(menu);
      if (timerId) {
        window.clearTimeout(timerId);
        _downloadMenuCloseTimers.delete(menu);
      }
      menu.removeAttribute('open');
    }
  }
}

// Cover menus stay flat and fit the viewport even with every conversion format enabled.
function fitCardDownloadMenu(menu) {
  if (!menu.closest('.card-cover-actions, .book-detail-shell .actions-primary')) return;
  const popover = menu.querySelector('.download-menu-popover');
  if (!popover) return;
  if (!menu.open) {
    delete menu.dataset.menuPlacement;
    popover.style.removeProperty('max-height');
    return;
  }
  const rect = menu.getBoundingClientRect();
  const bottomNav = document.querySelector('.bottom-nav')?.getBoundingClientRect();
  const viewportBottom = bottomNav?.height ? Math.min(window.innerHeight, bottomNav.top) : window.innerHeight;
  const topbar = document.querySelector('[data-topbar]')?.getBoundingClientRect();
  const above = Math.max(0, rect.top - Math.max(0, topbar?.bottom || 0) - 14);
  const below = Math.max(0, viewportBottom - rect.bottom - 14);
  const fitsBelow = popover.scrollHeight + 2 <= below;
  const opensAbove = menu.closest('.card-cover-actions')
    ? popover.scrollHeight + 2 <= above || above >= below
    : !fitsBelow && above > below;
  menu.dataset.menuPlacement = opensAbove ? 'above' : 'below';
  popover.style.maxHeight = `${Math.floor(opensAbove ? above : below)}px`;
}

function attachDownloadMenus(scope = document) {
  const menus = [...scope.querySelectorAll('.download-menu')];
  if (!menus.length) {
    return;
  }

  for (const menu of menus) {
    if (_downloadMenuAll.has(menu)) continue;
    _downloadMenuAll.add(menu);

    const cancelScheduledClose = () => {
      const timerId = _downloadMenuCloseTimers.get(menu);
      if (timerId) {
        window.clearTimeout(timerId);
        _downloadMenuCloseTimers.delete(menu);
      }
    };

    const scheduleClose = () => {
      cancelScheduledClose();
      const timerId = window.setTimeout(() => {
        menu.removeAttribute('open');
        _downloadMenuCloseTimers.delete(menu);
      }, 180);
      _downloadMenuCloseTimers.set(menu, timerId);
    };

    menu.addEventListener('toggle', () => {
      fitCardDownloadMenu(menu);
      if (menu.open) {
        cancelScheduledClose();
        _closeAllDownloadMenus(menu);
      }
    });

    menu.addEventListener('mouseenter', cancelScheduledClose);
    menu.addEventListener('mouseleave', scheduleClose);

    if (menu.hasAttribute('data-scope-download') && menu.dataset.scopePerBookBound !== '1') {
      menu.dataset.scopePerBookBound = '1';
      const box = menu.querySelector('[data-scope-per-book-zip]');
      const sync = () => {
        const on = Boolean(box?.checked);
        for (const link of menu.querySelectorAll('[data-scope-download-format]')) {
          const href = link.getAttribute('href');
          if (!href) continue;
          const url = new URL(href, window.location.origin);
          if (on) url.searchParams.set('perBookZip', '1');
          else url.searchParams.delete('perBookZip');
          link.setAttribute('href', `${url.pathname}${url.search}`);
        }
      };
      box?.addEventListener('change', sync);
      box?.addEventListener('click', (e) => e.stopPropagation());
    }
  }

  if (!attachDownloadMenus._globalBound) {
    attachDownloadMenus._globalBound = true;
    const fitOpenMenus = () => {
      for (const menu of document.querySelectorAll('.card-cover-actions .download-menu[open], .book-detail-shell .actions-primary .download-menu[open]')) {
        fitCardDownloadMenu(menu);
      }
    };
    window.addEventListener('resize', fitOpenMenus);
    window.addEventListener('scroll', fitOpenMenus, { passive: true });
    document.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        _closeAllDownloadMenus();
        return;
      }
      const insideMenu = target.closest('.download-menu');
      if (!insideMenu) {
        _closeAllDownloadMenus();
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        _closeAllDownloadMenus();
      }
    });
  }
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

function computeIndexTimeInfo(startedAt, processed, total) {
  if (!startedAt) return { elapsed: '', eta: '' };
  const start = new Date(startedAt).getTime();
  if (!start || isNaN(start)) return { elapsed: '', eta: '' };
  const elapsedMs = Date.now() - start;
  const elapsedSec = elapsedMs / 1000;
  const elapsed = formatDuration(elapsedSec);
  let eta = '';
  if (processed > 0 && total > 0 && processed < total) {
    const rate = elapsedSec / processed;
    const remaining = (total - processed) * rate;
    eta = formatDuration(remaining);
  }
  return { elapsed, eta };
}

/** Full-page spinner overlay for traditional form submissions and long operations */
function showPageSpinner() {
  // no-op: replaced by inline button feedback and progress banner
}

const TOAST_MAX_VISIBLE = 3;

function showToast(message, tone = 'info', opts = {}) {
  let host = document.querySelector('[data-toast-host]');
  if (!host) {
    host = document.createElement('div');
    host.dataset.toastHost = 'true';
    host.className = 'toast-host';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    host.setAttribute('aria-atomic', 'true');
    document.body.appendChild(host);
  }

  const existing = [...host.children];
  if (existing.length >= TOAST_MAX_VISIBLE) {
    for (let i = 0; i <= existing.length - TOAST_MAX_VISIBLE; i++) {
      existing[i].remove();
    }
  }

  const toast = document.createElement('div');
  toast.className = `toast toast-${tone}`;
  toast.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  if (opts.spinner) {
    const sp = document.createElement('span');
    sp.className = 'toast-spinner';
    toast.appendChild(sp);
  }
  const span = document.createElement('span');
  span.textContent = message;
  toast.appendChild(span);

  if (opts.actionLabel && opts.onAction) {
    const btn = document.createElement('button');
    btn.className = 'toast-action';
    btn.textContent = opts.actionLabel;
    btn.addEventListener('click', () => { opts.onAction(); dismiss(); });
    toast.appendChild(btn);
  }

  host.appendChild(toast);
  const duration = opts.duration || 2200;
  let timer;
  const dismiss = () => {
    clearTimeout(timer);
    toast.classList.add('toast-hide');
    window.setTimeout(() => toast.remove(), 220);
  };
  timer = window.setTimeout(dismiss, duration);
  return { dismiss };
}

async function handleAuthRequired(response) {
  if (response.status !== 401) {
    return false;
  }
  showToast(uiT('app.loginForPersonal'), 'info');
  window.setTimeout(() => {
    window.location.href = '/login';
  }, 900);
  return true;
}

/** Кнопка «Убрать» в сетке /favorites?view=books — книга уже в избранном, нужен confirm и своя подпись. */
function isFavoriteBookListRemoveButton(button) {
  return button.classList.contains('card-remove-favorite-action');
}

/** Кнопки автор/серия в таблице на /favorites — всегда снятие с избранного. */
function isFavoriteEntityListButton(button) {
  return Boolean(button.closest('.favorites-list'));
}

function setBookActionCaption(button, label) {
  if (!button.classList.contains('book-detail-icon-action')) {
    button.textContent = label;
    return;
  }
  button.setAttribute('aria-label', label);
  button.title = label;
  if (button.hasAttribute('aria-pressed')) {
    const on = button.classList.contains('is-active') || button.dataset.activeFavorite === 'true';
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}

function syncBookBookmarkButtonUi(button, bookmarked) {
  button.classList.toggle('is-active', Boolean(bookmarked));
  if (bookmarked) {
    button.dataset.activeFavorite = 'true';
  } else {
    delete button.dataset.activeFavorite;
  }
  if (isFavoriteBookListRemoveButton(button)) {
    button.textContent = uiT('book.remove');
  } else {
    setBookActionCaption(button, bookmarked ? uiT('book.inFavorite') : uiT('book.addFavorite'));
  }
}

function syncAuthorSeriesFavoriteButtonUi(button, favorite) {
  if (isFavoriteEntityListButton(button)) {
    if (!button.classList.contains('account-list-remove')) {
      button.textContent = uiT('profile.removeTitle');
    }
  }
  button.classList.toggle('is-active', Boolean(favorite));
  if (favorite) {
    button.dataset.activeFavorite = 'true';
  } else {
    delete button.dataset.activeFavorite;
  }
  if (!isFavoriteEntityListButton(button)) {
    setBookActionCaption(button, favorite ? uiT('book.inFavorite') : uiT('book.addFavorite'));
  }
}

async function postReadToggle(bookId) {
  const csrfMeta = document.querySelector('meta[name="csrf-token"]');
  const headers = {};
  if (csrfMeta) headers['x-csrf-token'] = csrfMeta.content;
  const response = await fetch(apiReadPath(bookId), {
    method: 'POST', credentials: 'same-origin', headers
  });
  if (await handleAuthRequired(response)) return null;
  if (!response.ok) return null;
  return response.json();
}

function showReadToggleToast(bookId, read, syncButtons = []) {
  const message = read ? uiT('book.markReadUndo') : uiT('book.unmarkReadUndo');
  showToast(message, 'success', {
    actionLabel: uiT('app.undo'),
    duration: 5000,
    onAction: () => {
      void (async () => {
        const payload = await postReadToggle(bookId);
        if (!payload) return;
        toggleReadBadgesForBook(bookId, Boolean(payload.read));
        for (const btn of syncButtons) {
          if (!btn?.isConnected) continue;
          btn.classList.toggle('is-active', Boolean(payload.read));
          setBookActionCaption(btn, payload.read ? uiT('book.markedRead') : uiT('book.markRead'));
        }
        pulseReadProgressForBook(bookId);
      })();
    }
  });
}

function pulseReadProgressForBook(bookId) {
  const cards = typeof findCardsByBookId === 'function' ? findCardsByBookId(bookId) : [];
  for (const card of cards) {
    const bar = card.querySelector('.card-read-progress');
    if (bar) pulseUi(bar, 'progress-pulse');
  }
}

function attachReadBookActions() {
  document.querySelectorAll('[data-read-button]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const bookId = typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(btn) : (btn.dataset.readButton ? decodeURIComponent(btn.dataset.readButton).replace(/\uFFFD/g, '\0') : null);
      try {
        const payload = await postReadToggle(bookId);
        if (!payload) return;
        const read = Boolean(payload.read);
        btn.classList.toggle('is-active', read);
        setBookActionCaption(btn, read ? uiT('book.markedRead') : uiT('book.markRead'));
        // The server drops a read book from «Хочу прочитать».
        if (read) {
          document.querySelectorAll('[data-want-button].is-active').forEach((w) => {
            w.classList.remove('is-active');
            setBookActionCaption(w, uiT('book.addWant'));
          });
        }
        pulseUi(btn);
        toggleReadBadgesForBook(bookId, read);
        pulseReadProgressForBook(bookId);
        showReadToggleToast(bookId, read, [btn]);
      } catch (err) { console.error('Read toggle error', err); }
    });
  });
}

function setCoverReadBadge(cover, isRead) {
  if (!cover) return;
  const existing = cover.querySelector('.read-badge');
  if (isRead && !existing) {
    const span = document.createElement('span');
    span.className = 'read-badge';
    span.setAttribute('role', 'img');
    span.setAttribute('aria-label', uiT('book.markedRead'));
    cover.appendChild(span);
  } else if (!isRead && existing) {
    existing.remove();
  }
}

function toggleReadBadgesForBook(bookId, isRead) {
  const set = getReadBookIdSet();
  if (isRead) set.add(bookId); else set.delete(bookId);
  const cards = typeof findCardsByBookId === 'function' ? findCardsByBookId(bookId) : [...document.querySelectorAll(`.card[data-book-id="${CSS.escape(bookId)}"]`)];
  cards.forEach((card) => setCoverReadBadge(card.querySelector('.cover'), isRead));
  const detail = document.querySelector('.book-detail-cover');
  if (detail && typeof resolveBookIdFromElement === 'function' && resolveBookIdFromElement(detail) === bookId) {
    setCoverReadBadge(detail.querySelector('.cover'), isRead);
  }
}

function attachCoverLongPress() {
  const LONG_PRESS_MS = 500;
  let timer = null;
  // `fired` is true between the long-press firing and touchend/mouseup.
  // `swallowNextClick` is true only briefly to swallow the synthetic click
  // that may follow touchend (so the cover link doesn't navigate).
  let fired = false;
  let swallowNextClick = false;
  let swallowTimer = null;
  let startX = 0, startY = 0;

  function getCardBookId(el) {
    const card = el.closest('.card[data-book-id-ref], .card[data-book-id]');
    if (!card) return null;
    return typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(card) : card.dataset.bookId;
  }

  function cancel() {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  function armSwallowClick() {
    swallowNextClick = true;
    if (swallowTimer) clearTimeout(swallowTimer);
    // Failsafe: Android Chrome may not synthesize a click after preventDefault
    // on touchend. Without this, swallowNextClick would stick and break the page.
    swallowTimer = setTimeout(() => { swallowNextClick = false; swallowTimer = null; }, 700);
  }

  async function toggleRead(bookId, cover) {
    fired = true;
    try {
      const payload = await postReadToggle(bookId);
      if (!payload) return;
      const read = Boolean(payload.read);
      toggleReadBadgesForBook(bookId, read);
      pulseReadProgressForBook(bookId);
      const buttons = [...document.querySelectorAll('[data-read-button]')].filter((btn) => {
        const id = typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(btn) : null;
        return id === bookId;
      });
      for (const btn of buttons) {
        btn.classList.toggle('is-active', read);
        setBookActionCaption(btn, read ? uiT('book.markedRead') : uiT('book.markRead'));
      }
      showReadToggleToast(bookId, read, buttons);
    } catch (err) { console.error('Long-press read toggle error', err); }
  }

  function onStart(e) {
    const cover = e.target.closest('.cover[data-role="cover"]');
    if (!cover) return;
    const bookId = getCardBookId(cover);
    if (!bookId) return;
    fired = false;
    const point = e.touches ? e.touches[0] : e;
    startX = point.clientX;
    startY = point.clientY;
    timer = setTimeout(() => {
      timer = null;
      // Visual feedback — guaranteed even when the OS swallows our vibration request.
      cover.classList.remove('cover-longpress-flash');
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          cover.classList.add('cover-longpress-flash');
        });
      });
      cover.addEventListener('animationend', () => cover.classList.remove('cover-longpress-flash'), { once: true });
      // Haptic feedback (best-effort). Android often drops short single-shots; a pattern
      // increases the chance of being delivered, but it remains best-effort by spec.
      try { navigator.vibrate && navigator.vibrate([40, 30, 40]); } catch (_) { /* ignore */ }
      toggleRead(bookId, cover);
    }, LONG_PRESS_MS);
  }

  function onMove(e) {
    if (!timer) return;
    const point = e.touches ? e.touches[0] : e;
    if (Math.abs(point.clientX - startX) > 10 || Math.abs(point.clientY - startY) > 10) cancel();
  }

  function onEnd(e) {
    cancel();
    if (fired) {
      e.preventDefault();
      e.stopPropagation();
      armSwallowClick();
      fired = false; // CRITICAL: never leave `fired` stuck true; otherwise every
                     // subsequent touchend on the page would be eaten until reload.
    }
  }

  document.addEventListener('mousedown', onStart);
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onEnd);
  document.addEventListener('touchstart', onStart, { passive: true });
  document.addEventListener('touchmove', onMove, { passive: true });
  document.addEventListener('touchend', onEnd);
  document.addEventListener('touchcancel', () => { cancel(); fired = false; });
  // prevent navigation immediately after long-press
  document.addEventListener('click', (e) => {
    if (swallowNextClick) {
      e.preventDefault();
      e.stopPropagation();
      swallowNextClick = false;
      if (swallowTimer) { clearTimeout(swallowTimer); swallowTimer = null; }
    }
  }, true);
  // Suppress the native context menu on book covers — on mobile (Android Chrome) it
  // pops on long-press before our 500ms timer fires, hijacking the "mark as read" UX.
  document.addEventListener('contextmenu', (e) => {
    if (e.target.closest('.cover[data-role="cover"]')) e.preventDefault();
  });
}

function attachSeriesLongPress() {
  const LONG_PRESS_MS = 500;
  let timer = null;
  let fired = false;
  let swallowNextClick = false;
  let swallowTimer = null;
  let startX = 0, startY = 0;

  function cancel() {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  function armSwallowClick() {
    swallowNextClick = true;
    if (swallowTimer) clearTimeout(swallowTimer);
    swallowTimer = setTimeout(() => { swallowNextClick = false; swallowTimer = null; }, 700);
  }

  async function toggleSeriesRead(seriesName, row) {
    fired = true;
    try {
      const csrfMeta = document.querySelector('meta[name="csrf-token"]');
      const headers = { 'Content-Type': 'application/json' };
      if (csrfMeta) headers['x-csrf-token'] = csrfMeta.content;
      const response = await fetch('/api/read/batch', {
        method: 'POST', credentials: 'same-origin', headers,
        body: JSON.stringify({ facet: 'series', value: seriesName })
      });
      if (await handleAuthRequired(response)) return;
      if (!response.ok) return;
      const data = await response.json();
      const badge = row.querySelector('.read-series-badge');
      if (data.action === 'removed') {
        if (badge) badge.remove();
        showToast(uiTp('facet.seriesReadRemoved', { n: data.removed }), 'success');
      } else {
        if (!badge) {
          const span = document.createElement('span');
          span.className = 'read-series-badge';
          span.innerHTML = READ_BADGE_SVG;
          const div = row.querySelector('div[style*="flex"]') || row.querySelector('div');
          if (div) div.appendChild(span);
        }
        if (data.added > 0) showToast(uiTp('facet.seriesReadAdded', { n: data.added }), 'success');
        else showToast(uiT('facet.seriesAlreadyRead'), 'info');
      }
    } catch (err) { console.error('Series long-press error', err); }
  }

  function onStart(e) {
    const row = e.target.closest('.table-row-link');
    if (!row) return;
    const href = row.getAttribute('href') || '';
    if (!href.includes('/facet/series/')) return;
    fired = false;
    const point = e.touches ? e.touches[0] : e;
    startX = point.clientX;
    startY = point.clientY;
    const cleanHref = href.split('?')[0];
    const m = cleanHref.match(/\/facet\/series\/(.+)$/);
    if (!m) return;
    const seriesName = decodeURIComponent(m[1]);
    timer = setTimeout(() => {
      timer = null;
      try { navigator.vibrate && navigator.vibrate([40, 30, 40]); } catch (_) { /* ignore */ }
      toggleSeriesRead(seriesName, row);
    }, LONG_PRESS_MS);
  }

  function onMove(e) {
    if (!timer) return;
    const point = e.touches ? e.touches[0] : e;
    if (Math.abs(point.clientX - startX) > 10 || Math.abs(point.clientY - startY) > 10) cancel();
  }

  function onEnd(e) {
    cancel();
    if (fired) {
      e.preventDefault();
      e.stopPropagation();
      armSwallowClick();
      fired = false;
    }
  }

  document.addEventListener('mousedown', onStart);
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onEnd);
  document.addEventListener('touchstart', onStart, { passive: true });
  document.addEventListener('touchmove', onMove, { passive: true });
  document.addEventListener('touchend', onEnd);
  document.addEventListener('touchcancel', () => { cancel(); fired = false; });
  document.addEventListener('click', (e) => {
    if (!swallowNextClick) return;
    const row = e.target.closest('.table-row-link');
    if (!row) return;
    const href = row.getAttribute('href') || '';
    if (!href.includes('/facet/series/')) return;
    e.preventDefault();
    e.stopPropagation();
    swallowNextClick = false;
    if (swallowTimer) { clearTimeout(swallowTimer); swallowTimer = null; }
  }, true);
  // Suppress the native context menu on series rows — on mobile it
  // pops on long-press before our 500ms timer fires, hijacking the "mark as read" UX.
  document.addEventListener('contextmenu', (e) => {
    if (e.target.closest('.table-row-link[href*="/facet/series/"]')) e.preventDefault();
  });
}

function attachMarkSeriesReadActions() {
  document.querySelectorAll('[data-mark-series-read]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const seriesName = btn.dataset.markSeriesRead;
      try {
        const csrfMeta = document.querySelector('meta[name="csrf-token"]');
        const headers = { 'Content-Type': 'application/json' };
        if (csrfMeta) headers['x-csrf-token'] = csrfMeta.content;
        btn.disabled = true;
        const response = await fetch('/api/read/batch', {
          method: 'POST', credentials: 'same-origin', headers,
          body: JSON.stringify({
            facet: 'series', value: seriesName,
            lang: new URLSearchParams(location.search).get('lang') || ''
          })
        });
        if (await handleAuthRequired(response)) return;
        if (!response.ok) { btn.disabled = false; return; }
        const data = await response.json();
        btn.disabled = false;
        if (data.action === 'removed') {
          btn.classList.remove('is-active');
          setBookActionCaption(btn, uiT('facet.markSeriesRead'));
          showToast(uiTp('facet.seriesReadRemoved', { n: data.removed }), 'success');
        } else {
          btn.classList.add('is-active');
          setBookActionCaption(btn, uiT('facet.seriesMarkedRead'));
          // The server drops read books from «Хочу прочитать».
          document.querySelectorAll('[data-series-want].is-active').forEach((w) => {
            w.classList.remove('is-active');
            setBookActionCaption(w, uiT('series.addWant'));
          });
          if (data.added > 0) {
            showToast(uiTp('facet.seriesReadAdded', { n: data.added }), 'success');
          } else {
            showToast(uiT('facet.seriesAlreadyRead'), 'info');
          }
        }
      } catch (err) {
        console.error('Mark series read error', err);
        btn.disabled = false;
      }
    });
  });
}

/* «Хочу прочитать»: toggle on the book page; on /library/want a removed card disappears with undo. */
/* «Скрыть прочитанное»: an account switch (the Android filter sheet flips the same one). */
function attachHideReadToggle() {
  for (const button of document.querySelectorAll('[data-hide-read-toggle]')) {
    button.addEventListener('click', async () => {
      const hideRead = button.dataset.hideReadToggle !== '1';
      button.disabled = true;
      try {
        const csrf = getCsrfTokenFromPage();
        const response = await fetch('/api/preferences', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
          body: JSON.stringify({ hideRead })
        });
        if (await handleAuthRequired(response)) return;
        if (!response.ok) throw new Error(String(response.status));
        // The list is server-rendered; drop ?page so the filtered list starts from the top.
        const url = new URL(window.location.href);
        url.searchParams.delete('page');
        url.searchParams.delete('hideRead');
        window.location.assign(url.toString());
      } catch {
        button.disabled = false;
        showToast(uiT('app.errorPrefix'), 'error');
      }
    });
  }
}

/* Profile → «Импорт из Goodreads / LiveLib»: the CSV goes up as text, the report comes back. */
function attachReadingImport() {
  const form = document.querySelector('[data-reading-import]');
  if (!form) return;
  const report = form.querySelector('[data-reading-import-report]');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const file = form.querySelector('input[type="file"]')?.files?.[0];
    const button = form.querySelector('button[type="submit"]');
    if (!file) return;
    if (file.size > 1.8 * 1024 * 1024) {
      showToast(uiT('import.reading.tooLarge'), 'error');
      return;
    }
    if (button) button.disabled = true;
    if (report) { report.hidden = false; report.textContent = uiT('import.reading.running'); }
    try {
      const csrf = getCsrfTokenFromPage();
      const response = await fetch('/api/import/reading', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
        body: JSON.stringify({ csv: await file.text() })
      });
      if (await handleAuthRequired(response)) return;
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || uiT('app.errorPrefix'));
      if (report) {
        report.replaceChildren();
        const summary = document.createElement('p');
        summary.textContent = uiT('import.reading.done')
          .replace('{{rows}}', String(data.rows))
          .replace('{{matched}}', String(data.matched))
          .replace('{{read}}', String(data.read))
          .replace('{{want}}', String(data.want))
          .replace('{{rated}}', String(data.rated));
        report.append(summary);
        if (data.truncated) {
          const warning = document.createElement('p');
          warning.textContent = uiT('import.reading.truncated')
            .replace('{{processed}}', String(data.processed ?? data.rows))
            .replace('{{total}}', String(data.totalRows ?? ''));
          report.append(warning);
        }
        if (data.unmatchedTotal) {
          const head = document.createElement('p');
          head.textContent = uiT('import.reading.unmatched').replace('{{n}}', String(data.unmatchedTotal));
          const list = document.createElement('ul');
          list.className = 'import-report-list';
          for (const item of data.unmatched || []) {
            const li = document.createElement('li');
            li.textContent = item.author ? `${item.title} — ${item.author}` : item.title;
            list.append(li);
          }
          report.append(head, list);
        }
      }
      showToast(uiT('import.reading.toast'), 'success');
    } catch (error) {
      if (report) report.textContent = error.message || uiT('app.errorPrefix');
      showToast(error.message || uiT('app.errorPrefix'), 'error');
    } finally {
      if (button) button.disabled = false;
    }
  });
}

/* Keyboard: «/» focuses search, Esc closes open menus, ←/→ turn catalog pages (not while typing). */
function attachHotkeys() {
  if (attachHotkeys._bound) return;
  attachHotkeys._bound = true;
  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    const typing = target instanceof HTMLElement
      && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    if (event.key === 'Escape') {
      let closed = false;
      for (const details of document.querySelectorAll('details[open]')) {
        if (details.closest('.admin-appearance-layout')) continue;
        details.open = false;
        closed = true;
      }
      if (closed) event.preventDefault();
      if (typing && target instanceof HTMLElement && target.matches('#global-search-input')) target.blur();
      return;
    }
    if (typing) return;
    if (event.key === '/') {
      const search = document.getElementById('global-search-input');
      if (search instanceof HTMLInputElement) {
        event.preventDefault();
        if (!search.offsetParent) document.querySelector('[data-topbar-search-toggle]')?.click();
        search.focus();
        search.select();
      }
      return;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      if (document.querySelector('.modal-panel:not([hidden]), dialog[open]')) return;
      const rel = event.key === 'ArrowLeft' ? 'prev' : 'next';
      const link = document.querySelector(`.pagination a[rel="${rel}"]`);
      if (link instanceof HTMLAnchorElement) {
        event.preventDefault();
        window.location.assign(link.href);
      }
    }
  });
}

/* «Ваша оценка» on the book page: click a star to rate, click the current one again to clear. */
function attachMyRating() {
  for (const group of document.querySelectorAll('.book-my-rating')) {
    const render = (value) => {
      group.dataset.myRating = String(value);
      for (const star of group.querySelectorAll('[data-my-rating-value]')) {
        const on = Number(star.dataset.myRatingValue) <= value;
        star.classList.toggle('is-on', on);
        star.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
    };
    group.addEventListener('click', async (event) => {
      const star = event.target instanceof Element ? event.target.closest('[data-my-rating-value]') : null;
      if (!star) return;
      const bookId = typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(group) : null;
      if (!bookId) return;
      const previous = Number(group.dataset.myRating) || 0;
      const picked = Number(star.dataset.myRatingValue) || 0;
      const next = picked === previous ? 0 : picked;
      render(next);
      try {
        const csrf = getCsrfTokenFromPage();
        const response = await fetch(apiRatingPath(bookId), {
          method: next ? 'POST' : 'DELETE',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
          body: next ? JSON.stringify({ rating: next }) : undefined
        });
        if (await handleAuthRequired(response)) return;
        if (!response.ok) throw new Error(String(response.status));
        showToast(next ? uiT('book.ratingSaved') : uiT('book.ratingCleared'), 'success');
      } catch {
        render(previous);
        showToast(uiT('app.errorPrefix'), 'error');
      }
    });
  }
}

/* Series page «Хочу прочитать»: one edition of every unread volume; pressed again → the series leaves the list. */
function attachSeriesWantActions() {
  for (const button of document.querySelectorAll('[data-series-want]')) {
    button.addEventListener('click', async (e) => {
      e.preventDefault();
      button.disabled = true;
      try {
        const csrf = getCsrfTokenFromPage();
        const response = await fetch('/api/want/series', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
          body: JSON.stringify({ name: button.dataset.seriesWant })
        });
        if (await handleAuthRequired(response)) return;
        if (!response.ok) {
          showToast(uiT('app.wantError'), 'error');
          return;
        }
        const data = await response.json();
        button.classList.toggle('is-active', Boolean(data.want));
        setBookActionCaption(button, data.want ? uiT('series.inWant') : uiT('series.addWant'));
        pulseUi(button);
        if (data.want) showToast(uiTp('series.wantAdded', { n: data.added }), 'success');
        else if (data.removed > 0) showToast(uiT('series.wantRemoved'), 'success');
        else showToast(uiT('series.wantNothing'), 'info');
      } catch (err) {
        console.error('Series want-to-read error', err);
        showToast(uiT('app.networkError'), 'error');
      } finally {
        button.disabled = false;
      }
    });
  }
}

function attachWantActions() {
  const onWantPage = window.location.pathname === '/library/want';
  for (const button of document.querySelectorAll('[data-want-button]')) {
    button.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const bookId = typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(button) : null;
      if (!bookId) return;
      const post = async () => {
        const response = await fetch(apiWantPath(bookId), { method: 'POST', credentials: 'same-origin' });
        if (await handleAuthRequired(response)) return null;
        if (!response.ok) {
          showToast(uiT('app.wantError'), 'error');
          return null;
        }
        return response.json();
      };
      try {
        const payload = await post();
        if (!payload) return;
        const want = Boolean(payload.want);
        button.classList.toggle('is-active', want);
        setBookActionCaption(button, want ? uiT('book.inWant') : uiT('book.addWant'));
        pulseUi(button);
        const item = onWantPage && !want ? (button.closest('.card') || button.closest('.author-flibusta-book') || button.closest('.table-row')) : null;
        if (item) item.style.display = 'none';
        showToast(want ? uiT('app.wantAdded') : uiT('app.wantRemoved'), 'success', {
          actionLabel: uiT('app.undo'),
          duration: 5000,
          onAction: () => {
            void (async () => {
              const again = await post();
              if (!again) return;
              button.classList.toggle('is-active', Boolean(again.want));
              setBookActionCaption(button, again.want ? uiT('book.inWant') : uiT('book.addWant'));
              if (item) item.style.display = '';
            })();
          }
        });
      } catch (err) {
        console.error('Want-to-read toggle error', err);
      }
    });
  }
}

async function attachBookmarkActions() {
  const buttons = [...document.querySelectorAll('[data-bookmark-button]')];
  for (const button of buttons) {
    button.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const bookId = typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(button) : (button.dataset.bookmarkButton ? decodeURIComponent(button.dataset.bookmarkButton).replace(/\uFFFD/g, '\0') : null);
      const removing =
        isFavoriteBookListRemoveButton(button) ||
        button.dataset.activeFavorite === 'true' ||
        button.classList.contains('is-active');
      if (removing) {
        const card = button.closest('.card');
        const title = (card?.querySelector('h3 a')?.textContent || '').trim();
        const msg = title ? uiTp('app.removeBookFavorite', { title }) : uiT('app.removeBookFavoriteShort');
        if (!await confirmAction(msg, { danger: true })) return;
      }
      try {
        const response = await fetch(apiBookmarkPath(bookId), {
          method: 'POST',
          credentials: 'same-origin'
        });
        if (await handleAuthRequired(response)) {
          return;
        }
        if (!response.ok) {
          showToast(uiT('app.favoriteBookError'), 'error');
          return;
        }
        const payload = await response.json();
        const favoritesView = getCurrentFavoritesView();
        syncBookBookmarkButtonUi(button, Boolean(payload.bookmarked));
        pulseUi(button);
        if (!payload.bookmarked && favoritesView === 'books') {
          const card = button.closest('.card');
          const row = button.closest('.table-row');
          const item = card || row;
          if (item) {
            item.style.display = 'none';
            const removeTimer = window.setTimeout(() => {
              if (item.style.display === 'none') {
                item.remove();
                  }
            }, 5500);
            showToast(uiT('app.bookRemovedFavorite'), 'success', {
              actionLabel: uiT('app.undo'), duration: 5000,
              onAction: () => {
                window.clearTimeout(removeTimer);
                item.style.display = '';
                syncBookBookmarkButtonUi(button, true);
                    void (async () => {
                  try {
                    const r = await fetch(apiBookmarkPath(bookId), { method: 'POST', credentials: 'same-origin' });
                    if (await handleAuthRequired(r)) return;
                    if (!r.ok) {
                      item.style.display = 'none';
                                showToast(uiT('app.favoriteBookUndoFail'), 'error');
                    }
                  } catch {
                    item.style.display = 'none';
                            showToast(uiT('app.networkError'), 'error');
                  }
                })();
              }
            });
            return;
          }
        }
        showToast(payload.bookmarked ? uiT('app.bookAddedFavorite') : uiT('app.bookRemovedFavorite'), 'success');
      } catch (error) {
        console.error(error);
        showToast(uiT('app.bookFavoriteNetwork'), 'error');
      }
    });
  }
}

/** «Не рекомендовать» автора: toggles; the books of the author leave the recommendations. */
function attachNotRecommendAuthorActions() {
  for (const button of document.querySelectorAll('[data-not-recommend-author]')) {
    button.addEventListener('click', async (e) => {
      e.preventDefault();
      const on = button.getAttribute('aria-pressed') !== 'true';
      button.disabled = true;
      try {
        const response = await fetch('/api/recommendations/excluded-authors', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: button.dataset.notRecommendAuthor, on })
        });
        if (await handleAuthRequired(response)) return;
        if (!response.ok) {
          showToast(uiT('app.authorNotRecommendError'), 'error');
          return;
        }
        const excluded = Boolean((await response.json()).excluded);
        button.setAttribute('aria-pressed', excluded ? 'true' : 'false');
        button.classList.toggle('is-active', excluded);
        button.textContent = excluded ? button.dataset.labelOn : button.dataset.labelOff;
        showToast(uiT(excluded ? 'app.authorNotRecommended' : 'app.authorRecommendedAgain'), 'success');
      } catch (error) {
        console.error(error);
        showToast(uiT('app.networkError'), 'error');
      } finally {
        button.disabled = false;
      }
    });
  }
}

async function attachFavoriteActions() {
  const authorButtons = [...document.querySelectorAll('[data-favorite-author]')];
  for (const button of authorButtons) {
    button.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const name = String(button.dataset.favoriteAuthor || '');
      const removing =
        isFavoriteEntityListButton(button) ||
        button.dataset.activeFavorite === 'true' ||
        button.classList.contains('is-active');
      if (removing) {
        if (!await confirmAction(uiTp('app.removeAuthorFavorite', { name }), { danger: true })) return;
      }
      try {
        const response = await fetch('/api/favorites/authors', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: button.dataset.favoriteAuthor })
        });
        if (await handleAuthRequired(response)) {
          return;
        }
        if (!response.ok) {
          showToast(uiT('app.favoriteAuthorError'), 'error');
          return;
        }
        const payload = await response.json();
        const favoritesView = getCurrentFavoritesView();
        syncAuthorSeriesFavoriteButtonUi(button, Boolean(payload.favorite));
        if (!payload.favorite && favoritesView === 'authors') {
          const row = button.closest('.table-row');
          if (row) {
            row.style.display = 'none';
            const authorName = button.dataset.favoriteAuthor;
            const removeTimer = window.setTimeout(() => {
              if (row.style.display === 'none') {
                row.remove();
                  }
            }, 5500);
            showToast(uiT('app.authorRemovedFavorite'), 'success', {
              actionLabel: uiT('app.undo'), duration: 5000,
              onAction: () => {
                window.clearTimeout(removeTimer);
                row.style.display = '';
                syncAuthorSeriesFavoriteButtonUi(button, true);
                    void (async () => {
                  try {
                    const r = await fetch('/api/favorites/authors', {
                      method: 'POST',
                      credentials: 'same-origin',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({ name: authorName })
                    });
                    if (await handleAuthRequired(r)) return;
                    if (!r.ok) {
                      row.style.display = 'none';
                                showToast(uiT('app.authorUndoFail'), 'error');
                    }
                  } catch {
                    row.style.display = 'none';
                            showToast(uiT('app.networkError'), 'error');
                  }
                })();
              }
            });
            return;
          }
        }
        showToast(payload.favorite ? uiT('app.authorAddedFavorite') : uiT('app.authorRemovedFavorite'), 'success');
      } catch (error) {
        console.error(error);
        showToast(uiT('app.authorFavoriteNetwork'), 'error');
      }
    });
  }

  const seriesButtons = [...document.querySelectorAll('[data-favorite-series]')];
  for (const button of seriesButtons) {
    button.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const name = String(button.dataset.favoriteSeries || '');
      const removing =
        isFavoriteEntityListButton(button) ||
        button.dataset.activeFavorite === 'true' ||
        button.classList.contains('is-active');
      if (removing) {
        if (!await confirmAction(uiTp('app.removeSeriesFavorite', { name }), { danger: true })) return;
      }
      try {
        const response = await fetch('/api/favorites/series', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: button.dataset.favoriteSeries })
        });
        if (await handleAuthRequired(response)) {
          return;
        }
        if (!response.ok) {
          showToast(uiT('app.favoriteSeriesError'), 'error');
          return;
        }
        const payload = await response.json();
        const favoritesView = getCurrentFavoritesView();
        syncAuthorSeriesFavoriteButtonUi(button, Boolean(payload.favorite));
        if (!payload.favorite && favoritesView === 'series') {
          const row = button.closest('.table-row');
          if (row) {
            row.style.display = 'none';
            const seriesName = button.dataset.favoriteSeries;
            const removeTimer = window.setTimeout(() => {
              if (row.style.display === 'none') {
                row.remove();
                  }
            }, 5500);
            showToast(uiT('app.seriesRemovedFavorite'), 'success', {
              actionLabel: uiT('app.undo'), duration: 5000,
              onAction: () => {
                window.clearTimeout(removeTimer);
                row.style.display = '';
                syncAuthorSeriesFavoriteButtonUi(button, true);
                    void (async () => {
                  try {
                    const r = await fetch('/api/favorites/series', {
                      method: 'POST',
                      credentials: 'same-origin',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({ name: seriesName })
                    });
                    if (await handleAuthRequired(r)) return;
                    if (!r.ok) {
                      row.style.display = 'none';
                                showToast(uiT('app.seriesUndoFail'), 'error');
                    }
                  } catch {
                    row.style.display = 'none';
                            showToast(uiT('app.networkError'), 'error');
                  }
                })();
              }
            });
            return;
          }
        }
        showToast(payload.favorite ? uiT('app.seriesAddedFavorite') : uiT('app.seriesRemovedFavorite'), 'success');
      } catch (error) {
        console.error(error);
        showToast(uiT('app.seriesFavoriteNetwork'), 'error');
      }
    });
  }
}


async function pollIndexStatus() {
  const banner = document.querySelector('[data-index-status]');
  if (!banner) {
    return;
  }

  const renderBanner = (content, tone = 'default', statsFromApi = null) => {
    const statsHtml =
      statsFromApi != null
        ? renderIndexStatsBlock(statsFromApi)
        : (() => {
            const statsBlock = banner.querySelector('.index-banner-stats');
            return statsBlock ? statsBlock.outerHTML : '';
          })();
    if (tone === 'error') {
      banner.style.background = 'rgba(244,63,94,0.12)';
      banner.style.borderColor = 'rgba(244,63,94,0.24)';
    } else {
      banner.style.background = '';
      banner.style.borderColor = '';
    }
    banner.innerHTML = `<div class="index-banner-row"><div>${content}</div>${statsHtml}</div>`;
  };

  const refresh = async () => {
    try {
      const response = await fetch('/api/index-status', { credentials: 'same-origin' });
      if (!response.ok) {
        return;
      }

      const status = await response.json();
      if (status.active) {
        renderBanner(`<span>${escapeHtml(uiT('app.indexUpdating'))}</span>`);
        const scheduleNext = () => {
          if (document.visibilityState === 'visible') { refresh(); } else {
            const onVis = () => { document.removeEventListener('visibilitychange', onVis); refresh(); };
            document.addEventListener('visibilitychange', onVis);
          }
        };
        window.setTimeout(scheduleNext, 3000);
        return;
      }

      if (status.error) {
        renderBanner(uiTp('app.indexError', { error: escapeHtml(status.error) }), 'error');
        return;
      }

      if (status.indexedAt) {
        banner.style.display = 'none';
      }
    } catch (error) {
      console.error(error);
    }
  };

  refresh();
}

async function pollAdminIndexControls() {
  const root = document.querySelector('[data-admin-index-controls]');
  if (!root) return;
  let timerId = 0;
  const clearTimer = () => { if (timerId) { clearTimeout(timerId); timerId = 0; } };
  window.addEventListener('pagehide', clearTimer, { once: true });
  // On sources page, attachSourcesReindex handles indexing progress,
  // but we still need to handle deletion progress on all pages.
  const isSourcesPage = Boolean(document.querySelector('[data-reindex-btn]'));
  const currentController = String(root.dataset.progressController || '');
  if (!isSourcesPage) {
    if (currentController && currentController !== 'admin-poll') return;
    root.dataset.progressController = 'admin-poll';
  }
  const textNode = document.getElementById('sources-progress-text');
  const archiveNode = document.getElementById('sources-progress-archive');
  const barNode = document.getElementById('sources-progress-bar');
  const timeNode = document.getElementById('sources-progress-time');

  const applyStatus = (status) => {
    const phase = String(status?.phase || '');
    const active = Boolean(status?.active) || phase === 'maintenance';
    if (!active) {
      root.style.display = 'none';
      return;
    }
    root.style.display = '';
    // Hide pause/stop buttons on non-sources pages
    const actionsRow = root.querySelector('.admin-actions-row');
    if (actionsRow) actionsRow.style.display = isSourcesPage ? '' : 'none';
    const total = Number(status?.totalArchives || 0);
    const processed = Number(status?.processedArchives || 0);
    const imported = Math.max(0, Math.floor(Number(status?.importedBooks) || 0));
    const unique = Math.max(0, Math.floor(Number(status?.uniqueBooks) || 0));
    const phaseDone = Number(status?.phaseDone || 0);
    const phaseTotal = Number(status?.phaseTotal || 0);
    const phaseLabel = String(status?.phaseLabel || '');
    let percent = 0;
    let title = escapeHtml(uiT('app.adminIndexingLabel'));
    let detail = '';
    let indeterminate = false;
    if (phase === 'fts') {
      percent = phaseTotal > 0 ? Math.min(100, Math.round((phaseDone / phaseTotal) * 100)) : 0;
      title = escapeHtml(uiT('app.adminIndexPhaseFts'));
      detail = phaseTotal > 0 ? `<span class="muted" style="margin-left:12px">${phaseDone} / ${phaseTotal}</span>` : '';
    } else if (phase === 'maintenance') {
      indeterminate = true;
      title = escapeHtml(uiT('app.adminIndexPhaseMaintenance'));
      detail = phaseLabel ? `<span class="muted" style="margin-left:12px">${escapeHtml(phaseLabel)}</span>` : '';
    } else {
      percent = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0;
      detail = `<span class="muted" style="margin-left:12px">${escapeHtml(uiTp('app.adminIndexFilesLine', { processed, total, imported, unique }))}</span>`;
    }
    const paused = Boolean(status?.pauseRequested || status?.paused);
    if (textNode) {
      textNode.innerHTML = `${title} ${indeterminate ? '' : `<strong>${percent}%</strong>`}${detail}`;
    }
    if (timeNode) {
      // ETA only meaningful during the archives phase; suppress during fts/maintenance.
      const showEta = !phase || phase === 'archives';
      const { elapsed, eta } = computeIndexTimeInfo(status?.startedAt, processed, total);
      const parts = [];
      if (elapsed) parts.push(uiTp('app.indexElapsed', { time: elapsed }));
      if (showEta && eta) parts.push(uiTp('app.indexEta', { time: eta }));
      timeNode.textContent = parts.join('  \u00b7  ');
    }
    if (archiveNode) {
      archiveNode.textContent = formatIndexArchiveLine(status);
    }
    if (barNode) {
      const barWidth = indeterminate ? 100 : percent;
      barNode.style.width = `${barWidth}%`;
      barNode.style.background = 'var(--accent)';
      barNode.classList.toggle('progress-indeterminate', indeterminate);
    }
    if (!isSourcesPage) {
      const pauseButtons = [...root.querySelectorAll('[data-operation-action="reindex-toggle-pause"]')];
      for (const button of pauseButtons) {
        button.disabled = false;
        button.dataset.reindexPaused = paused ? '1' : '0';
        button.dataset.operationLabel = paused ? uiT('app.adminIndexResumeLabel') : uiT('app.adminIndexPauseLabel');
        button.textContent = paused ? uiT('app.adminIndexResume') : uiT('app.adminIndexPause');
      }
      const stopButtons = [...root.querySelectorAll('[data-operation-action="reindex-stop"]')];
      for (const button of stopButtons) {
        button.disabled = false;
      }
    }
  };

  const applyDeleteStatus = (status) => {
    if (!status?.running) {
      return false;
    }
    root.style.display = '';
    const actionsRow = root.querySelector('.admin-actions-row');
    if (actionsRow) actionsRow.style.display = 'none';
    const stage = status.stage || 'prepare';
    const stageLabels = {
      prepare: uiT('app.adminDeleteStagePrepare') || '\u041f\u043e\u0434\u0433\u043e\u0442\u043e\u0432\u043a\u0430\u2026',
      cleanup: uiT('app.adminDeleteStageCleanup') || '\u041e\u0447\u0438\u0441\u0442\u043a\u0430 \u0441\u0432\u044f\u0437\u0435\u0439\u2026',
      books: uiT('app.adminDeleteStageBooks') || '\u0423\u0434\u0430\u043b\u0435\u043d\u0438\u0435 \u043a\u043d\u0438\u0433\u2026',
      catalogs: uiT('app.adminDeleteStageCatalogs') || '\u041e\u0447\u0438\u0441\u0442\u043a\u0430 \u043a\u0430\u0442\u0430\u043b\u043e\u0433\u043e\u0432\u2026',
      fts: uiT('app.adminDeleteStageFts') || '\u041f\u0435\u0440\u0435\u0441\u0442\u0440\u043e\u0435\u043d\u0438\u0435 \u043f\u043e\u0438\u0441\u043a\u0430\u2026',
      vacuum: uiT('app.adminDeleteStageVacuum') || '\u0421\u0436\u0430\u0442\u0438\u0435 \u0431\u0430\u0437\u044b\u2026',
      done: uiT('app.adminDeleteStageDone') || '\u0413\u043e\u0442\u043e\u0432\u043e'
    };
    const label = stageLabels[stage] || stage;
    let percent = 0;
    if (stage === 'books' && status.total > 0) {
      percent = Math.round((status.deleted / status.total) * 100);
    } else if (stage === 'fts' && status.ftsTotal > 0) {
      percent = Math.round((status.ftsDone / status.ftsTotal) * 100);
    } else if (stage === 'done') {
      percent = 100;
    }
    if (textNode) {
      const detail = stage === 'books' && status.total > 0
        ? ` <span class="muted">${status.deleted} / ${status.total}</span>`
        : '';
      textNode.innerHTML = `${escapeHtml(uiT('app.adminDeleteLabel') || '\u0423\u0434\u0430\u043b\u0435\u043d\u0438\u0435 \u0438\u0441\u0442\u043e\u0447\u043d\u0438\u043a\u0430')} \u2014 ${escapeHtml(label)}${detail}`;
    }
    if (archiveNode) archiveNode.textContent = status.sourceName || '';
    if (barNode) {
      barNode.style.width = `${percent}%`;
      barNode.style.background = 'var(--accent)';
    }
    if (timeNode) timeNode.textContent = '';
    return true;
  };

  const refresh = async () => {
    clearTimer();
    if (!root.isConnected) return;
    // On sources page, attachSourceDelete handles deletion progress — skip here to avoid conflicts.
    if (!isSourcesPage) {
      try {
        // Check deletion status first (higher priority)
        const delRes = await fetch('/api/admin/sources/delete-progress', { credentials: 'same-origin' });
        if (delRes.ok) {
          const delStatus = await delRes.json();
          if (applyDeleteStatus(delStatus)) {
            timerId = window.setTimeout(scheduleRefresh, 500);
            return;
          }
        }
      } catch {}
      // Then check indexing status
      try {
        const res = await fetch('/api/index-status', { credentials: 'same-origin' });
        if (res.ok) {
          const status = await res.json();
          applyStatus(status);
        }
      } catch {}
    }
    timerId = window.setTimeout(scheduleRefresh, 3000);
  };

  const scheduleRefresh = () => {
    clearTimer();
    if (document.visibilityState === 'visible') {
      refresh();
    } else {
      const onVisible = () => {
        document.removeEventListener('visibilitychange', onVisible);
        scheduleRefresh();
      };
      document.addEventListener('visibilitychange', onVisible);
    }
  };

  refresh();
}

async function attachOperationActions() {
  const buttons = [...document.querySelectorAll('[data-operation-action]')];
  for (const button of buttons) {
    button.addEventListener('click', async () => {
      const action = button.dataset.operationAction;

      if (action === 'restart') {
        if (!await confirmAction(uiT('app.confirmRestart'))) return;
      }

      if (action === 'events-retain') {
        const retainN = button.dataset.retainCount || '';
        if (!await confirmAction(uiTp('admin.events.retainConfirm', { n: retainN }), { danger: true })) return;
      }

      if (action === 'reindex' && button.dataset.operationMode === 'full') {
        if (!await confirmAction(uiT('app.confirmFullReindex'))) return;
      }

      button.disabled = true;
      const previousText = button.textContent;
      button.textContent = '';
      button.insertAdjacentHTML('beforeend', '<span class="btn-spinner"></span>');
      button.insertAdjacentHTML('beforeend', '<span>' + escapeHtml(uiT('app.running')) + '</span>');
      try {
        if (action === 'reindex-toggle-pause' || action === 'reindex-stop') {
          const effectiveAction = action === 'reindex-toggle-pause'
            ? 'reindex-toggle-pause'
            : action;
          const response = await fetch(`/api/operations/${effectiveAction}`, {
            method: 'POST',
            credentials: 'same-origin'
          });
          if (!response.ok) {
            button.textContent = uiT('app.error');
            showToast(uiT('app.operationFailed'), 'error');
            window.setTimeout(() => {
              button.disabled = false;
              button.textContent = previousText;
            }, 1500);
            return;
          }
          button.textContent = uiT('app.started');
          showToast(uiT('app.operationStarted'), 'success');
          if (action === 'reindex-toggle-pause') {
            let nowPaused = button.dataset.reindexPaused === '1';
            try {
              const payload = await response.clone().json();
              if (payload && typeof payload === 'object' && payload.paused !== undefined) {
                nowPaused = Boolean(payload.paused);
              }
            } catch {
              // keep previous state when payload parsing fails
            }
            button.dataset.reindexPaused = nowPaused ? '1' : '0';
            button.dataset.operationLabel = nowPaused ? uiT('app.adminIndexResumeLabel') : uiT('app.adminIndexPauseLabel');
            button.textContent = nowPaused ? uiT('app.adminIndexResume') : uiT('app.adminIndexPause');
            button.disabled = false;
          } else {
            window.setTimeout(() => {
              button.disabled = false;
              button.textContent = previousText;
            }, 1000);
          }
          return;
        }

        const mode = button.dataset.operationMode || '';
        const hasMode = mode && action === 'reindex';
        const url = hasMode
          ? `/api/operations/${action}?mode=${encodeURIComponent(mode)}`
          : `/api/operations/${action}`;
        const fetchOptions = {
          method: 'POST',
          credentials: 'same-origin'
        };
        if (action === 'sidecar-rebuild') {
          fetchOptions.headers = { 'Content-Type': 'application/json' };
          fetchOptions.body = JSON.stringify({});
        }
        const response = await fetch(url, fetchOptions);
        if (!response.ok) {
          button.textContent = uiT('app.error');
          showToast(uiT('app.operationFailed'), 'error');
          window.setTimeout(() => {
            button.disabled = false;
            button.textContent = previousText;
          }, 1500);
          return;
        }

        if (action === 'restart') {
          button.textContent = uiT('app.restarting');
          showToast(uiT('app.serverRestarting'), 'success');
          const pollUntilUp = async () => {
            for (let i = 0; i < 30; i++) {
              await new Promise(r => setTimeout(r, 2000));
              try {
                const r = await fetch('/api/operations', { credentials: 'same-origin' });
                if (r.ok) { window.location.reload(); return; }
              } catch {}
            }
            window.location.reload();
          };
          pollUntilUp();
          return;
        }

        if (action === 'sidecar-rebuild') {
          button.textContent = uiT('app.started');
          showToast('Sidecar rebuild started', 'success');
          window.setTimeout(() => {
            button.disabled = false;
            button.textContent = previousText;
          }, 1200);
          return;
        }

        button.textContent = uiT('app.started');
        showToast(uiT('app.operationStarted'), 'success');
        window.setTimeout(() => {
          window.location.reload();
        }, 1200);
      } catch (error) {
        console.error(error);
        if (action === 'restart') {
          button.textContent = uiT('app.restarting');
          showToast(uiT('app.serverRestarting'), 'success');
          const pollUntilUp = async () => {
            for (let i = 0; i < 30; i++) {
              await new Promise(r => setTimeout(r, 2000));
              try {
                const r = await fetch('/api/operations', { credentials: 'same-origin' });
                if (r.ok) { window.location.reload(); return; }
              } catch {}
            }
            window.location.reload();
          };
          pollUntilUp();
          return;
        }
        button.textContent = uiT('app.error');
        showToast(uiT('app.operationNetworkError'), 'error');
        window.setTimeout(() => {
          button.disabled = false;
          button.textContent = previousText;
        }, 1500);
      }
    });
  }
}

function attachSidecarDiagnostics() {
  const root = document.querySelector('[data-sidecar-diagnostics]');
  if (!root) return;
  const bookInput = root.querySelector('[data-sidecar-book-id]');
  const authorInput = root.querySelector('[data-sidecar-author-name]');
  const out = root.querySelector('[data-sidecar-output]');
  const btnBook = root.querySelector('[data-sidecar-check-book]');
  const btnAuthor = root.querySelector('[data-sidecar-check-author]');
  if (!bookInput || !authorInput || !out || !btnBook || !btnAuthor) return;

  const setOut = (value) => {
    out.textContent = String(value || '');
  };

  const run = async (kind) => {
    const isBook = kind === 'book';
    const value = String(isBook ? bookInput.value : authorInput.value).trim();
    if (!value) {
      setOut(isBook ? uiT('app.sidecarCheckBookHint') : uiT('app.sidecarCheckAuthorHint'));
      return;
    }
    btnBook.disabled = true;
    btnAuthor.disabled = true;
    setOut(uiT('app.sidecarChecking'));
    try {
      const url = isBook
        ? `/api/admin/sidecar/book/${encodeURIComponent(value)}`
        : `/api/admin/sidecar/author?name=${encodeURIComponent(value)}`;
      const res = await fetch(url, { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setOut(JSON.stringify({ ok: false, status: res.status, ...data }, null, 2));
        return;
      }
      setOut(JSON.stringify(data, null, 2));
    } catch (error) {
      setOut(`Ошибка запроса: ${error.message}`);
    } finally {
      btnBook.disabled = false;
      btnAuthor.disabled = false;
    }
  };

  btnBook.addEventListener('click', () => { run('book'); });
  btnAuthor.addEventListener('click', () => { run('author'); });
  bookInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      run('book');
    }
  });
  authorInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      run('author');
    }
  });
}

function levelBadgeCls(level) {
  return level === 'error' ? 'event-level-error' : level === 'warn' ? 'event-level-warn' : 'event-level-info';
}

function formatEventDetails(details) {
  const looksLikeTimestamp = (value) => {
    const s = String(value || '').trim();
    return Boolean(s) && (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(s) || /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s));
  };
  const formatDetailValue = (value) => {
    if (looksLikeTimestamp(value)) {
      return formatEventCreatedAt(value);
    }
    if (value && typeof value === 'object') {
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }
    return String(value);
  };
  if (!details) return '';
  try {
    const parsed = JSON.parse(details);
    return Object.entries(parsed).map(([key, value]) => `${escapeHtml(key)}: ${escapeHtml(formatDetailValue(value))}`).join(' · ');
  } catch {
    return escapeHtml(String(details));
  }
}

function normalizeIsoUtcTimestamp(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.includes('T') && (raw.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(raw))) {
    return raw;
  }
  if (raw.includes(' ')) {
    return `${raw.replace(' ', 'T')}Z`;
  }
  return raw;
}

function localizeAdminTimes() {
  const times = document.querySelectorAll('time[data-admin-local]');
  if (!times.length) return;
  const locale = getUiLocale() === 'en' ? 'en-US' : 'ru-RU';
  const date = { day: 'numeric', month: 'short', year: 'numeric' };
  const day = new Intl.DateTimeFormat(locale, date);
  const moment = new Intl.DateTimeFormat(locale, { ...date, hour: '2-digit', minute: '2-digit' });
  for (const time of times) {
    const stamp = Date.parse(time.dateTime);
    if (Number.isFinite(stamp)) time.textContent = (time.dataset.adminLocal === 'date' ? day : moment).format(stamp);
  }
}

function formatEventCreatedAt(value) {
  const iso = normalizeIsoUtcTimestamp(value);
  if (!iso) return uiT('common.dash');
  try {
    const loc = getUiLocale() === 'en' ? 'en-US' : 'ru-RU';
    return new Date(iso).toLocaleString(loc, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  } catch {
    return String(value || uiT('common.dash'));
  }
}

function renderEventsListInnerHtml(events) {
  const list = events || [];
  const freshestId = list[0]?.id;
  const rows = list.map((event) => {
    const err = event.level === 'error';
    const fresh = event.id === freshestId;
    const iso = normalizeIsoUtcTimestamp(event.createdAt);
    return `<div class="admin-events-row admin-events-grid-row ${err ? 'event-error' : ''} ${fresh ? 'event-fresh' : ''}">
            <time class="admin-event-time muted" data-admin-local="datetime" datetime="${escapeHtml(iso)}">${escapeHtml(formatEventCreatedAt(event.createdAt))}</time>
            <span class="event-level-badge ${levelBadgeCls(event.level)}">${escapeHtml(String(event.level || '').toUpperCase())}</span>
            <span class="admin-event-category">${escapeHtml(String(event.category || ''))}</span>
            <div class="admin-event-body">
              <span class="admin-events-message">${escapeHtml(String(event.message || ''))}</span>
              ${event.details ? `<div class="admin-event-meta"><span class="muted">${formatEventDetails(event.details)}</span></div>` : ''}
            </div>
          </div>`;
  }).join('');
  return rows || `<div class="muted admin-events-empty">${escapeHtml(uiT('admin.events.empty'))}</div>`;
}

const _sparklineSizes = new WeakMap();
let _sparklineResizeObs = null;

function _ensureSparklineResizeObs() {
  if (_sparklineResizeObs || typeof ResizeObserver === 'undefined') return;
  _sparklineResizeObs = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const svg = entry.target;
      if (!svg) continue;
      const w = Math.round(entry.contentRect.width) || Math.round(svg.clientWidth) || 400;
      const h = Math.round(entry.contentRect.height) || Math.round(svg.clientHeight) || 48;
      _sparklineSizes.set(svg, { w, h });
    }
  });
}

async function pollOperationsDashboard() {
  const dashboard = document.querySelector('[data-operations-dashboard]');
  if (!dashboard) {
    return;
  }
  let timerId = 0;
  const clearTimer = () => { if (timerId) { clearTimeout(timerId); timerId = 0; } };
  const SPARK_HISTORY_POINTS = 30;
  const cpuHistory = new Array(SPARK_HISTORY_POINTS).fill(0);
  const memHistory = new Array(SPARK_HISTORY_POINTS).fill(0);
  const pushSparkHistory = (arr, value) => {
    if (!Number.isFinite(value)) return;
    arr.push(Math.max(0, Math.min(100, Number(value))));
    arr.shift();
  };
  const observedSvgs = new Set();
  const cleanupObserved = () => {
    for (const svg of observedSvgs) {
      if (_sparklineResizeObs) _sparklineResizeObs.unobserve(svg);
    }
    observedSvgs.clear();
  };
  const onPageHide = () => { clearTimer(); cleanupObserved(); };
  window.addEventListener('pagehide', onPageHide, { once: true });

  const renderSparkline = (field, values) => {
    const svg = document.querySelector(`[data-operations-field="${field}"]`);
    if (!svg) return;
    const LINES_COUNT = 2;
    /* Фактические размеры SVG кэшируются; ResizeObserver обновляет при resize. */
    let size = _sparklineSizes.get(svg);
    if (!size) {
      const rect = svg.getBoundingClientRect();
      size = { w: Math.round(rect.width) || 400, h: Math.round(rect.height) || 48 };
      _sparklineSizes.set(svg, size);
      _ensureSparklineResizeObs();
      if (_sparklineResizeObs) {
        _sparklineResizeObs.observe(svg);
        observedSvgs.add(svg);
      }
    }
    const H = size.h;
    const TOTAL_W = size.w;
    const PAD = 34;
    const Y_INSET = 8;
    const GRAPH_W = Math.max(50, TOTAL_W - PAD);
    const plotH = Math.max(16, H - Y_INSET * 2);
    if (!values || values.length < 2) {
      svg.setAttribute('viewBox', `0 0 ${TOTAL_W} ${H}`);
      svg.innerHTML = '';
      return;
    }
    /* Autoscale Y: округляем max до кратного 5, минимум 10%. */
    let maxVal = values[0];
    for (let i = 1; i < values.length; i++) {
      if (values[i] > maxVal) maxVal = values[i];
    }
    const currentMaxY = Math.max(10, Math.ceil(maxVal / 5) * 5);
    /* 3 отметки (max / mid / 0) с inset, чтобы 100% и 0% не резались об край. */
    const grid = [];
    for (let i = 0; i <= LINES_COUNT; i++) {
      const y = Y_INSET + (plotH / LINES_COUNT) * i;
      const pct = Math.round(currentMaxY - (i * (currentMaxY / LINES_COUNT)));
      grid.push(`<text class="spark-label" x="${PAD - 4}" y="${y}" dy="0.35em">${pct}%</text>`);
      grid.push(`<line class="spark-grid" x1="${PAD}" y1="${y}" x2="${TOTAL_W}" y2="${y}"/>`);
    }
    /* Разделительная линия между шкалой и графиком. */
    const plotBottom = Y_INSET + plotH;
    grid.push(`<line class="spark-axis" x1="${PAD}" y1="${Y_INSET}" x2="${PAD}" y2="${plotBottom}"/>`);
    const stepX = GRAPH_W / (SPARK_HISTORY_POINTS - 1);
    const points = values.map((v, i) => {
      const x = PAD + i * stepX;
      const y = plotBottom - (v / currentMaxY) * plotH;
      return `${x.toFixed(2)} ${y.toFixed(2)}`;
    });
    const linePath = `M ${points.join(' L ')}`;
    const fillPath = `${linePath} L ${TOTAL_W} ${plotBottom} L ${PAD} ${plotBottom} Z`;
    svg.setAttribute('viewBox', `0 0 ${TOTAL_W} ${H}`);
    svg.innerHTML = `${grid.join('')}<path class="spark-fill" d="${fillPath}"></path><path class="spark-line" d="${linePath}"></path>`;
  };
  /* Статистика под графиком отключена — данные видны в заголовке тайла. */
  const renderSparkStats = (field) => {
    const el = document.querySelector(`[data-operations-field="${field}"]`);
    if (el) el.innerHTML = '';
  };

  const refresh = async () => {
    clearTimer();
    if (!dashboard.isConnected) { cleanupObserved(); return; }
    try {
      const response = await fetch('/api/operations', { credentials: 'same-origin' });
      if (!response.ok) {
        timerId = window.setTimeout(scheduleRefresh, 2000);
        return;
      }

      const payload = await response.json();
      const { operations, indexStatus } = payload;
      const actionStates = {
        reindex: Boolean(operations.reindexRunning || indexStatus.active),
        'reindex-toggle-pause': !Boolean(indexStatus.active),
        'reindex-stop': !Boolean(indexStatus.active),
        repair: Boolean(operations.repairRunning),
        'fts-rebuild': Boolean(operations.ftsRebuildRunning || indexStatus.active),
        'sidecar-rebuild': Boolean(operations.sidecarRunning),
        'cache-clear': false,
        'events-retain': false
      };
      const loc = getUiLocale() === 'en' ? 'en-US' : 'ru-RU';
      const mb = (Number(operations.cacheApproxBytes) || 0) / 1024 / 1024;
      /* CPU: оба значения (% от всех ядер / % от одного ядра). */
      const cpuAll = Number(operations.cpuAll ?? operations.cpuPercent);
      const cpuSingle = Number(operations.cpuSingle);
      /* «Память приложения» = RSS (как в htop / диспетчере задач), а не V8 heap.
         Heap показывает только JS-объекты (~5% от реального потребления у нас),
         основная масса сидит в нативной памяти SQLite page cache. */
      const rssMb = Number(operations.memoryMB);
      const systemMb = Number(operations.systemMemoryMB);
      const memPct = Number.isFinite(rssMb) && Number.isFinite(systemMb) && systemMb > 0
        ? Math.max(0, Math.min(100, (rssMb / systemMb) * 100))
        : 0;
      const diskTotalMb = Number(operations.diskTotalMB);
      const diskFreeMb = Number(operations.diskFreeMB);
      /* «База данных»: размер файла + цветной стэковый бар разбивки по категориям.
         Бар — это структура (что внутри), а не «процент диска» (всегда был ~0). */
      const dbBytes = Number(operations.dbSizeBytes);
      const dbMb = Number.isFinite(dbBytes) && dbBytes > 0 ? dbBytes / 1024 / 1024 : NaN;
      const diskUsedMb = Number.isFinite(diskTotalMb) && Number.isFinite(diskFreeMb)
        ? Math.max(0, diskTotalMb - diskFreeMb)
        : NaN;
      const diskTotalGb = Number.isFinite(diskTotalMb) ? diskTotalMb / 1024 : NaN;
      const diskFreeGb = Number.isFinite(diskFreeMb) ? diskFreeMb / 1024 : NaN;
      const uptimeSec = Math.max(0, Math.floor(Number(operations.uptimeSeconds) || 0));
      const upDays = Math.floor(uptimeSec / 86400);
      const upHrs = Math.floor((uptimeSec % 86400) / 3600);
      const upMin = Math.floor((uptimeSec % 3600) / 60);
      const upText = upDays
        ? `${upDays}d ${upHrs}h ${upMin}m`
        : upHrs
          ? `${upHrs}h ${upMin}m`
          : `${upMin}m`;
      /* Живые библиотечные счётчики наверху дашборда (книги/авторы/серии/скрытые/последняя индексация).
         Сервер кладёт их в operations.{totalBooks,totalAuthors,totalSeries,suppressedCount,lastIndexImported,lastIndexUnique} —
         без этого панель показывала бы значения, замороженные на момент server-side рендера. */
      const lastImported = Math.max(0, Math.floor(Number(operations.lastIndexImported) || 0));
      const lastUnique = Math.max(0, Math.floor(Number(operations.lastIndexUnique) || 0));
      /* Дата последней индексации переживает рестарт. Источники важнее meta indexed_at:
         max по scanReport.lastSuccessAt (как на /admin/sources) → lastIndexedAt источника → meta. */
      const lastIndexedDate = (() => {
        const parseTs = (value) => { const ts = Date.parse(String(value || '')); return Number.isFinite(ts) ? ts : 0; };
        const sourceScanTs = (operations.sources || []).reduce((max, source) => {
          const ts = parseTs(source?.scanReport?.lastSuccessAt || source?.lastIndexedAt || '');
          return ts > max ? ts : max;
        }, 0);
        const ts = Math.max(sourceScanTs, parseTs(operations.lastIndexedAt));
        if (!ts) return '';
        try { return new Date(ts).toLocaleDateString(loc, { day: 'numeric', month: 'short', year: 'numeric' }); } catch { return ''; }
      })();
      const lastIndexText = (lastImported > 0 || lastUnique > 0)
        ? uiTp('admin.statsLastIndex', { imported: lastImported.toLocaleString(loc), unique: lastUnique.toLocaleString(loc) })
        : lastIndexedDate
          ? uiTp('admin.statsLastIndexAt', { date: lastIndexedDate })
          : uiT('admin.statsLastIndexEmpty');
      const ftsSnap = operations.ftsStatus || (indexStatus && indexStatus.ftsStatus) || {};
      let ftsSt = ftsSnap.status || '';
      if (operations.ftsRebuildRunning) ftsSt = 'rebuilding';
      const ftsStatusText = ftsSt === 'ok' ? uiT('admin.ftsStatusOk')
        : ftsSt === 'dirty' ? uiT('admin.ftsStatusDirty')
          : ftsSt === 'rebuilding' ? uiT('admin.ftsStatusRebuilding')
            : ftsSt === 'desynced' ? uiT('admin.ftsStatusDesynced')
              : ftsSt === 'empty' ? uiT('admin.ftsStatusEmpty')
                : uiT('admin.ftsStatusUnknown');
      const ftsTip = uiTp('admin.ftsStatusTip', {
        books: Number(ftsSnap.booksCount) || 0,
        fts: Number(ftsSnap.ftsDocCount) || 0
      });
      const operationsFields = {
        statsBooks: uiCountLabel('book', Number(operations.totalBooks) || 0),
        statsAuthors: uiCountLabel('author', Number(operations.totalAuthors) || 0),
        statsSeries: uiCountLabel('series', Number(operations.totalSeries) || 0),
        statsSuppressed: uiTp('admin.statsSuppressed', { n: (Number(operations.suppressedCount) || 0).toLocaleString(loc) }),
        statsDeleted: uiTp('admin.statsDeleted', { n: (Number(operations.deletedCount) || 0).toLocaleString(loc) }),
        statsLastIndex: lastIndexText,
        ftsStatus: ftsStatusText,
        appVersion: 'v' + (operations.appVersion || '?'),
        lastRepairAt: `${uiT('app.lastRepair')} ${operations.lastRepairAt || uiT('common.dash')}`,
        lastRepairError: operations.lastRepairError || '',
        cacheCountInline: `${uiCountLabel('record', operations.cacheCount)} · ${mb.toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${uiT('app.unitMb')}`,
        /* CPU: «% всей машины · % на ядро», как в серверном рендере; полоска и график — % одного ядра. */
        monitorCpu: (() => {
          const fmt = (n) => (Number.isFinite(n) ? n.toLocaleString(loc, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : uiT('common.dash'));
          return `${fmt(cpuAll)}% · ${fmt(cpuSingle)}% ${uiT('admin.monitor.cpuSingleSuffix')}`;
        })(),
        /* RSS как для тайла «Память приложения». Авто-единицы + «из X ГБ». */
        monitorMem: (() => {
          if (!Number.isFinite(rssMb)) return uiT('common.dash');
          const cur = rssMb >= 1024
            ? `${(rssMb / 1024).toLocaleString(loc, { maximumFractionDigits: 2, minimumFractionDigits: 2 })} ${uiT('common.unitGB') || uiT('app.unitGb')}`
            : `${rssMb.toLocaleString(loc, { maximumFractionDigits: 0 })} ${uiT('common.unitMB')}`;
          if (!Number.isFinite(systemMb) || systemMb <= 0) return cur;
          const totalStr = systemMb >= 1024
            ? `${(systemMb / 1024).toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${uiT('common.unitGB') || uiT('app.unitGb')}`
            : `${systemMb.toLocaleString(loc, { maximumFractionDigits: 0 })} ${uiT('common.unitMB')}`;
          return `${cur} ${uiTp('admin.monitor.memOfTotal', { total: totalStr })}`;
        })(),
        /* «База данных»: размер файла. При >1 ГБ показываем в ГБ. */
        monitorDb: Number.isFinite(dbMb)
          ? (dbMb >= 1024
            ? `${(dbMb / 1024).toLocaleString(loc, { maximumFractionDigits: 2, minimumFractionDigits: 2 })} ${uiT('common.unitGB') || uiT('app.unitGb')}`
            : `${dbMb.toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${uiT('common.unitMB')}`)
          : uiT('common.dash'),
        /* monitorDisk теперь обновляется отдельным блоком ниже (Used/Free/Total). */
        uptime: uiTp('admin.uptime', { s: upText }),
        monitorUsers: `${uiT('admin.monitor.users')}: ${uiTp('admin.monitor.usersFmt', {
          total: (Number(operations.totalUsers) || 0).toLocaleString(loc),
          online: (Number(operations.onlineUsers) || 0).toLocaleString(loc)
        })}`
      };

      for (const [field, value] of Object.entries(operationsFields)) {
        const node = document.querySelector(`[data-operations-field="${field}"]`);
        if (!node) {
          continue;
        }
        node.textContent = value;
        if (field === 'lastRepairError') {
          node.style.display = value ? '' : 'none';
        }
        if (field === 'ftsStatus') {
          node.title = ftsTip;
          node.dataset.ftsStatus = ftsSt;
          node.classList.toggle('admin-chip--warn', ftsSt === 'dirty' || ftsSt === 'desynced' || ftsSt === 'rebuilding' || Boolean(operations.ftsRebuildRunning));
        }
      }

      const monitorBars = {
        /* CPU-полоска опирается на cpuSingle: 1 ядро = реальный лимит для нашей синхронной нагрузки. */
        monitorCpuBar: Number.isFinite(cpuSingle) ? Math.max(0, Math.min(100, cpuSingle)) : 0,
        monitorMemBar: memPct,
        monitorDiskBar: Number.isFinite(diskUsedMb) && Number.isFinite(diskTotalMb) && diskTotalMb > 0
          ? Math.max(0, Math.min(100, (diskUsedMb / diskTotalMb) * 100))
          : 0
      };

      /* Перестраиваем разбивку БД (стэковый бар + легенда) если данные пришли. */
      const dbBreakdown = operations.dbBreakdown;
      if (dbBreakdown && Array.isArray(dbBreakdown.segments)) {
        const fmtSize = (bytes) => {
          const n = Number(bytes) || 0;
          if (n >= 1024 * 1024 * 1024) return `${(n / (1024*1024*1024)).toLocaleString(loc, { maximumFractionDigits: 2, minimumFractionDigits: 2 })} ${uiT('common.unitGB') || uiT('app.unitGb')}`;
          if (n >= 1024 * 1024) return `${(n / (1024*1024)).toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${uiT('common.unitMB')}`;
          if (n >= 1024) return `${(n / 1024).toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${uiT('common.unitKB') || 'KB'}`;
          return `${n} B`;
        };
        const stackEl = document.querySelector('[data-operations-field="monitorDbStack"]');
        if (stackEl) {
          stackEl.innerHTML = dbBreakdown.segments.map((s) => {
            const label = uiT('admin.monitor.dbSeg.' + s.key) || s.key;
            const size = fmtSize(s.bytes);
            return `<span class="db-seg db-seg-${escapeHtml(s.key)}" style="width:${Number(s.pct).toFixed(2)}%" title="${escapeHtml(label)}: ${escapeHtml(size)}"></span>`;
          }).join('');
        }
        const legendEl = document.querySelector('[data-operations-field="monitorDbLegend"]');
        if (legendEl) {
          legendEl.innerHTML = dbBreakdown.segments.map((s) => {
            const label = uiT('admin.monitor.dbSeg.' + s.key) || s.key;
            const size = fmtSize(s.bytes);
            return `<span class="db-legend-item"><i class="db-seg-dot db-seg-${escapeHtml(s.key)}"></i><span class="db-legend-label">${escapeHtml(label)}</span><span class="db-legend-size muted">${escapeHtml(size)}</span></span>`;
          }).join('');
        }
      }
      /* Тот же градиент severity, что и на сервере: зелёный → жёлтый (0–70%) → красный (70–100%).
         Используется и для полосок (линейная заливка), и для donut-индикатора диска (solid stroke). */
      const monitorSeverityRgb = (pct) => {
        const p = Math.max(0, Math.min(100, Number(pct) || 0));
        const c0 = { r: 63, g: 185, b: 94 };
        const c1 = { r: 226, g: 187, b: 79 };
        const c2 = { r: 217, g: 80, b: 80 };
        const lerp = (a, b, t) => Math.round(a + (b - a) * t);
        if (p <= 70) {
          const t = p / 70;
          return { r: lerp(c0.r, c1.r, t), g: lerp(c0.g, c1.g, t), b: lerp(c0.b, c1.b, t) };
        }
        const t = (p - 70) / 30;
        return { r: lerp(c1.r, c2.r, t), g: lerp(c1.g, c2.g, t), b: lerp(c1.b, c2.b, t) };
      };
      const monitorSeverityColor = (pct) => {
        const out = monitorSeverityRgb(pct);
        return `rgb(${out.r}, ${out.g}, ${out.b})`;
      };
      const monitorBarGradient = (pct) => {
        const out = monitorSeverityRgb(pct);
        return `linear-gradient(90deg, rgb(63, 185, 94) 0%, rgb(${out.r}, ${out.g}, ${out.b}) 100%)`;
      };
      for (const [field, pct] of Object.entries(monitorBars)) {
        const bar = document.querySelector(`[data-operations-field="${field}"]`);
        if (!bar) continue;
        bar.style.width = `${pct.toFixed(1)}%`;
        bar.style.background = monitorBarGradient(pct);
      }
      pushSparkHistory(cpuHistory, monitorBars.monitorCpuBar);
      pushSparkHistory(memHistory, monitorBars.monitorMemBar);
      renderSparkline('monitorCpuSpark', cpuHistory);
      renderSparkline('monitorMemSpark', memHistory);
      renderSparkStats('monitorCpuStats', cpuHistory);
      renderSparkStats('monitorMemStats', memHistory);

      /* Диск: процент справа, толстая полоса с градиентом + три статистики снизу.
         monitorDiskBar — уже занятая в monitorBars-цикле, она апдейтит .disk-bar-fill
         (width + background) автоматически по полю data-operations-field. Здесь
         только цифра процента и три текстовые статистики. */
      const diskPctVal = monitorBars.monitorDiskBar;
      const diskPctEl = document.querySelector('[data-operations-field="monitorDiskPct"]');
      if (diskPctEl) diskPctEl.textContent = `${diskPctVal.toFixed(0)}%`;
      const fmtDisk = (mb) => {
        if (!Number.isFinite(mb)) return uiT('common.dash');
        if (mb >= 1024) return `${(mb / 1024).toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} ${uiT('common.unitGB') || uiT('app.unitGb')}`;
        return `${mb.toLocaleString(loc, { maximumFractionDigits: 0 })} ${uiT('common.unitMB')}`;
      };
      const diskStats = [
        { sel: 'monitorDiskUsed',  label: uiT('admin.monitor.diskUsedLabel'),  value: fmtDisk(diskUsedMb) },
        { sel: 'monitorDiskFree',  label: uiT('admin.monitor.diskFreeLabel'),  value: fmtDisk(diskFreeMb) },
        { sel: 'monitorDiskTotal', label: uiT('admin.monitor.diskTotalLabel'), value: fmtDisk(diskTotalMb) }
      ];
      for (const s of diskStats) {
        const el = document.querySelector(`[data-operations-field="${s.sel}"]`);
        if (!el) continue;
        el.innerHTML = `<span class="muted">${escapeHtml(s.label)}</span><strong>${escapeHtml(s.value)}</strong>`;
      }

      const operationButtons = [...document.querySelectorAll('[data-operation-action]')];
      for (const button of operationButtons) {
        const action = button.dataset.operationAction;
        const running = Boolean(actionStates[action]);
        const label = button.dataset.operationLabel || button.textContent;
        button.disabled = running;
        if (action === 'reindex-toggle-pause') {
          const paused = Boolean(indexStatus.pauseRequested || indexStatus.paused);
          button.dataset.reindexPaused = paused ? '1' : '0';
          button.dataset.operationLabel = paused ? uiT('app.adminIndexResumeLabel') : uiT('app.adminIndexPauseLabel');
          button.textContent = paused ? uiT('app.adminIndexResume') : uiT('app.adminIndexPause');
        } else if (action === 'reindex-stop') {
          button.textContent = label;
        } else {
          button.textContent = running ? uiT('app.running') : label;
        }
      }

      const activeNode = document.querySelector('[data-index-field="active"]');
      if (activeNode) activeNode.textContent = indexStatus.active ? uiT('app.indexActive') : uiT('app.indexIdle');

      document.querySelectorAll('[data-index-field="indexedAt"]').forEach((node) => {
        node.textContent = uiT('app.lastIndexedLabel') + ' ' + (indexStatus.indexedAt ? new Date(indexStatus.indexedAt).toLocaleString(loc, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : uiT('common.dash'));
      });

      const errorNode = document.querySelector('[data-index-field="error"]');
      if (errorNode) {
        if (indexStatus.error) {
          errorNode.textContent = uiT('app.errorPrefix') + ' ' + indexStatus.error;
          errorNode.style.display = '';
        } else {
          errorNode.style.display = 'none';
        }
      }

      const stageNode = document.querySelector('[data-index-field="currentArchive"]');
      if (stageNode) {
        const line = indexStatus.active ? formatIndexArchiveLine(indexStatus).trim() : '';
        stageNode.textContent = line;
      }

    } catch (error) {
      console.error(error);
    }
    timerId = window.setTimeout(scheduleRefresh, 2000);
  };

  const scheduleRefresh = () => {
    clearTimer();
    if (document.visibilityState === 'visible') { refresh(); } else {
      const onVisible = () => { document.removeEventListener('visibilitychange', onVisible); scheduleRefresh(); };
      document.addEventListener('visibilitychange', onVisible);
    }
  };

  refresh();
}

async function pollAdminEventsPage() {
  const pageRoot = document.querySelector('[data-admin-events-page]');
  if (!pageRoot) {
    return;
  }

  const eventsList = document.querySelector('[data-events-list]');
  const totalEl = document.querySelector('[data-admin-events-total]');
  let latestEvents = [];
  let latestTotal = null;
  let _lastEventsSig = '';
  const renderEventsPayload = (events, total = null) => {
    const sig = (events[0]?.id || '') + ':' + (events.length) + ':' + (total ?? '');
    if (sig === _lastEventsSig) return;
    _lastEventsSig = sig;
    if (eventsList) {
      eventsList.innerHTML = renderEventsListInnerHtml(events || []);
    }
    if (totalEl && total != null) {
      totalEl.textContent = uiCountLabel('record', total);
    }
  };

  const startPolling = () => {
    let timerId = 0;
    const clearTimer = () => { if (timerId) { clearTimeout(timerId); timerId = 0; } };
    window.addEventListener('pagehide', clearTimer, { once: true });
    const refresh = async () => {
      clearTimer();
      if (!pageRoot.isConnected) return;
      try {
        const q = window.location.search || '';
        const response = await fetch(`/api/admin/system-events${q}`, { credentials: 'same-origin' });
        if (!response.ok) {
          timerId = window.setTimeout(scheduleRefresh, 2000);
          return;
        }
        const data = await response.json();
        latestEvents = Array.isArray(data.events) ? data.events : [];
        latestTotal = Number.isFinite(data.total) ? data.total : latestEvents.length;
        renderEventsPayload(latestEvents, latestTotal);
      } catch (error) {
        console.error(error);
      }
      timerId = window.setTimeout(scheduleRefresh, 2000);
    };

    const scheduleRefresh = () => {
      clearTimer();
      if (document.visibilityState === 'visible') {
        refresh();
      } else {
        const onVisible = () => {
          document.removeEventListener('visibilitychange', onVisible);
          scheduleRefresh();
        };
        document.addEventListener('visibilitychange', onVisible);
      }
    };

    refresh();
  };

  if (typeof EventSource !== 'function') {
    startPolling();
    return;
  }

  let fallbackStarted = false;
  const q = window.location.search || '';
  const stream = new EventSource(`/api/admin/system-events/stream${q}`, { withCredentials: true });
  stream.onmessage = (event) => {
    let payload = null;
    try {
      payload = JSON.parse(String(event.data || '{}'));
    } catch {
      return;
    }
    if (payload.type === 'snapshot') {
      latestEvents = Array.isArray(payload.events) ? payload.events : [];
      latestTotal = Number.isFinite(payload.total) ? payload.total : latestEvents.length;
      renderEventsPayload(latestEvents, latestTotal);
      return;
    }
    if (payload.type === 'event' && payload.event) {
      latestEvents = [payload.event, ...latestEvents.filter((row) => row.id !== payload.event.id)].slice(0, 200);
      if (Number.isFinite(latestTotal)) {
        latestTotal += 1;
      }
      renderEventsPayload(latestEvents, latestTotal);
    }
  };
  stream.onerror = () => {
    if (fallbackStarted) return;
    fallbackStarted = true;
    stream.close();
    startPolling();
  };
  window.addEventListener('beforeunload', () => stream.close(), { once: true });
}

function attachCatalogNavLoading() {
  document.querySelectorAll('form[data-catalog-loading]').forEach((form) => {
    form.addEventListener('submit', () => {
      form.setAttribute('aria-busy', 'true');
      const btn = form.querySelector('button[type="submit"]');
      if (btn) {
        btn.disabled = true;
        btn.setAttribute('aria-label', uiT('app.catalogSearching'));
      }
    });
  });
}

const SEARCH_HISTORY_KEY = 'inpx-search-history';
const SEARCH_HISTORY_MAX = 8;

function readSearchHistory() {
  try {
    const raw = localStorage.getItem(SEARCH_HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()).slice(0, SEARCH_HISTORY_MAX)
      : [];
  } catch {
    return [];
  }
}

function writeSearchHistory(list) {
  try {
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(list.slice(0, SEARCH_HISTORY_MAX)));
  } catch { /* quota / private mode */ }
}

function addSearchHistory(query) {
  const trimmed = String(query || '').trim();
  if (trimmed.length < 2) return;
  const next = [trimmed, ...readSearchHistory().filter((item) => item.toLowerCase() !== trimmed.toLowerCase())]
    .slice(0, SEARCH_HISTORY_MAX);
  writeSearchHistory(next);
}

function removeSearchHistory(query) {
  const needle = String(query || '').trim().toLowerCase();
  writeSearchHistory(readSearchHistory().filter((item) => item.toLowerCase() !== needle));
}

function clearSearchHistory() {
  writeSearchHistory([]);
}

function attachSearchHistory() {
  const form = document.querySelector('[data-smart-search]');
  const input = form?.querySelector('[data-suggest-input], #global-search-input, [name="q"]');
  const dropdown = form?.querySelector('[data-suggest-dropdown]');
  if (!form || !input || !dropdown) return;

  let activeIdx = -1;
  let items = [];
  let suggestTimer = 0;
  let suggestSeq = 0;
  let lastApi = { books: [], authors: [], series: [] };

  const setExpanded = (open) => {
    input.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  const hide = () => {
    dropdown.hidden = true;
    activeIdx = -1;
    input.removeAttribute('aria-activedescendant');
    setExpanded(false);
  };
  const show = () => {
    dropdown.hidden = false;
    setExpanded(true);
  };

  const filteredHistory = () => {
    const q = input.value.trim().toLowerCase();
    const all = readSearchHistory();
    if (!q) return all;
    return all.filter((item) => item.toLowerCase().includes(q));
  };

  const runHistoryQuery = (query) => {
    input.value = query;
    hide();
    addSearchHistory(query);
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.submit();
  };

  const activateSuggestItem = (el) => {
    if (!el) return;
    const href = el.getAttribute('data-suggest-href');
    const q = el.getAttribute('data-search-history-query')
      || el.getAttribute('data-suggest-query')
      || '';
    if (href) {
      if (q) addSearchHistory(q);
      hide();
      window.location.href = href;
      return;
    }
    if (q) runHistoryQuery(q);
  };

  const render = () => {
    const history = filteredHistory();
    const q = input.value.trim();
    const rows = [];
    let seq = 0;

    const pushGroup = (title, groupItems) => {
      if (!groupItems.length) return;
      rows.push(`<div class="suggest-history-header"><span class="suggest-group-title">${escapeHtml(title)}</span></div>`);
      for (const row of groupItems) rows.push(row);
    };

    if (history.length) {
      rows.push(`
        <div class="suggest-history-header">
          <span class="suggest-group-title">${escapeHtml(uiT('search.recentTitle'))}</span>
          <button type="button" class="suggest-history-clear" data-search-history-clear>${escapeHtml(uiT('search.recentClear'))}</button>
        </div>`);
      for (const query of history.slice(0, 6)) {
        const itemId = `search-history-item-${seq++}`;
        rows.push(`
          <div class="suggest-history-row">
            <button type="button" class="suggest-item" id="${itemId}" data-suggest-item data-search-history-query="${escapeHtml(query)}" role="option">
              <span class="suggest-item-title">${escapeHtml(query)}</span>
            </button>
            <button type="button" class="suggest-history-remove" data-search-history-remove="${escapeHtml(query)}" aria-label="${escapeHtml(uiT('search.recentRemove'))} ${escapeHtml(query)}">×</button>
          </div>`);
      }
    }

    if (q.length >= 2) {
      const bookRows = (lastApi.books || []).slice(0, 5).map((book) => {
        const itemId = `search-suggest-book-${seq++}`;
        const href = bookPagePath(book.id);
        return `<button type="button" class="suggest-item" id="${itemId}" data-suggest-item data-suggest-href="${escapeHtml(href)}" data-suggest-query="${escapeHtml(book.title || q)}" role="option">
          <img class="suggest-cover" data-img-error="fallback" data-fallback-src="${escapeHtml(coverFallbackPair()[document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'])}" src="${apiBookPath(book.id, 'cover-thumb')}" width="32" height="46" alt="${escapeHtml(uiCoverAlt(book))}" decoding="async">
          <span class="suggest-copy">
            <span class="suggest-item-title">${escapeHtml(book.title || '')}</span>
            <span class="suggest-item-sub">${escapeHtml(uiFormatAuthorsLabel(book.authorsList, book.authors))}</span>
          </span>
          ${book.editionCount > 1 ? `<span class="suggest-count">${escapeHtml(uiT('book.editions'))} · ${Number(book.editionCount)}</span>` : ''}
        </button>`;
      });
      const authorRows = (lastApi.authors || []).slice(0, 4).map((row) => {
        const itemId = `search-suggest-author-${seq++}`;
        const label = row.displayName || row.name || '';
        const href = `/facet/authors/${encodeURIComponent(row.name || label)}`;
        return `<button type="button" class="suggest-item" id="${itemId}" data-suggest-item data-suggest-href="${escapeHtml(href)}" data-suggest-query="${escapeHtml(label)}" role="option">
          <span class="suggest-item-title">${escapeHtml(label)}</span>
          <span class="suggest-item-sub">${escapeHtml(String(row.bookCount || ''))}</span>
        </button>`;
      });
      const seriesRows = (lastApi.series || []).slice(0, 4).map((row) => {
        const itemId = `search-suggest-series-${seq++}`;
        const label = row.displayName || row.name || '';
        const href = `/facet/series/${encodeURIComponent(row.name || label)}`;
        return `<button type="button" class="suggest-item" id="${itemId}" data-suggest-item data-suggest-href="${escapeHtml(href)}" data-suggest-query="${escapeHtml(label)}" role="option">
          <span class="suggest-item-title">${escapeHtml(label)}</span>
          <span class="suggest-item-sub">${escapeHtml(String(row.bookCount || ''))}</span>
        </button>`;
      });
      pushGroup(uiT('search.suggestBooks'), bookRows);
      pushGroup(uiT('search.suggestAuthors'), authorRows);
      pushGroup(uiT('search.suggestSeries'), seriesRows);
    }

    if (!rows.length) {
      hide();
      return;
    }
    dropdown.innerHTML = rows.join('');
    items = [...dropdown.querySelectorAll('[data-suggest-item]')];
    activeIdx = -1;
    show();
  };

  const fetchSuggest = () => {
    const q = input.value.trim();
    if (q.length < 3) {
      lastApi = { books: [], authors: [], series: [] };
      render();
      return;
    }
    const seq = ++suggestSeq;
    fetch(`/api/search/suggest?q=${encodeURIComponent(q)}&field=books`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (seq !== suggestSeq) return;
        lastApi = {
          books: Array.isArray(data?.books) ? data.books : [],
          authors: Array.isArray(data?.authors) ? data.authors : [],
          series: Array.isArray(data?.series) ? data.series : []
        };
        if (document.activeElement === input) render();
      })
      .catch(() => {});
  };

  const setActive = (idx) => {
    items.forEach((el, i) => {
      const active = i === idx;
      el.classList.toggle('suggest-active', active);
      el.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    activeIdx = idx;
    if (idx >= 0 && items[idx]) {
      input.setAttribute('aria-activedescendant', items[idx].id);
      items[idx].scrollIntoView({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  };

  form.addEventListener('submit', () => {
    const q = (input.value || '').trim();
    input.value = q;
    if (q) addSearchHistory(q);
    hide();
  });

  input.addEventListener('focus', () => {
    render();
    if (input.value.trim().length >= 3) fetchSuggest();
  });

  input.addEventListener('input', () => {
    if (document.activeElement !== input) return;
    suggestSeq++;
    lastApi = { books: [], authors: [], series: [] };
    render();
    window.clearTimeout(suggestTimer);
    suggestTimer = window.setTimeout(fetchSuggest, 320);
  });

  input.addEventListener('keydown', (e) => {
    if (dropdown.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      render();
    }
    if (dropdown.hidden) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(activeIdx < items.length - 1 ? activeIdx + 1 : 0);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(activeIdx > 0 ? activeIdx - 1 : items.length - 1);
    } else if (e.key === 'Enter' && activeIdx >= 0 && items[activeIdx]) {
      e.preventDefault();
      activateSuggestItem(items[activeIdx]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      hide();
    }
  });

  dropdown.addEventListener('mousedown', (e) => {
    /* Keep input focus while clicking inside dropdown. */
    e.preventDefault();
  });

  dropdown.addEventListener('click', (e) => {
    const clearBtn = e.target.closest('[data-search-history-clear]');
    if (clearBtn) {
      clearSearchHistory();
      hide();
      return;
    }
    const removeBtn = e.target.closest('[data-search-history-remove]');
    if (removeBtn) {
      removeSearchHistory(removeBtn.getAttribute('data-search-history-remove') || '');
      render();
      return;
    }
    const item = e.target.closest('[data-suggest-item]');
    if (item) activateSuggestItem(item);
  });

  document.addEventListener('click', (e) => {
    if (!form.contains(e.target)) hide();
  });

  /* Persist query already shown in the bar (results / overview page). */
  const current = (input.value || '').trim();
  if (current.length >= 2) addSearchHistory(current);
}

function attachSmartSearch() {
  const forms = [...document.querySelectorAll('[data-smart-search]')];
  if (!forms.length) return;

  // Main search submits to /catalog?q=… (no field) → unified overview hub.
  // Scoped drilldown uses /catalog?q=…&field=books|authors|series from overview links.
  for (const form of forms) {
    form.addEventListener('submit', () => {
      const queryInput = form.querySelector('[name="q"]');
      if (queryInput) queryInput.value = (queryInput.value || '').trim();
    });
  }
  attachSearchHistory();
}

function attachSidebarToggle() {
  const toggle = document.querySelector('[data-sidebar-toggle]');
  const sidebar = document.querySelector('.sidebar');
  const overlay = document.querySelector('[data-sidebar-overlay]');
  if (!toggle || !sidebar) {
    return;
  }

  const open = () => {
    sidebar.classList.add('sidebar-open');
    if (overlay) overlay.classList.add('sidebar-overlay-visible');
    toggle.setAttribute('aria-expanded', 'true');
  };

  const close = () => {
    sidebar.classList.remove('sidebar-open');
    if (overlay) overlay.classList.remove('sidebar-overlay-visible');
    toggle.setAttribute('aria-expanded', 'false');
  };

  toggle.addEventListener('click', () => {
    if (sidebar.classList.contains('sidebar-open')) {
      close();
    } else {
      open();
    }
  });

  if (overlay) {
    overlay.addEventListener('click', close);
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && sidebar.classList.contains('sidebar-open')) {
      close();
    }
  });
}

const TOPBAR_COMPACT_MQ = '(max-width: 900px)';

function attachTopbarSearchToggle() {
  const topbar = document.querySelector('[data-topbar]');
  const btn = document.querySelector('[data-topbar-search-toggle]');
  if (!topbar || !btn) return;

  const input = document.getElementById('global-search-input');
  const setOpen = (open) => {
    topbar.classList.toggle('topbar-search-expanded', open);
    topbar.classList.remove('topbar-hidden');
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute(
      'aria-label',
      open ? (uiT('topbar.searchClose') || uiT('topbar.searchToggle')) : uiT('topbar.searchToggle')
    );
    btn.title = btn.getAttribute('aria-label') || '';
    if (open && input) {
      requestAnimationFrame(() => input.focus());
    }
  };

  btn.addEventListener('click', () => {
    setOpen(!topbar.classList.contains('topbar-search-expanded'));
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && topbar.classList.contains('topbar-search-expanded')) {
      setOpen(false);
    }
  });
}

/** Desktop: поиск свёрнут в капсулу и раскрывается при фокусе (gooey-фильтр в CSS). */
function attachGooeySearch() {
  const form = document.querySelector('[data-gooey-search]');
  const input = form?.querySelector('#global-search-input');
  if (!form || !input) return;
  const orb = form.querySelector('[data-gooey-search-orb]');
  const setOpen = (open) => form.classList.toggle('is-open', open);
  if (input.value.trim() || document.activeElement === input) setOpen(true);

  input.addEventListener('focus', () => setOpen(true));
  form.addEventListener('focusout', (event) => {
    if (form.contains(event.relatedTarget)) return;
    if (!input.value.trim()) setOpen(false);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !input.value.trim()) input.blur();
  });
  orb?.addEventListener('click', () => {
    if (!form.classList.contains('is-open') || !input.value.trim()) {
      input.focus();
      return;
    }
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.submit();
  });
}

/** Вкладки внутри страниц админки: выбор запоминается на время сессии, `#id` в URL открывает нужную вкладку. */
function attachAdminTabs() {
  document.querySelectorAll('[data-admin-tabs]').forEach((nav) => {
    const group = nav.getAttribute('data-admin-tabs');
    const tabs = [...nav.querySelectorAll('[data-admin-tab]')];
    const panels = [...document.querySelectorAll('[data-admin-tab-panel]')]
      .filter((panel) => panel.getAttribute('data-admin-tab-group') === group);
    if (!tabs.length || !panels.length) return;
    const storeKey = `admin-tab:${location.pathname}:${group}`;
    const ids = tabs.map((tab) => tab.getAttribute('data-admin-tab'));
    const select = (id, { remember = true, focus = false } = {}) => {
      const active = ids.includes(id) ? id : ids[0];
      tabs.forEach((tab) => {
        const on = tab.getAttribute('data-admin-tab') === active;
        tab.classList.toggle('is-active', on);
        tab.setAttribute('aria-selected', on ? 'true' : 'false');
        tab.tabIndex = on ? 0 : -1;
        if (on && focus) tab.focus();
      });
      panels.forEach((panel) => {
        panel.hidden = panel.getAttribute('data-admin-tab-panel') !== active;
      });
      if (remember) {
        try { sessionStorage.setItem(storeKey, active); } catch { /* private mode */ }
      }
    };
    const fromHash = decodeURIComponent((location.hash || '').slice(1));
    const forced = nav.getAttribute('data-admin-tab-force') || '';
    let initial = ids.includes(fromHash) ? fromHash : (ids.includes(forced) ? forced : '');
    if (!initial && group === 'users' && location.pathname === '/admin/users') {
      const qs = new URLSearchParams(location.search || '');
      if (['selected', 'statsLogUser', 'statsLogPage', 'section', 'bookTab', 'q', 'role', 'status'].some((k) => qs.has(k))) {
        initial = 'users';
      }
    }
    if (!initial) {
      try { initial = sessionStorage.getItem(storeKey) || ''; } catch { initial = ''; }
    }
    select(initial, { remember: false });
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => select(tab.getAttribute('data-admin-tab')));
      tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        event.preventDefault();
        const next = (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        select(tabs[next].getAttribute('data-admin-tab'), { focus: true });
      });
    });
  });
}

/** Быстрый фильтр длинных списков админки (языки, жанры): `data-admin-filter="#id"` у поля поиска. */
function attachAdminFilters() {
  document.querySelectorAll('[data-admin-filter]').forEach((input) => {
    const root = document.querySelector(input.getAttribute('data-admin-filter'));
    if (!root) return;
    input.addEventListener('input', () => {
      const query = input.value.trim().toLowerCase();
      root.querySelectorAll('tbody tr').forEach((row) => {
        row.classList.toggle('is-filtered-out', Boolean(query) && !row.textContent.toLowerCase().includes(query));
      });
      root.querySelectorAll('.acg').forEach((group) => {
        const hasRows = [...group.querySelectorAll('tbody tr')].some((row) => !row.classList.contains('is-filtered-out'));
        group.classList.toggle('is-filtered-out', Boolean(query) && !hasRows);
        if (query && hasRows) group.dataset.open = '1';
      });
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') event.preventDefault();
    });
  });
}

/** Скрывает компактный topbar при скролле вниз, показывает при скролле вверх. */
function attachTopbarAutoHide() {
  const topbar = document.querySelector('[data-topbar]');
  if (!topbar) return;

  const mq = window.matchMedia(TOPBAR_COMPACT_MQ);
  let lastY = window.scrollY;
  let ticking = false;

  const closeSearch = () => {
    if (!topbar.classList.contains('topbar-search-expanded')) return;
    topbar.classList.remove('topbar-search-expanded');
    const btn = document.querySelector('[data-topbar-search-toggle]');
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('aria-label', uiT('topbar.searchToggle'));
      btn.title = uiT('topbar.searchToggle');
    }
  };

  const onScroll = () => {
    if (!mq.matches) {
      topbar.classList.remove('topbar-hidden');
      return;
    }
    const y = window.scrollY;
    const dy = y - lastY;
    if (y < 56) {
      topbar.classList.remove('topbar-hidden');
    } else if (dy > 6) {
      closeSearch();
      topbar.classList.add('topbar-hidden');
    } else if (dy < -6) {
      topbar.classList.remove('topbar-hidden');
    }
    lastY = y;
  };

  window.addEventListener(
    'scroll',
    () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        onScroll();
        ticking = false;
      });
    },
    { passive: true }
  );

  const onMq = () => {
    if (!mq.matches) topbar.classList.remove('topbar-hidden', 'topbar-search-expanded');
    lastY = window.scrollY;
  };
  if (mq.addEventListener) mq.addEventListener('change', onMq);
  else if (mq.addListener) mq.addListener(onMq);
}

/** Формы с data-confirm / data-confirm-danger — модальное подтверждение вместо window.confirm */
function attachConfirmedFormSubmits() {
  const forms = [...document.querySelectorAll('form[data-confirm]')];
  for (const form of forms) {
    const message = form.getAttribute('data-confirm');
    if (!message) continue;
    const danger = form.hasAttribute('data-confirm-danger');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (await confirmAction(message, { danger })) {
        const btn = form.querySelector('button[type="submit"]');
        if (btn) {
          btn.disabled = true;
          const prev = btn.innerHTML;
          btn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.running') || 'Выполняется…');
        }
        form.submit();
      }
    });
  }
}

/**
 * A submit button with its own data-confirm (e.g. a theme set action that posts the appearance form
 * through `formaction`): ask first, then submit the form with that button as the submitter.
 */
function attachConfirmedButtonSubmits() {
  for (const btn of document.querySelectorAll('button[type="submit"][data-confirm]')) {
    btn.addEventListener('click', async (event) => {
      const form = btn.form;
      if (!form || btn.dataset.confirmed === '1') return;
      event.preventDefault();
      if (!(await confirmAction(btn.getAttribute('data-confirm'), { danger: btn.hasAttribute('data-confirm-danger') }))) return;
      btn.dataset.confirmed = '1';
      if (form.requestSubmit) form.requestSubmit(btn);
      else btn.click();
      btn.dataset.confirmed = '';
    });
  }
}

/** Add inline btn-spinner to all regular form submit buttons (forms without data-confirm). */
function attachFormSubmitSpinners() {
  const forms = [...document.querySelectorAll('form[action][method="post"], form[action][method="POST"]')];
  for (const form of forms) {
    if (form.hasAttribute('data-confirm') || form.hasAttribute('data-confirm-danger')) continue;
    if (form.hasAttribute('data-ajax')) continue;
    if (form.id === 'add-source-form') continue; // handled by attachAddSourceForm
    form.addEventListener('submit', (e) => {
      const btn = e.submitter || form.querySelector('button[type="submit"]');
      if (!btn || btn.disabled) return;
      // Preserve submitter name/value before disabling (disabled buttons are excluded from form data)
      if (btn.name) {
        const hidden = document.createElement('input');
        hidden.type = 'hidden';
        hidden.name = btn.name;
        hidden.value = btn.value;
        form.appendChild(hidden);
      }
      window.setTimeout(() => {
        btn.disabled = true;
        btn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.running') || '\u0412\u044b\u043f\u043e\u043b\u043d\u044f\u0435\u0442\u0441\u044f\u2026');
      }, 0);
    });
  }
}

function pageReadLabel(book, key) {
  const data = typeof document === 'undefined' ? null : document.body?.dataset;
  if (data && data.readAllowed !== '1') return '';
  const ext = String(book?.ext || 'fb2');
  if (data?.samplesOnly === '1') {
    return /^\.?(fb2|fbz|epub|txt)(\.zip)?$/i.test(ext) ? uiT('book.readSample') : '';
  }
  return /^\.?(fb2|fbz|epub|mobi|azw3|kf8|cbz|pdf)(\.zip)?$/i.test(ext) ? uiT(key) : '';
}

function isPageDownloadAllowed() {
  if (typeof document === 'undefined') return true;
  return document.body?.dataset?.downloadAllowed === '1';
}

function isPageEmailSendAllowed() {
  if (typeof document === 'undefined') return false;
  // SSR rows / batch email toolbar prove the current user may send by email.
  return Boolean(document.querySelector('[data-send-to-ereader], [data-batch-email-format]'));
}

function isPageTelegramSendAllowed() {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector('[data-send-to-telegram], [data-batch-send-telegram]'));
}

const READ_BADGE_SVG = '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>';
const READ_BOOK_ICON_SVG = '<svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';
let _readBookIdSet = null;
function getReadBookIdSet() {
  if (_readBookIdSet) return _readBookIdSet;
  try {
    const el = document.getElementById('ui-read-ids');
    if (el) _readBookIdSet = new Set(JSON.parse(el.textContent));
  } catch (_) { /* ignore */ }
  if (!_readBookIdSet) _readBookIdSet = new Set();
  return _readBookIdSet;
}

/* Started books → percent (pageShell `ui-read-progress`): bar on cover cards, «N%» on list rows.
   Cards come from a shared HTML cache, so the per-user progress is added here. */
function applyReadProgressMarks() {
  let map = null;
  try {
    const el = document.getElementById('ui-read-progress');
    if (el) map = JSON.parse(el.textContent);
  } catch (_) { /* ignore */ }
  if (!map) return;
  const idOf = (el) => (typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(el) : el.dataset.bookId);
  for (const card of document.querySelectorAll('.card[data-book-id], .card[data-book-id-ref]')) {
    const pct = Math.round(Number(map[idOf(card)]) || 0);
    const meta = card.querySelector('.meta');
    if (!pct || !meta || card.querySelector('.card-read-progress')) continue;
    const box = document.createElement('div');
    box.className = 'card-read-progress';
    box.innerHTML = `<div class="read-progress-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><div class="read-progress-fill" style="width:${pct}%"></div></div><span class="read-progress-label">${pct}%</span>`;
    const actions = meta.querySelector('.card-actions');
    meta.insertBefore(box, actions || null);
  }
  for (const row of document.querySelectorAll('.author-flibusta-book')) {
    const pct = Math.round(Number(map[idOf(row)]) || 0);
    if (!pct || row.querySelector('.author-flibusta-progress')) continue;
    const label = document.createElement('span');
    label.className = 'read-progress-label author-flibusta-progress';
    label.textContent = `${pct}%`;
    label.title = uiTp('book.progressLabel', { n: pct });
    row.insertBefore(label, row.querySelector('.author-flibusta-actions'));
  }
}

function uiNormalizeAuthorToken(value = '') {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/^,+|,+$/g, '')
    .replace(/^\?+$/, '')
    .trim();
}

function uiSplitAuthorValues(value) {
  return String(value || '')
    .replace(/\s*;\s*/g, ':')
    .replace(/\s*:\s*/g, ':')
    .split(':')
    .map((item) => uiNormalizeAuthorToken(item))
    .filter(Boolean);
}

function uiCoverAlt(book) {
  const author = book.authorsList?.[0] || uiSplitAuthorValues(book.authors)[0];
  return [author && uiFormatSingleAuthorName(author), book.title].filter(Boolean).join(' - ');
}

function uiFormatSingleAuthorName(value = '') {
  const raw = uiNormalizeAuthorToken(value);
  if (!raw) return '';
  const parts = raw.split(',').map((item) => uiNormalizeAuthorToken(item)).filter(Boolean);
  const src = parts.length ? parts : [raw];
  return src.map((part) => part
    .split(/([\s-])/g)
    .map((seg) => {
      if (!seg || /^[\s-]$/.test(seg)) return seg;
      return seg.charAt(0).toLocaleUpperCase('ru-RU') + seg.slice(1).toLocaleLowerCase('ru-RU');
    })
    .join('')
  ).join(' ');
}

/* Читаемая подпись авторов для fallback-обложек: «Насута Екатерина», а не сырое «Насута,Екатерина,:». */
function uiFormatAuthorsLabel(authorsList, bookAuthors, limit = 2) {
  const list = (authorsList?.length) ? authorsList : uiSplitAuthorValues(bookAuthors);
  if (!list.length) return '';
  const names = list.slice(0, limit).map((author) => uiFormatSingleAuthorName(author) || author);
  return names.join(', ') + (list.length > limit ? '…' : '');
}

function uiRenderAuthorLinks(authorsList, bookAuthors, popoverId) {
  const list = (authorsList?.length) ? authorsList : uiSplitAuthorValues(bookAuthors);
  if (!list.length) return '';
  const visible = list.slice(0, 1);
  const rest = list.slice(1);
  const visibleHtml = visible.map((author) => {
    const name = uiFormatSingleAuthorName(author) || author;
    return `<a href="/facet/authors/${encodeURIComponent(author)}">${escapeHtml(name)}</a>`;
  }).join(', ');
  if (!rest.length) {
    return `<span class="author-visible">${visibleHtml}</span>`;
  }
  const restHtml = rest.map((author) => {
    const name = uiFormatSingleAuthorName(author) || author;
    return `<a href="/facet/authors/${encodeURIComponent(author)}">${escapeHtml(name)}</a>`;
  }).join(', ');
  const id = escapeHtml(safeDomIdPart(popoverId));
  const anchorName = `--${id}`;
  return `<span class="author-visible">${visibleHtml}</span><button type="button" class="author-popover-trigger" popovertarget="${id}" style="anchor-name:${anchorName}">+${rest.length}</button><div id="${id}" popover="auto" class="author-popover" style="position-anchor:${anchorName}"><div class="author-popover-inner">${restHtml}</div></div>`;
}

function uiRenderSeriesLinks(seriesList, popoverId, firstAuthor) {
  const list = seriesList || [];
  if (!list.length) return '';
  const visible = list.slice(0, 1);
  const rest = list.slice(1);
  const sParam = firstAuthor ? `?author=${encodeURIComponent(firstAuthor)}` : '';
  const visibleHtml = visible.map((s) => {
    return `<a href="/facet/series/${encodeURIComponent(s.name)}${sParam}">${escapeHtml(s.displayName || s.name)}${s.seriesNo ? ` #${escapeHtml(String(s.seriesNo))}` : ''}</a>`;
  }).join(', ');
  if (!rest.length) {
    return `<span class="series-visible">${visibleHtml}</span>`;
  }
  const restHtml = rest.map((s) => {
    return `<a href="/facet/series/${encodeURIComponent(s.name)}${sParam}">${escapeHtml(s.displayName || s.name)}${s.seriesNo ? ` #${escapeHtml(String(s.seriesNo))}` : ''}</a>`;
  }).join(', ');
  const id = escapeHtml(safeDomIdPart(popoverId));
  const anchorName = `--${id}`;
  return `<span class="series-visible">${visibleHtml}</span><button type="button" class="series-popover-trigger" popovertarget="${id}" style="anchor-name:${anchorName}">+${rest.length}</button><div id="${id}" popover="auto" class="series-popover" style="position-anchor:${anchorName}"><div class="series-popover-inner">${restHtml}</div></div>`;
}

function bookLangBadgeHtml(book) {
  const code = String(book?.lang || '').trim();
  if (!code || code.toLowerCase() === 'unknown') return '';
  const label = code.toUpperCase();
  return `<span class="book-lang-badge" title="${escapeHtml(uiT('meta.language'))}">${escapeHtml(label)}</span>`;
}

function uiSendTargets() {
  return [
    isPageEmailSendAllowed() ? ['data-send-to-ereader="1"', uiT('book.toEmail')] : null,
    isPageTelegramSendAllowed() ? ['data-send-to-telegram="1"', uiT('telegram.sendToTelegram')] : null
  ].filter(Boolean);
}

/** «Отправить» на обложке вместо «Подробнее» (как renderCardSendMenu на сервере). */
function renderCardCoverSecondaryAction(book, bookRefAttr) {
  const items = uiSendTargets();
  if (!items.length) {
    return `<a class="button card-cover-action" href="${bookPagePath(book.id)}">${escapeHtml(uiT('card.more'))}</a>`;
  }
  if (items.length === 1) {
    return `<button class="button card-cover-action" type="button" ${bookRefAttr} ${items[0][0]}>${escapeHtml(items[0][1])}</button>`;
  }
  return `<details class="download-menu download-menu-compact card-send-menu">
      <summary class="button card-cover-action">${escapeHtml(uiT('book.send'))}</summary>
      <div class="download-menu-popover">${items.map(([attr, label]) => `<button type="button" class="download-format-link" ${bookRefAttr} ${attr}>${escapeHtml(label)}</button>`).join('')}</div>
    </details>`;
}

function renderCardHtml(book, { batchSelect = false, seriesContext = null, readActions = false } = {}) {
  const readLabel = readActions ? pageReadLabel(book, 'home.heroReadBook') : '';
  const id = escapeHtml(book.id);
  const authorKey = book.authorsList?.[0] || book.authors?.split(',')[0]?.trim() || '';
  const seriesInfo = seriesContext
    ? (book.seriesList?.find((s) => s.name === seriesContext) || null)
    : null;
  const titlePrefix = seriesInfo?.seriesNo ? `${escapeHtml(String(seriesInfo.seriesNo))}. ` : '';
  const title = titlePrefix + escapeHtml(book.title || '');
  const showSeries = !seriesContext && (book.seriesList || []).length > 0;
  const seriesList = book.seriesList || [];
  const seriesAuthorParam = authorKey ? `?author=${encodeURIComponent(authorKey)}` : '';
  const seriesHtml = showSeries
    ? seriesList.map((s) => {
        const dn = escapeHtml(s.displayName || s.name);
        const no = s.seriesNo ? ` #${escapeHtml(String(s.seriesNo))}` : '';
        return `<a href="/facet/series/${encodeURIComponent(s.name)}${seriesAuthorParam}">${dn}${no}</a>`;
      }).join(', ')
    : '';
  const sourceFormat = String(book.ext || 'fb2').toLowerCase();
  const formats =
    Array.isArray(book.downloadFormats) && book.downloadFormats.length
      ? book.downloadFormats.map((x) => [x.format, x.label])
      : sourceFormat === 'fb2'
        ? [['fb2', 'FB2'], ['epub2', 'EPUB']]
        : [[sourceFormat, sourceFormat.toUpperCase()]];
  const downloadMenu =
    isPageDownloadAllowed() && formats.length
      ? formats.length === 1
        ? `<a class="button download-menu-trigger download-menu-trigger-compact download-direct-link" href="${downloadBookPath(book.id, `format=${encodeURIComponent(formats[0][0])}`)}">${escapeHtml(uiT('download.label'))}</a>`
        : `<details class="download-menu download-menu-compact">
      <summary class="button download-menu-trigger download-menu-trigger-compact">${escapeHtml(uiT('download.label'))}</summary>
      <div class="download-menu-popover">${formats.map(([f, l]) => `<a class="download-format-link" href="${downloadBookPath(book.id, `format=${encodeURIComponent(f)}`)}">${escapeHtml(l)}</a>`).join('')}</div>
    </details>`
      : '';
  const batchCb = batchSelect
    ? `<label class="batch-select-hit" title="${escapeHtml(uiT('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" id="batch-select-${safeDomIdPart(book.id)}" name="batch-select-${safeDomIdPart(book.id)}" ${bookIdNeedsSafeUrl(book.id) ? `data-batch-book-id-ref="${escapeHtml(encodeBookRef(book.id))}"` : `data-batch-book-id="${id}"`} aria-label="${escapeHtml(uiT('batch.selectAria'))}"></label>`
    : '';
  const cardRef = encodeBookRef(book.id);
  const cardAttrs = bookIdNeedsSafeUrl(book.id)
    ? `data-book-id-ref="${escapeHtml(cardRef)}"`
    : `data-book-id-ref="${escapeHtml(cardRef)}" data-book-id="${id}"`;
  const _libRateClamped = Math.max(0, Math.min(5, Math.floor(Number(book.libRate) || 0)));
  const coverRating = _libRateClamped ? `<span class="cover-rating-wrapper"><span class="cover-rating-badge cover-rating-${_libRateClamped}">${Array.from({ length: _libRateClamped }, () => '<span>★</span>').join('')}</span></span>` : '';
  return `<article class="card" ${cardAttrs}>
    ${batchCb}
    <div class="card-cover-hit"><div class="card-cover">
    <a class="cover" href="${bookPagePath(book.id)}" data-role="cover">
      <img class="cover-image" loading="lazy" decoding="async" draggable="false" src="${apiBookPath(book.id, 'cover-thumb')}" data-cover-src="${apiBookPath(book.id, 'cover-thumb')}" alt="${escapeHtml(uiCoverAlt(book))}">
      <span class="cover-fallback" hidden>
        ${coverFallbackImageHtml()}
        <span class="cover-fallback-overlay"></span>
        <span class="cover-fallback-copy"><span class="cover-fallback-title">${title}</span><span class="cover-fallback-author">${escapeHtml(uiFormatAuthorsLabel(book.authorsList, book.authors) || uiT('book.authorUnknown'))}</span></span>
      </span>
      ${getReadBookIdSet().has(book.id) ? `<span class="read-badge" role="img" aria-label="${escapeHtml(uiT('book.markedRead'))}"></span>` : ''}
      ${coverRating}
    </a>
    </div>
    <div class="card-cover-actions">${downloadMenu}${renderCardCoverSecondaryAction(book, cardAttrs)}</div>
    </div>
    <div class="meta">
      <h3><a href="${bookPagePath(book.id)}">${title}</a></h3>
      ${book.editionCount > 1 ? `<a class="edition-count" href="${bookPagePath(book.id)}">${escapeHtml(uiT('book.editions'))} · ${Number(book.editionCount)}</a>` : ''}
      ${book.sentToEreader ? `<span class="ereader-sent">✓ ${escapeHtml(uiT('yearReview.sent'))}</span>` : ''}
      <div class="author">${book.authors ? uiRenderAuthorLinks(book.authorsList, book.authors, `ajax-a-${book.id}`) : escapeHtml(uiT('book.authorUnknown'))}</div>
      ${bookLangBadgeHtml(book) ? `<div class="card-lang">${bookLangBadgeHtml(book)}</div>` : ''}
      ${showSeries ? `<div class="card-series">${uiRenderSeriesLinks(book.seriesList, `ajax-s-${book.id}`, authorKey)}</div>` : ''}
      ${book.readProgress > 0 ? `<div class="card-read-progress"><div class="read-progress-bar" role="progressbar" aria-valuenow="${Math.round(book.readProgress)}" aria-valuemin="0" aria-valuemax="100"><div class="read-progress-fill" style="width:${Math.round(book.readProgress)}%"></div></div><span class="read-progress-label">${Math.round(book.readProgress)}%</span></div>` : ''}
      ${readLabel
        ? `<div class="card-actions card-actions-read"><a class="button button-primary download-menu-trigger-compact" href="${readPagePath(book.id)}">${READ_BOOK_ICON_SVG}${escapeHtml(readLabel)}</a></div>`
        : ''}
    </div>
  </article>`;
}

function renderListRowHtml(book, { batchSelect = false } = {}) {
  const readLabel = pageReadLabel(book, 'book.read');
  const id = escapeHtml(book.id);
  const title = escapeHtml(book.title || '');
  const ext = escapeHtml(String(book.ext || 'fb2').toUpperCase());
  const langBadge = bookLangBadgeHtml(book);
  const rate = Math.max(0, Math.min(5, Math.floor(Number(book.libRate) || 0)));
  const rating = rate ? `<span class="author-flibusta-rating" title="${rate}">${'★'.repeat(rate)}</span>` : '';
  const authorHtml = book.authors
    ? `<span class="author-flibusta-author muted">${uiRenderAuthorLinks(book.authorsList, book.authors, `ajax-list-a-${book.id}`)}</span>`
    : `<span class="author-flibusta-author muted">${escapeHtml(uiT('book.authorUnknown'))}</span>`;
  const batchCb = batchSelect
    ? `<label class="author-flibusta-batch" title="${escapeHtml(uiT('batch.selectTitle'))}"><input type="checkbox" class="batch-select-cb" id="batch-select-${safeDomIdPart(book.id)}" name="batch-select-${safeDomIdPart(book.id)}" ${bookIdNeedsSafeUrl(book.id) ? `data-batch-book-id-ref="${escapeHtml(encodeBookRef(book.id))}"` : `data-batch-book-id="${id}"`} aria-label="${escapeHtml(uiT('batch.selectAria'))}"></label>`
    : '';
  const sourceFormat = String(book.ext || 'fb2').toLowerCase();
  const formats =
    Array.isArray(book.downloadFormats) && book.downloadFormats.length
      ? book.downloadFormats.map((x) => [x.format, x.label])
      : sourceFormat === 'fb2'
        ? [['fb2', 'FB2'], ['epub2', 'EPUB']]
        : [[sourceFormat, sourceFormat.toUpperCase()]];
  const downloadMenu =
    isPageDownloadAllowed() && formats.length
      ? formats.length === 1
        ? `<a class="button download-menu-trigger download-menu-trigger-compact download-direct-link" href="${downloadBookPath(book.id, `format=${encodeURIComponent(formats[0][0])}`)}">${escapeHtml(uiT('download.label'))}</a>`
        : `<details class="download-menu download-menu-compact">
      <summary class="button download-menu-trigger download-menu-trigger-compact">${escapeHtml(uiT('download.label'))}</summary>
      <div class="download-menu-popover">${formats.map(([f, l]) => `<a class="download-format-link" href="${downloadBookPath(book.id, `format=${encodeURIComponent(f)}`)}">${escapeHtml(l)}</a>`).join('')}</div>
    </details>`
      : '';
  const dl = downloadMenu ? `<span class="author-flibusta-dl">${downloadMenu}</span>` : '';
  const cardRef = encodeBookRef(book.id);
  const bookRefAttr = bookIdNeedsSafeUrl(book.id)
    ? `data-book-id-ref="${escapeHtml(cardRef)}"`
    : `data-book-id-ref="${escapeHtml(cardRef)}" data-book-id="${id}"`;
  const readBtn = !readLabel ? '' : `<a class="button author-flibusta-read" href="${readPagePath(book.id)}" target="_blank" rel="noopener noreferrer">${escapeHtml(readLabel)}</a>`;
  const sendItems = uiSendTargets();
  const emailBtn = sendItems.length === 1
    ? `<button class="button author-flibusta-email" type="button" ${bookRefAttr} ${sendItems[0][0]}>${escapeHtml(sendItems[0][1])}</button>`
    : sendItems.length
      ? `<span class="author-flibusta-dl author-flibusta-send"><details class="download-menu download-menu-compact">
      <summary class="button download-menu-trigger download-menu-trigger-compact">${escapeHtml(uiT('book.send'))}</summary>
      <div class="download-menu-popover">${sendItems.map(([attr, label]) => `<button type="button" class="download-format-link" ${bookRefAttr} ${attr}>${escapeHtml(label)}</button>`).join('')}</div>
    </details></span>`
      : '';
  const actions = `<span class="author-flibusta-actions">${readBtn}${dl}${emailBtn}</span>`;
  const cardAttrs = bookRefAttr;
  return `<li class="author-flibusta-book" ${cardAttrs}>
    ${batchCb}<a class="author-flibusta-title" href="${bookPagePath(book.id)}">${title}</a>
    ${book.sentToEreader ? `<span class="ereader-sent">✓ ${escapeHtml(uiT('yearReview.sent'))}</span>` : ''}
    ${authorHtml}${rating}<span class="muted author-flibusta-meta">${langBadge}${langBadge ? '<span class="author-flibusta-meta-sep">·</span>' : ''}${ext}</span>${actions}
  </li>`;
}

function attachLoadMore() {
  const trigger = document.querySelector('[data-load-more-trigger]');
  const container = document.querySelector('[data-load-more-grid]');
  if (!trigger || !container) return;
  if (trigger.dataset.loadMoreBound === '1') return;
  trigger.dataset.loadMoreBound = '1';

  trigger.disabled = false;
  trigger.textContent = uiT('catalog.loadMore');

  const api = container.dataset.loadMoreApi;
  let page = Number(container.dataset.loadMorePage) || 1;
  const total = Number(container.dataset.loadMoreTotal) || 0;
  const pageSize = Number(container.dataset.loadMorePageSize) || 24;
  const batchSelect = Boolean(container.dataset.batchContext);
  const listMode = container.dataset.loadMoreMode === 'list';
  // Определяем контекст серии из URL API для корректного рендеринга карточек
  let seriesContext = null;
  try {
    const apiUrl = new URL(api, window.location.href);
    if (apiUrl.searchParams.get('facet') === 'series') {
      seriesContext = apiUrl.searchParams.get('value') || null;
    }
  } catch (_) { /* ignore */ }

    const activeFetches = new Set();
  window.addEventListener('pagehide', () => {
    for (const ctrl of activeFetches) { try { ctrl.abort(); } catch {} }
    activeFetches.clear();
  }, { once: true });

  const skeletonHtml = Array.from({ length: 6 }, () => '<div class="skeleton-card"><div class="skeleton-cover"></div><div class="skeleton-line"></div><div class="skeleton-line skeleton-line-short"></div></div>').join('');

  trigger.addEventListener('click', async () => {
    for (const ctrl of activeFetches) { try { ctrl.abort(); } catch {} }
    activeFetches.clear();
    const activeFetch = new AbortController();
    activeFetches.add(activeFetch);
    const { signal } = activeFetch;
    page++;
    trigger.disabled = true;
    trigger.textContent = `${uiT('catalog.loadMore')}...`;
    const grid = listMode ? null : container.querySelector('.grid');
    const list = listMode ? container.querySelector('.author-flibusta-books') : null;
    const skeletons = [];
    if (grid) {
      const tmp = document.createElement('div');
      tmp.innerHTML = skeletonHtml;
      skeletons.push(...tmp.children);
      for (const s of skeletons) grid.appendChild(s);
    }
    try {
      const sep = api.includes('?') ? '&' : '?';
      const r = await fetch(`${api}${sep}page=${page}`, { credentials: 'same-origin', signal });
      if (!r.ok) throw new Error('fetch failed');
      const data = await r.json();
      for (const s of skeletons) s.remove();
      if (listMode && list && data.items?.length) {
        const existingIds = new Set(
          [...list.querySelectorAll('.author-flibusta-book[data-book-id-ref], .author-flibusta-book[data-book-id]')]
            .map((row) => (typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(row) : row.getAttribute('data-book-id')))
            .filter(Boolean)
        );
        const nextItems = [];
        for (const item of data.items) {
          const id = String(item?.id || '');
          if (!id || existingIds.has(id)) continue;
          existingIds.add(id);
          nextItems.push(item);
        }
        const tmp = document.createElement('div');
        tmp.innerHTML = nextItems.map((b) => renderListRowHtml(b, { batchSelect })).join('');
        const newRows = [...tmp.children];
        for (const row of newRows) list.appendChild(row);
        for (const row of newRows) attachDownloadMenus(row);
        if (batchSelect) {
          const scope = container.closest('.batch-select-scope');
          updateBatchCountForScope(scope);
        }
      } else if (grid && data.items?.length) {
        const existingIds = new Set(
          [...grid.querySelectorAll('.card[data-book-id-ref], .card[data-book-id]')]
            .map((card) => (typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(card) : card.getAttribute('data-book-id')))
            .filter(Boolean)
        );
        const nextItems = [];
        for (const item of data.items) {
          const id = String(item?.id || '');
          if (!id || existingIds.has(id)) continue;
          existingIds.add(id);
          nextItems.push(item);
        }
        const tmp = document.createElement('div');
        tmp.innerHTML = nextItems.map((b) => renderCardHtml(b, { batchSelect, seriesContext })).join('');
        const newCards = [...tmp.children];
        for (const card of newCards) grid.appendChild(card);

        const MAX_VISIBLE_CARDS = 500;
        const allCards = grid.querySelectorAll('.card');
        if (allCards.length > MAX_VISIBLE_CARDS) {
          const excess = allCards.length - MAX_VISIBLE_CARDS;
          const toRemove = [...allCards].slice(0, excess);
          for (const el of toRemove) el.remove();
        }

        for (const card of newCards) attachCoverErrorFallback(card);
        for (const card of newCards) attachDownloadMenus(card);
        loadCardDetails(newCards);
        if (batchSelect) {
          const scope = container.closest('.batch-select-scope');
          updateBatchCountForScope(scope);
        }
      }
      if (page * pageSize >= total || !data.items?.length) {
        trigger.remove();
      } else {
        trigger.disabled = false;
        trigger.textContent = uiT('catalog.loadMore');
      }
    } catch (err) {
      page = Math.max(1, page - 1);
      for (const s of skeletons) s.remove();
      if (signal.aborted || (err && err.name === 'AbortError')) {
        trigger.disabled = false;
        trigger.textContent = uiT('catalog.loadMore');
        return;
      }
      trigger.disabled = false;
      trigger.textContent = uiT('catalog.loadMore');
      showToast(uiT('app.loadFailed'), 'error');
    } finally {
      activeFetches.delete(activeFetch);
    }
  });
}

function getBatchZipMax() {
  const n = Number(document.body?.dataset?.batchZipMax);
  return Number.isFinite(n) && n > 0 ? n : 2000;
}

function collectCheckedBatchBookIds(scope) {
  if (!scope) return [];
  return [
    ...new Set(
      [...scope.querySelectorAll('input.batch-select-cb')]
        .filter((c) => c.checked)
        .map((c) => (typeof resolveBatchBookIdFromElement === 'function' ? resolveBatchBookIdFromElement(c) : (c.getAttribute('data-batch-book-id') || c.closest('.card')?.dataset.bookId)))
        .filter(Boolean)
    )
  ];
}

function findBatchFabForScope(scopeEl) {
  if (!scopeEl) return null;
  const scopeId = scopeEl.dataset.batchScopeId;
  if (scopeId) {
    const moved = document.querySelector(`[data-batch-fab][data-batch-scope-id="${scopeId}"]`);
    if (moved) return moved;
  }
  return scopeEl.querySelector('[data-batch-fab]');
}

function ensureBatchFabOnBody(scopeEl) {
  if (!scopeEl) return null;
  let fab = scopeEl.querySelector('[data-batch-fab]');
  if (!fab) return findBatchFabForScope(scopeEl);
  if (!scopeEl.dataset.batchScopeId) {
    scopeEl.dataset.batchScopeId = `bs${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  }
  const scopeId = scopeEl.dataset.batchScopeId;
  fab.dataset.batchScopeId = scopeId;
  if (fab.parentElement !== document.body) {
    document.body.appendChild(fab);
  }
  return fab;
}

function updateBatchCountForScope(scopeEl) {
  if (!scopeEl) return;
  const fab = ensureBatchFabOnBody(scopeEl) || findBatchFabForScope(scopeEl);
  const countEl = (fab || scopeEl).querySelector('[data-batch-selected-count]');
  const cbs = [...scopeEl.querySelectorAll('input.batch-select-cb')];
  const n = cbs.filter((c) => c.checked).length;
  if (countEl) {
    if (n === 0) {
      countEl.textContent = '';
      countEl.hidden = true;
    } else {
      countEl.hidden = false;
      countEl.textContent = uiTp('app.batchSelected', { n });
    }
  }
  if (fab) {
    const show = n > 0;
    if (show) {
      fab.hidden = false;
      fab.classList.add('is-visible');
    } else {
      fab.classList.remove('is-visible');
      fab.hidden = true;
      for (const details of fab.querySelectorAll('details[open]')) details.removeAttribute('open');
    }
    fab.setAttribute('aria-hidden', show ? 'false' : 'true');
  }
  const toggleBtn = scopeEl.querySelector('[data-batch-toggle-select]');
  if (toggleBtn) {
    if (n > 0) {
      toggleBtn.textContent = uiT('app.batchDeselectAll');
      toggleBtn.setAttribute('aria-pressed', 'true');
    } else {
      toggleBtn.textContent = uiT('app.batchSelectAll');
      toggleBtn.setAttribute('aria-pressed', 'false');
    }
  }
}

function getVisibleBatchCheckboxesInScope(scopeEl) {
  const cbs = scopeEl ? [...scopeEl.querySelectorAll('input.batch-select-cb')] : [];
  return cbs.filter((cb) => {
    const row = cb.closest('.card, .author-flibusta-book, .author-facet-standalone-row');
    const host = row || cb;
    return host.offsetParent !== null && host.style.display !== 'none';
  });
}

function syncAuthorFlibustaSeriesCheckboxes(scopeEl) {
  if (!scopeEl) return;
  for (const group of scopeEl.querySelectorAll('.author-flibusta-group')) {
    const seriesCb = group.querySelector('input.author-flibusta-series-cb');
    if (!seriesCb) continue;
    const bookCbs = [...group.querySelectorAll('input.batch-select-cb')];
    if (!bookCbs.length) {
      seriesCb.checked = false;
      seriesCb.indeterminate = false;
      continue;
    }
    const checked = bookCbs.filter((c) => c.checked).length;
    seriesCb.checked = checked > 0 && checked === bookCbs.length;
    seriesCb.indeterminate = checked > 0 && checked < bookCbs.length;
  }
}

function startNativeBatchZipDownload(body) {
  const params = new URLSearchParams();
  if (body.format) params.set('format', String(body.format));
  if (Array.isArray(body.ids) && body.ids.length) params.set('ids', body.ids.join(','));
  if (body.shelf != null) params.set('shelf', String(body.shelf));
  if (body.facet) params.set('facet', String(body.facet));
  if (body.value != null) params.set('value', String(body.value));
  if (body.perBookZip) params.set('perBookZip', '1');
  const qs = params.toString();
  if (qs.length <= 1800) {
    const a = document.createElement('a');
    a.href = `/download/batch?${qs}`;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = '/download/batch';
  form.style.display = 'none';
  const add = (name, value) => {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = String(value);
    form.appendChild(input);
  };
  if (body.format) add('format', body.format);
  if (Array.isArray(body.ids) && body.ids.length) add('ids', body.ids.join(','));
  if (body.shelf != null) add('shelf', body.shelf);
  if (body.facet) add('facet', body.facet);
  if (body.value != null) add('value', body.value);
  if (body.perBookZip) add('perBookZip', '1');
  const csrf = document.querySelector('meta[name="csrf-token"]')?.getAttribute('content');
  if (csrf) add('_csrf', csrf);
  document.body.appendChild(form);
  form.submit();
  form.remove();
}

function attachBatchDownloadSelection() {
  document.querySelectorAll('[data-batch-download-toolbar]').forEach((toolbar) => {
    if (!toolbar.dataset.batchContext) return;

    let ctx;
    try {
      ctx = JSON.parse(toolbar.dataset.batchContext);
    } catch {
      return;
    }

    const scope = toolbar.closest('.batch-select-scope')
      || (toolbar.closest('[data-batch-fab]') && document.querySelector(
        `.batch-select-scope[data-batch-scope-id="${toolbar.closest('[data-batch-fab]').dataset.batchScopeId || ''}"]`
      ));
    if (scope) ensureBatchFabOnBody(scope);

    toolbar.querySelector('[data-batch-select-all]')?.addEventListener('click', () => {
      if (!scope) return;
      const visible = getVisibleBatchCheckboxesInScope(scope);
      const zipMax = getBatchZipMax();
      let k = 0;
      for (const cb of visible) {
        if (k >= zipMax) break;
        cb.checked = true;
        k++;
      }
      if (visible.length > zipMax) {
        showToast(uiTp('app.batchMarkMax', { n: zipMax }), 'info');
      }
      syncAuthorFlibustaSeriesCheckboxes(scope);
      updateBatchCountForScope(scope);
    });

    toolbar.querySelector('[data-batch-toggle-select]')?.addEventListener('click', () => {
      if (!scope) return;
      const checkedNow = [...scope.querySelectorAll('input.batch-select-cb')].filter((c) => c.checked).length;
      if (checkedNow > 0) {
        for (const cb of scope.querySelectorAll('input.batch-select-cb')) cb.checked = false;
      } else {
        for (const cb of scope.querySelectorAll('input.batch-select-cb')) cb.checked = false;
        const visible = getVisibleBatchCheckboxesInScope(scope);
        const zipMax = getBatchZipMax();
        let k = 0;
        for (const cb of visible) {
          if (k >= zipMax) break;
          cb.checked = true;
          k++;
        }
        if (visible.length > zipMax) {
          showToast(uiTp('app.batchMarkMax', { n: zipMax }), 'info');
        }
      }
      syncAuthorFlibustaSeriesCheckboxes(scope);
      updateBatchCountForScope(scope);
    });

    toolbar.querySelector('[data-batch-clear-select]')?.addEventListener('click', () => {
      if (!scope) return;
      for (const cb of scope.querySelectorAll('input.batch-select-cb')) cb.checked = false;
      syncAuthorFlibustaSeriesCheckboxes(scope);
      updateBatchCountForScope(scope);
    });

    toolbar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-batch-download-selected-format]');
      if (!btn) return;
      e.preventDefault();
      if (!scope) return;
      const format = btn.getAttribute('data-batch-download-selected-format') || '';
      const ids = collectCheckedBatchBookIds(scope);
      if (!ids.length) {
        showToast(uiT('app.batchSelectAtLeastOne'), 'error');
        return;
      }
      const zipMax = getBatchZipMax();
      if (ids.length > zipMax) {
        showToast(uiTp('app.batchDownloadMax', { n: zipMax }), 'error');
        return;
      }
      const body = { format, ids };
      if (ctx.shelf != null && Number(ctx.shelf) > 0) {
        body.shelf = Number(ctx.shelf);
      } else if (ctx.adhoc !== true) {
        body.facet = ctx.facet;
        body.value = ctx.value;
      }
      if (toolbar.querySelector('[data-batch-per-book-zip]')?.checked) {
        body.perBookZip = true;
      }
      startNativeBatchZipDownload(body);
      showToast(uiT('app.batchDownloadStarted'), 'info');
      const details = btn.closest('details');
      if (details) details.removeAttribute('open');
    });

    if (scope) updateBatchCountForScope(scope);
  });

  document.addEventListener('change', (e) => {
    if (!e.target || !e.target.classList) return;
    const scope = e.target.closest('.batch-select-scope');

    if (e.target.classList.contains('author-flibusta-series-cb')) {
      const group = e.target.closest('.author-flibusta-group');
      if (!group || !scope) return;
      const bookCbs = [...group.querySelectorAll('input.batch-select-cb')];
      const selectedInGroup = bookCbs.filter((c) => c.checked).length;
      /*
       * Partial select (e.g. series over the ZIP cap) leaves the series box indeterminate.
       * A click then becomes checked=true, which used to try selecting again and
       * made it impossible to clear. Any selection in the group → clear; none → select.
       */
      const clearGroup = selectedInGroup > 0;
      e.target.indeterminate = false;
      if (clearGroup) {
        for (const cb of bookCbs) cb.checked = false;
      } else {
        let checkedInScope = [...scope.querySelectorAll('input.batch-select-cb')]
          .filter((c) => c.checked).length;
        const zipMax = getBatchZipMax();
        let marked = 0;
        for (const cb of bookCbs) {
          if (cb.checked) continue;
          if (checkedInScope >= zipMax) {
            if (marked === 0) {
              showToast(uiTp('app.batchDownloadMaxShort', { n: zipMax }), 'error');
            } else {
              showToast(uiTp('app.batchMarkMax', { n: zipMax }), 'info');
            }
            break;
          }
          cb.checked = true;
          checkedInScope += 1;
          marked += 1;
        }
      }
      syncAuthorFlibustaSeriesCheckboxes(scope);
      updateBatchCountForScope(scope);
      return;
    }

    if (!e.target.classList.contains('batch-select-cb')) return;
    if (e.target.checked && scope) {
      const checked = [...scope.querySelectorAll('input.batch-select-cb')].filter((c) => c.checked).length;
      const zipMax = getBatchZipMax();
      if (checked > zipMax) {
        e.target.checked = false;
        showToast(uiTp('app.batchDownloadMaxShort', { n: zipMax }), 'error');
      }
    }
    syncAuthorFlibustaSeriesCheckboxes(scope);
    updateBatchCountForScope(scope);
  });
}

/**
 * Страницы /facet/* часто попадают в bfcache при «назад» из книги/серии.
 * Вместо полной перезагрузки сбрасываем состояние кнопки «ещё» и переподписываем
 * обработчики — bfcache восстанавливает DOM мгновенно, а fetch-переменные
 * остаются прерванными (abort при pagehide).
 */
function attachBfCacheFacetReload() {
  window.addEventListener('pageshow', (ev) => {
    if (!ev.persisted) return;
    const p = window.location.pathname || '';
    if (p.startsWith('/facet/')) {
      const trigger = document.querySelector('[data-load-more-trigger]');
      if (trigger) {
        trigger.disabled = false;
        trigger.dataset.loadMoreBound = '';
      }
      attachLoadMore();
      loadCardDetails();
    }
  });
}

function attachScrollToTop() {
  const button = document.querySelector('[data-scroll-top]');
  if (!button) {
    return;
  }

  const toggle = () => {
    button.classList.toggle('scroll-to-top-visible', window.scrollY > 400);
  };

  window.addEventListener('scroll', toggle, { passive: true });
  toggle();

  button.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
}

function attachShelfActions() {
  const createForm = document.querySelector('[data-shelf-create]');
  if (createForm) {
    const input = createForm.querySelector('input[name="name"]');
    const toggle = createForm.querySelector('[data-shelf-create-toggle]');
    const setOpen = (open) => {
      createForm.classList.toggle('is-open', open);
      toggle?.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (input) {
        input.tabIndex = open ? 0 : -1;
        input.setAttribute('aria-hidden', open ? 'false' : 'true');
      }
      if (open) requestAnimationFrame(() => input?.focus());
    };
    toggle?.addEventListener('click', () => {
      if (!createForm.classList.contains('is-open')) {
        setOpen(true);
        return;
      }
      if (!(input?.value || '').trim()) {
        setOpen(false);
        return;
      }
      if (typeof createForm.requestSubmit === 'function') createForm.requestSubmit();
      else createForm.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
    document.addEventListener('pointerdown', (event) => {
      if (!createForm.classList.contains('is-open')) return;
      if (event.target instanceof Node && createForm.contains(event.target)) return;
      setOpen(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && createForm.classList.contains('is-open')) {
        setOpen(false);
        toggle?.focus();
      }
    });
    createForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!createForm.classList.contains('is-open')) {
        setOpen(true);
        return;
      }
      const name = (input?.value || '').trim();
      if (!name) {
        input?.focus();
        return;
      }
      try {
        const res = await fetch('/api/shelves', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ name })
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          showToast(data.error || uiT('app.shelfCreateError'), 'error');
          return;
        }
        showToast(uiT('app.shelfCreated'), 'success');
        window.location.reload();
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    });
  }

  for (const row of document.querySelectorAll('.table-row-clickable[data-href]')) {
    row.addEventListener('click', (e) => {
      if (e.target.closest('button, a, input, [data-sort-handle]')) return;
      window.location.href = row.dataset.href;
    });
  }

  for (const btn of document.querySelectorAll('[data-shelf-delete]')) {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const id = btn.dataset.shelfDelete;
      const name = btn.dataset.shelfName || '';
      const description = btn.dataset.shelfDescription || '';
      if (!await confirmAction(uiTp('app.shelfDeleteConfirm', { name }), { danger: true })) return;
      let bookIds = [];
      try {
        const booksRes = await fetch(`/api/shelves/${encodeURIComponent(id)}/books`, { credentials: 'same-origin' });
        if (await handleAuthRequired(booksRes)) return;
        if (booksRes.ok) {
          const books = await booksRes.json();
          bookIds = Array.isArray(books) ? books.map((b) => b.id) : [];
        }
      } catch { /* без списка книг отмена создаст пустую полку */ }
      try {
        const delRes = await fetch(`/api/shelves/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'same-origin' });
        if (await handleAuthRequired(delRes)) return;
        if (!delRes.ok) {
          showToast(uiT('app.shelfDeleteFail'), 'error');
          return;
        }
        const row = btn.closest('[data-shelf-row]');
        if (!row) {
          showToast(uiT('app.shelfDeleted'), 'success');
          return;
        }
        const wasShared = row.querySelector('form[action$="/shared"] [aria-pressed="true"]') !== null;
        const wasOnHome = row.querySelector('form[action$="/home"] [aria-pressed="true"]') !== null;
        row.style.display = 'none';
        const removeTimer = window.setTimeout(() => {
          if (row.style.display === 'none') row.remove();
        }, 5500);
        showToast(uiT('app.shelfDeleted'), 'success', {
          actionLabel: uiT('app.undo'),
          duration: 5000,
          onAction: () => {
            window.clearTimeout(removeTimer);
            row.style.display = '';
            void (async () => {
              try {
                const createRes = await fetch('/api/shelves', {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ name, description })
                });
                if (await handleAuthRequired(createRes)) return;
                if (!createRes.ok) {
                  const data = await createRes.json().catch(() => ({}));
                  row.style.display = 'none';
                  showToast(data.error || uiT('app.shelfRestoreFail'), 'error');
                  return;
                }
                const data = await createRes.json();
                const newId = data.id;
                for (const bookId of bookIds) {
                  await fetch(`/api/shelves/${newId}/books`, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ bookId })
                  });
                }
                if (wasShared) {
                  await fetch(`/api/shelves/${newId}/shared`, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ on: true })
                  });
                }
                if (wasOnHome) {
                  await fetch(`/api/shelves/${newId}/home`, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ on: true })
                  });
                }
                row.setAttribute('data-shelf-row', String(newId));
                row.setAttribute('data-sort-key', `shelf:${newId}`);
                row.dataset.href = `/shelves/${newId}`;
                row.querySelector('.shelf-row-link')?.setAttribute('href', `/shelves/${newId}`);
                row.querySelector('form[action$="/shared"]')?.setAttribute('action', `/shelves/${newId}/shared`);
                row.querySelector('form[action$="/home"]')?.setAttribute('action', `/shelves/${newId}/home`);
                btn.dataset.shelfDelete = String(newId);
              } catch {
                row.style.display = 'none';
                showToast(uiT('app.networkError'), 'error');
              }
            })();
          }
        });
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    });
  }

  for (const btn of document.querySelectorAll('[data-shelf-remove-book]')) {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const bookId = btn.dataset.shelfRemoveBook;
      const shelfId = btn.dataset.shelfId;
      if (!bookId || !shelfId) return;

      const card = btn.closest('.card');
      const title = (card?.querySelector('h3 a')?.textContent || '').trim();
      const msg = title ? uiTp('app.removeFromShelfConfirm', { title }) : uiT('app.removeFromShelfConfirmShort');
      if (!await confirmAction(msg, { danger: true })) return;

      try {
        const res = await fetch(`/api/shelves/${encodeURIComponent(shelfId)}/books/${encodeURIComponent(bookId)}`, { method: 'DELETE', credentials: 'same-origin' });
        if (await handleAuthRequired(res)) return;
        if (!res.ok) {
          showToast(uiT('app.removeFromShelfFail'), 'error');
          return;
        }
        if (card) {
          card.dataset.pendingShelfRemove = '1';
          card.style.display = 'none';
          const removeTimer = window.setTimeout(() => {
            if (card.dataset.pendingShelfRemove === '1' && card.style.display === 'none') {
              const grid = card.parentElement;
              card.remove();
              if (grid && !grid.querySelector('.card') && document.querySelector('.pagination')) {
                window.location.reload();
              }
            }
          }, 5500);
          showToast(uiT('app.removedFromShelf'), 'success', {
            actionLabel: uiT('app.undo'),
            duration: 5000,
            onAction: () => {
              window.clearTimeout(removeTimer);
              delete card.dataset.pendingShelfRemove;
              void (async () => {
                try {
                  const r = await fetch(`/api/shelves/${encodeURIComponent(shelfId)}/books`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'same-origin',
                    body: JSON.stringify({ bookId })
                  });
                  if (await handleAuthRequired(r)) return;
                  if (!r.ok) {
                    card.dataset.pendingShelfRemove = '1';
                    card.style.display = 'none';
                    showToast(uiT('app.restoreToShelfFail'), 'error');
                    return;
                  }
                  card.style.display = '';
                } catch {
                  card.dataset.pendingShelfRemove = '1';
                  card.style.display = 'none';
                  showToast(uiT('app.networkError'), 'error');
                }
              })();
            }
          });
          return;
        }
        showToast(uiT('app.removedFromShelf'), 'success');
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    });
  }
}

function attachBookIllustrationLightbox() {
  const links = [...document.querySelectorAll('[data-illustration-link]')];
  if (!links.length) return;

  const urls = links.map((a) => a.getAttribute('href') || '').filter(Boolean);
  if (!urls.length) return;

  const openAt = (startIndex) => {
    const total = urls.length;
    let index = Math.min(Math.max(0, startIndex), total - 1);
    const html = `
      <div class="modal-header">
        <span>${escapeHtml(uiT('book.illustrations'))}</span>
        <button type="button" class="modal-close" aria-label="${escapeHtml(uiT('reader.close'))}">&times;</button>
      </div>
      <div class="illustration-lightbox-body">
        <button type="button" class="button illustration-lightbox-nav illustration-lightbox-nav-prev" data-illustration-prev aria-label="${escapeHtml(uiT('book.lightboxPrev'))}">‹</button>
        <div class="illustration-lightbox-stage">
          <img class="illustration-lightbox-image" data-illustration-image alt="">
        </div>
        <button type="button" class="button illustration-lightbox-nav illustration-lightbox-nav-next" data-illustration-next aria-label="${escapeHtml(uiT('book.lightboxNext'))}">›</button>
      </div>
      <div class="illustration-lightbox-meta">
        <span class="muted" data-illustration-counter></span>
      </div>
    `;
    const modal = openModal(html, { title: uiT('book.illustrations') });
    const panel = modal.overlay.querySelector('.modal-panel');
    if (!panel) return;
    panel.classList.add('illustration-lightbox-panel');
    const image = panel.querySelector('[data-illustration-image]');
    const counter = panel.querySelector('[data-illustration-counter]');
    const prevBtn = panel.querySelector('[data-illustration-prev]');
    const nextBtn = panel.querySelector('[data-illustration-next]');
    if (!image || !counter || !prevBtn || !nextBtn) return;

    const render = () => {
      image.setAttribute('src', urls[index]);
      counter.textContent = uiTp('book.lightboxCounter', { current: index + 1, total });
      prevBtn.disabled = total <= 1;
      nextBtn.disabled = total <= 1;
    };

    prevBtn.addEventListener('click', () => {
      index = (index - 1 + total) % total;
      render();
    });
    nextBtn.addEventListener('click', () => {
      index = (index + 1) % total;
      render();
    });

    const keyHandler = (event) => {
      if (!document.body.contains(modal.overlay)) {
        document.removeEventListener('keydown', keyHandler, true);
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        index = (index - 1 + total) % total;
        render();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        index = (index + 1) % total;
        render();
      }
    };
    document.addEventListener('keydown', keyHandler, true);
    render();
  };

  links.forEach((a, idx) => {
    a.addEventListener('click', (event) => {
      event.preventDefault();
      openAt(idx);
    });
  });
}

function listFocusableNodes(root) {
  if (!root) return [];
  return [...root.querySelectorAll('a[href],button:not([disabled]),textarea,input,select,[tabindex]:not([tabindex="-1"])')]
    .filter((el) => {
      if (!(el instanceof HTMLElement)) return false;
      if (el.hidden) return false;
      if (el.getAttribute('aria-hidden') === 'true') return false;
      return el.offsetParent !== null || el === document.activeElement;
    });
}

let activeModalClose = null;

function openModal(html, options = {}) {
  const { beforeClose, title = uiT('app.modalConfirmTitle') } = options;
  while (activeModalClose) activeModalClose();
  const existing = document.querySelector('.modal-overlay');
  if (existing) existing.remove();
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `<div class="modal-panel">${html}</div>`;
  document.body.appendChild(overlay);
  const panel = overlay.querySelector('.modal-panel');
  if (panel) {
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    const heading = panel.querySelector('.modal-header span');
    if (heading) {
      if (!heading.id) heading.id = `modal-title-${Date.now()}`;
      panel.setAttribute('aria-labelledby', heading.id);
    } else {
      panel.setAttribute('aria-label', title);
    }
    const desc = panel.querySelector('.modal-form p, .modal-shelf-hint, .modal-list-empty');
    if (desc) {
      if (!desc.id) desc.id = `modal-desc-${Date.now()}`;
      panel.setAttribute('aria-describedby', desc.id);
    }
    const closeBtn = panel.querySelector('.modal-close');
    if (closeBtn && !closeBtn.getAttribute('aria-label')) {
      closeBtn.setAttribute('aria-label', uiT('app.modalCancel'));
    }
  }

  let closed = false;
  const forceClose = () => {
    if (closed) return;
    closed = true;
    if (activeModalClose === forceClose) activeModalClose = null;
    overlay.remove();
    document.removeEventListener('keydown', modalKeyHandler, true);
    if (previousFocus && previousFocus.isConnected) previousFocus.focus();
  };
  activeModalClose = forceClose;

  async function tryClose() {
    if (closed || activeModalClose !== forceClose) return;
    if (beforeClose) {
      const ok = await Promise.resolve(beforeClose());
      if (ok === false) return;
    }
    forceClose();
  }

  function modalKeyHandler(e) {
    if (activeModalClose !== forceClose) return;
    if (e.key === 'Escape') {
      void tryClose();
      return;
    }
    if (e.key !== 'Tab') return;
    const focusables = listFocusableNodes(panel);
    if (!focusables.length) {
      e.preventDefault();
      panel?.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  overlay.querySelector('.modal-close')?.addEventListener('click', () => { void tryClose(); });
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) void tryClose();
  });
  document.addEventListener('keydown', modalKeyHandler, true);
  const focusables = listFocusableNodes(panel);
  if (focusables.length) {
    focusables[0].focus();
  } else {
    panel?.setAttribute('tabindex', '-1');
    panel?.focus();
  }

  return { overlay, close: tryClose, forceClose };
}

function confirmAction(message, { danger = false, stacked = false } = {}) {
  return new Promise((resolve) => {
    if (!stacked) {
      while (activeModalClose) activeModalClose();
    }
    const parentClose = stacked ? activeModalClose : null;
    const parentOverlay = parentClose ? [...document.querySelectorAll('.modal-overlay')].at(-1) : null;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (parentOverlay) parentOverlay.inert = true;

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `<div class="modal-panel">
      <div class="modal-header"><span id="confirm-modal-title">${escapeHtml(uiT('app.modalConfirmTitle'))}</span><button class="modal-close" aria-label="${escapeHtml(uiT('app.modalCancel'))}">&times;</button></div>
      <div class="modal-form"><p id="confirm-modal-desc" style="margin:0;font-size:14px;">${escapeHtml(message)}</p></div>
      <div class="confirm-modal-actions">
        <button class="button confirm-modal-cancel">${escapeHtml(uiT('app.modalCancel'))}</button>
        <button class="button ${danger ? 'confirm-modal-danger' : 'confirm-modal-ok'}">${escapeHtml(uiT('app.modalOk'))}</button>
      </div>
    </div>`;
    document.body.appendChild(overlay);
    const panel = overlay.querySelector('.modal-panel');
    panel?.setAttribute('role', 'dialog');
    panel?.setAttribute('aria-modal', 'true');
    panel?.setAttribute('aria-labelledby', 'confirm-modal-title');
    panel?.setAttribute('aria-describedby', 'confirm-modal-desc');

    let resolved = false;
    function keyHandler(e) {
      if (activeModalClose !== cancelClose) return;
      if (e.key === 'Escape') {
        close(false);
        return;
      }
      if (e.key !== 'Tab') return;
      const focusables = listFocusableNodes(panel);
      if (!focusables.length) {
        e.preventDefault();
        panel?.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
    const close = (val) => {
      if (resolved) return;
      resolved = true;
      if (activeModalClose === cancelClose) activeModalClose = parentClose;
      if (parentOverlay) parentOverlay.inert = false;
      overlay.remove();
      document.removeEventListener('keydown', keyHandler, true);
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
      resolve(val);
    };
    const cancelClose = () => close(false);
    activeModalClose = cancelClose;
    overlay.querySelector('.confirm-modal-cancel').addEventListener('click', () => close(false));
    overlay.querySelector('.confirm-modal-ok, .confirm-modal-danger')?.addEventListener('click', () => close(true));
    overlay.querySelector('.modal-close').addEventListener('click', () => close(false));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(false); });
    document.addEventListener('keydown', keyHandler, true);
    const focusables = listFocusableNodes(panel);
    if (focusables.length) {
      focusables[0].focus();
    } else {
      panel?.setAttribute('tabindex', '-1');
      panel?.focus();
    }
  });
}

async function openAddToShelfPicker(bookIds, { series = '' } = {}) {
  const ids = [...new Set(bookIds.map(String).filter(Boolean))];
  if (!ids.length && !series) return;
  // Declared before the first use: reading it earlier threw a ReferenceError and the picker never opened.
  const isMulti = Boolean(series) || ids.length > 1;

  try {
    let shelves;
    if (!isMulti) {
      const res = await fetch(`/api/book-shelves/${ids[0]}`, { credentials: 'same-origin' });
      if (!res.ok) {
        showToast(uiT('app.shelvesLoadFail'), 'error');
        return;
      }
      shelves = await res.json();
    } else {
      const res = await fetch('/api/shelves', { credentials: 'same-origin' });
      if (!res.ok) {
        showToast(uiT('app.shelvesLoadFail'), 'error');
        return;
      }
      const raw = await res.json();
      shelves = Array.isArray(raw) ? raw.map((s) => ({ id: s.id, name: s.name, hasBook: false })) : [];
    }

    const initialShelfState = new Map(shelves.map((s) => [String(s.id), Boolean(s.hasBook)]));
    const hint = series
      ? `<p class="modal-shelf-hint muted">${escapeHtml(uiT('series.shelfHint'))}</p>`
      : isMulti
      ? `<p class="modal-shelf-hint muted">${uiTp('app.shelfModalMultiHint', { n: ids.length })}</p>`
      : `<p class="modal-shelf-hint muted">${escapeHtml(uiT('app.shelfModalHint'))}</p>`;

    const { overlay, close, forceClose } = openModal(
      `
          <div class="modal-header">
            <span>${escapeHtml(uiT('app.shelfModalTitle'))}</span>
            <button type="button" class="modal-close">&times;</button>
          </div>
          ${hint}
          <div class="modal-list">
            ${shelves.length ? shelves.map((s) => `
              <label class="modal-list-item">
                <div class="modal-list-item-content">
                  <input type="checkbox" id="shelf-toggle-${safeDomIdPart(s.id)}" name="shelfToggle_${safeDomIdPart(s.id)}" value="${escapeHtml(String(s.id))}" data-shelf-toggle="${s.id}" ${s.hasBook ? 'checked' : ''}>
                  <span>${escapeHtml(s.name)}</span>
                </div>
              </label>
            `).join('') : `<div class="modal-list-empty">${escapeHtml(uiT('app.shelfModalEmpty'))}</div>`}
          </div>
          <form class="modal-inline-form" data-shelf-create-inline>
            <input type="text" id="modal-new-shelf-name" name="newShelfName" placeholder="${escapeHtml(uiT('app.shelfNewPlaceholder'))}" autocomplete="off" required>
            <button type="submit">${escapeHtml(isMulti ? uiT('app.shelfCreateAndAddMulti') : uiT('app.shelfCreateAndAdd'))}</button>
          </form>
          <div class="modal-shelf-footer">
            <button type="button" class="button modal-shelf-cancel">${escapeHtml(uiT('app.modalCancel'))}</button>
            <button type="button" class="button modal-shelf-done">${escapeHtml(uiT('app.shelfModalDone'))}</button>
          </div>
        `,
      {
        beforeClose: async () => {
          const root = document.querySelector('.modal-overlay');
          if (!root) return true;
          const dirty = [...root.querySelectorAll('[data-shelf-toggle]')].some((cb) => {
            const id = String(cb.dataset.shelfToggle);
            return cb.checked !== (initialShelfState.get(id) ?? false);
          });
          if (!dirty) return true;
          return confirmAction(uiT('app.closeWithoutSave'), { stacked: true });
        }
      }
    );

    async function applyShelfPickerSelections() {
      if (isMulti) {
        const shelfIds = [...overlay.querySelectorAll('[data-shelf-toggle]:checked')].map((cb) => Number(cb.dataset.shelfToggle));
        if (!shelfIds.length) return true;
        try {
          const r = await fetch('/api/shelves/batch-add-books', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(series ? { shelfIds, series } : { shelfIds, bookIds: ids })
          });
          if (await handleAuthRequired(r)) return false;
          if (!r.ok) {
            const d = await r.json().catch(() => ({}));
            showToast(d.error || uiT('app.saveFailed'), 'error');
            return false;
          }
          const data = await r.json().catch(() => ({}));
          showToast(typeof data.added === 'number' && data.added > 0 ? uiTp('app.addedCount', { n: data.added }) : uiT('app.noChanges'), 'success');
          return true;
        } catch {
          showToast(uiT('app.networkError'), 'error');
          return false;
        }
      }

      const bookId = ids[0];
      const ops = [];
      for (const cb of overlay.querySelectorAll('[data-shelf-toggle]')) {
        const shelfId = cb.dataset.shelfToggle;
        const want = cb.checked;
        const was = initialShelfState.get(String(shelfId)) ?? false;
        if (want === was) continue;
        if (want) {
          ops.push(
            fetch(`/api/shelves/${encodeURIComponent(shelfId)}/books`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({ bookId })
            }).then(async (r) => {
              if (await handleAuthRequired(r)) return;
              if (!r.ok) throw new Error('save');
            })
          );
        } else {
          ops.push(
            fetch(`/api/shelves/${encodeURIComponent(shelfId)}/books/${encodeURIComponent(bookId)}`, { method: 'DELETE', credentials: 'same-origin' }).then(async (r) => {
              if (await handleAuthRequired(r)) return;
              if (!r.ok) throw new Error('save');
            })
          );
        }
      }
      if (!ops.length) return true;
      try {
        await Promise.all(ops);
        showToast(uiT('app.shelvesUpdated'), 'success');
        return true;
      } catch {
        showToast(uiT('app.saveFailed'), 'error');
        return false;
      }
    }

    overlay.querySelector('.modal-shelf-done').addEventListener('click', async () => {
      const ok = await applyShelfPickerSelections();
      if (ok) forceClose();
    });

    overlay.querySelector('.modal-shelf-cancel').addEventListener('click', () => {
      void close();
    });

    overlay.querySelector('[data-shelf-create-inline]').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = e.target.querySelector('input');
      const name = (input?.value || '').trim();
      if (!name) return;
      const doneBtn = overlay.querySelector('.modal-shelf-done');
      const subBtn = e.target.querySelector('button[type="submit"]');
      doneBtn.disabled = true;
      subBtn.disabled = true;
      try {
        if (!(await applyShelfPickerSelections())) {
          doneBtn.disabled = false;
          subBtn.disabled = false;
          return;
        }
        const createRes = await fetch('/api/shelves', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ name })
        });
        if (!createRes.ok) {
          const d = await createRes.json().catch(() => ({}));
          showToast(d.error || uiT('app.errorShort'), 'error');
          doneBtn.disabled = false;
          subBtn.disabled = false;
          return;
        }
        const data = await createRes.json();
        const addRes = isMulti
          ? await fetch('/api/shelves/batch-add-books', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify(series ? { shelfIds: [data.id], series } : { shelfIds: [data.id], bookIds: ids })
            })
          : await fetch(`/api/shelves/${data.id}/books`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({ bookId: ids[0] })
            });
        if (!addRes.ok) {
          showToast(isMulti ? uiT('app.shelfCreatedAddBooksFail') : uiT('app.shelfCreatedAddBookFail'), 'error');
          forceClose();
          return;
        }
        if (isMulti) {
          const ad = await addRes.json().catch(() => ({}));
          showToast(uiTp('app.shelfAddedBooks', { name, n: ad.added ?? 0 }), 'success');
        } else {
          showToast(uiTp('app.shelfAddedBook', { name }), 'success');
        }
        forceClose();
      } catch {
        showToast(uiT('app.networkError'), 'error');
        doneBtn.disabled = false;
        subBtn.disabled = false;
      }
    });
  } catch {
    showToast(uiT('app.networkError'), 'error');
  }
}

function attachAddToShelfButtons() {
  for (const btn of document.querySelectorAll('[data-add-to-shelf]')) {
    btn.addEventListener('click', async () => {
      const bookId = typeof resolveBookIdFromElement === 'function' ? resolveBookIdFromElement(btn) : (btn.dataset.addToShelf ? decodeURIComponent(btn.dataset.addToShelf).replace(/\uFFFD/g, '\0') : null);
      if (!bookId) return;
      await openAddToShelfPicker([bookId]);
    });
  }
  for (const btn of document.querySelectorAll('[data-add-series-to-shelf]')) {
    btn.addEventListener('click', () => openAddToShelfPicker([], { series: btn.dataset.addSeriesToShelf }));
  }
}

const EREADER_FORMAT_KEY = 'ereader-format';

function readLastEreaderFormat() {
  try { return localStorage.getItem(EREADER_FORMAT_KEY) || ''; } catch { return ''; }
}

function rememberEreaderFormat(format) {
  try { localStorage.setItem(EREADER_FORMAT_KEY, String(format || '')); } catch { /* private mode */ }
}

function markEreaderSent(ids) {
  const sent = new Set(ids);
  for (const card of document.querySelectorAll('.card, .author-flibusta-book')) {
    if (!sent.has(resolveBookIdFromElement(card)) || card.querySelector('.ereader-sent')) continue;
    const label = document.createElement('span');
    label.className = 'ereader-sent';
    label.textContent = '✓ ' + uiT('yearReview.sent');
    card.querySelector('.meta h3, .author-flibusta-title')?.after(label);
  }
}

function attachSendToEreader() {
  if (attachSendToEreader._bound) return;
  attachSendToEreader._bound = true;

  document.addEventListener('click', async (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-send-to-ereader]') : null;
    if (!btn) return;
    // Batch format buttons use a different handler.
    if (btn.hasAttribute('data-batch-email-format')) return;
    const sendMenu = btn.closest('details.download-menu');
    if (sendMenu) sendMenu.open = false;

    const bookId = typeof resolveBookIdFromElement === 'function'
      ? resolveBookIdFromElement(btn)
      : (btn.dataset.sendToEreader ? decodeURIComponent(btn.dataset.sendToEreader).replace(/\uFFFD/g, '\0') : null);
    if (!bookId) return;

    try {
      const emailRes = await fetch('/api/ereader-email', { credentials: 'same-origin' });
      if (!emailRes.ok) throw new Error('HTTP ' + emailRes.status);
      const emailData = await emailRes.json();
      const ereaderEmail = emailData.email || '';

      if (!ereaderEmail) {
        openModal(`
          <div class="modal-header">
            <span>${escapeHtml(uiT('app.emailSendTitle'))}</span>
            <button type="button" class="modal-close">&times;</button>
          </div>
          <div class="modal-form">
            <p>${escapeHtml(uiT('app.emailNotConfigured'))}</p>
            <p style="margin-top:8px;"><a href="/profile#settings" style="color:var(--accent);">${escapeHtml(uiT('app.emailProfileHint'))}</a>${escapeHtml(uiT('app.emailProfileHintSuffix'))}</p>
          </div>
        `);
        return;
      }

      const { overlay, forceClose } = openModal(`
        <div class="modal-header">
          <span>${escapeHtml(uiT('app.emailSendTitle'))}</span>
          <button type="button" class="modal-close">&times;</button>
        </div>
        <form class="modal-form" data-ereader-form>
          <div>
            <div class="modal-form-hint" style="margin-bottom:8px;">${escapeHtml(uiT('app.emailSendTo'))} <strong>${escapeHtml(ereaderEmail)}</strong></div>
          </div>
          <div>
            <label>${escapeHtml(uiT('app.emailBookFormat'))}</label>
            <select name="format">
              <option value="epub2">EPUB</option>
              <option value="epub3">EPUB3</option>
              <option value="kepub">KEPUB (Kobo)</option>
              <option value="kfx">KFX (Kindle)</option>
              <option value="azw8">AZW8 (Kindle)</option>
              <option value="azw3">AZW3</option>
              <option value="fb2">FB2</option>
              <option value="fb2zip">FB2.ZIP</option>
            </select>
          </div>
          <button type="submit" class="modal-form-submit">${escapeHtml(uiT('app.emailSendBtn'))}</button>
        </form>
      `);

      const formatSelect = overlay.querySelector('select[name="format"]');
      const lastFormat = readLastEreaderFormat();
      if (lastFormat && [...formatSelect.options].some((o) => o.value === lastFormat)) {
        formatSelect.value = lastFormat;
      }

      overlay.querySelector('[data-ereader-form]').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const format = formatSelect.value;
        rememberEreaderFormat(format);
        const submitBtn = overlay.querySelector('.modal-form-submit');
        submitBtn.disabled = true;
        submitBtn.textContent = uiT('app.emailSending');
        try {
          const res = await fetch(apiSendToEreaderPath(bookId), { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ format }) });
          const data = await res.json();
          if (res.ok) {
            markEreaderSent([bookId]);
            showToast(data.message || uiT('app.emailSent'), 'success');
            forceClose();
          } else {
            showToast(data.error || uiT('app.emailSendError'), 'error');
            submitBtn.disabled = false;
            submitBtn.textContent = uiT('app.emailSendBtn');
          }
        } catch {
          showToast(uiT('app.networkError'), 'error');
          submitBtn.disabled = false;
          submitBtn.textContent = uiT('app.emailSendBtn');
        }
      });
    } catch { showToast(uiT('app.networkError'), 'error'); }
  });
}

function attachSendToTelegram() {
  if (attachSendToTelegram._bound) return;
  attachSendToTelegram._bound = true;

  document.addEventListener('click', async (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-send-to-telegram]') : null;
    if (!btn || btn.disabled) return;
    const sendMenu = btn.closest('details.download-menu');
    if (sendMenu) sendMenu.open = false;
    const bookId = typeof resolveBookIdFromElement === 'function'
      ? resolveBookIdFromElement(btn)
      : (btn.dataset.sendToTelegram ? decodeURIComponent(btn.dataset.sendToTelegram).replace(/\uFFFD/g, '\0') : null);
    if (!bookId) return;

    const origHtml = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = uiT('telegram.sending');
    try {
      const res = await fetch(apiSendToTelegramPath(bookId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({})
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        showToast(data.message || uiT('telegram.sentOk'), 'success');
      } else if (data.code === 'TELEGRAM_NOT_LINKED') {
        openModal(`
          <div class="modal-header">
            <span>${escapeHtml(uiT('telegram.sendToTelegram'))}</span>
            <button type="button" class="modal-close">&times;</button>
          </div>
          <div class="modal-form">
            <p>${escapeHtml(uiT('telegram.linkPrompt'))}</p>
            <p style="margin-top:8px;"><a href="${escapeHtml(data.linkUrl || '/profile#settings')}" style="color:var(--accent);">${escapeHtml(uiT('telegram.linkBtn'))}</a></p>
          </div>
        `);
      } else {
        showToast(data.error || uiT('telegram.sendFailed'), 'error');
      }
    } catch {
      showToast(uiT('app.networkError'), 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = origHtml;
    }
  });
}

/** Выбранные книги для меню «Отправить» панели выбора: { ctx, ids } или null. */
function collectBatchSendSelection(menu) {
  const fab = menu.closest('[data-batch-fab]');
  const scope = menu.closest('.batch-select-scope')
    || (fab?.dataset.batchScopeId
      ? document.querySelector(`.batch-select-scope[data-batch-scope-id="${fab.dataset.batchScopeId}"]`)
      : null);
  if (!scope) return null;

  let ctx;
  try {
    ctx = JSON.parse(menu.dataset.batchEreaderParams || '{}');
  } catch {
    return null;
  }

  const ids = [...scope.querySelectorAll('input.batch-select-cb')]
    .filter((c) => c.checked)
    .map((c) => (typeof resolveBatchBookIdFromElement === 'function' ? resolveBatchBookIdFromElement(c) : (c.getAttribute('data-batch-book-id') || c.closest('.card')?.dataset.bookId)))
    .filter(Boolean);
  return { ctx, ids };
}

function attachSendBatchToEreader() {
  if (attachSendBatchToEreader._bound) return;
  attachSendBatchToEreader._bound = true;

  document.addEventListener('toggle', (e) => {
    const menu = e.target;
    if (!(menu instanceof HTMLDetailsElement) || !menu.open || !menu.classList.contains('batch-email-menu')) return;
    const last = readLastEreaderFormat();
    for (const btn of menu.querySelectorAll('[data-batch-email-format]')) {
      btn.classList.toggle('is-last-used', btn.getAttribute('data-batch-email-format') === last);
    }
  }, true);

  document.addEventListener('click', async (e) => {
    const fmtBtn = e.target.closest('[data-batch-email-format]');
    if (!fmtBtn) return;
    const menu = fmtBtn.closest('details.batch-email-menu');
    if (!menu) return;

    const format = fmtBtn.getAttribute('data-batch-email-format') || 'epub2';
    e.preventDefault();

    const selection = collectBatchSendSelection(menu);
    if (!selection) return;
    const { ctx, ids } = selection;
    if (!ids.length) {
      showToast(uiT('app.batchSelectAtLeastOne'), 'error');
      return;
    }
    rememberEreaderFormat(format);
    const zipMax = getBatchZipMax();
    if (ids.length > zipMax) {
      showToast(uiTp('app.batchEmailMax', { n: zipMax }), 'error');
      return;
    }

    const body = { format, ids };
    if (ctx.shelf != null && Number(ctx.shelf) > 0) {
      body.shelf = Number(ctx.shelf);
    } else if (ctx.adhoc !== true) {
      body.facet = ctx.facet;
      body.value = ctx.value;
    }

    try {
      const emailRes = await fetch('/api/ereader-email', { credentials: 'same-origin' });
      if (!emailRes.ok) throw new Error('HTTP ' + emailRes.status);
      const emailData = await emailRes.json();
      const ereaderEmail = emailData.email || '';

      if (!ereaderEmail) {
        openModal(`
          <div class="modal-header">
            <span>${escapeHtml(uiT('email.toEreader'))}</span>
            <button type="button" class="modal-close">&times;</button>
          </div>
          <div class="modal-form">
            <p>${escapeHtml(uiT('app.emailNotConfigured'))}</p>
            <p style="margin-top:8px;"><a href="/profile#settings" style="color:var(--accent);">${escapeHtml(uiT('app.emailProfileHint'))}</a>${escapeHtml(uiT('app.emailProfileHintSuffix'))}</p>
          </div>
        `);
        return;
      }

      fmtBtn.disabled = true;
      showToast(uiT('app.emailBatchWait'), 'info');
      menu.removeAttribute('open');

      try {
        const res = await fetch('/api/send-to-ereader/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          markEreaderSent(data.sentIds || []);
          let msg = data.message || uiT('app.emailSent');
          if (data.partial && data.skipped > 0) {
            msg += ' ' + uiTp('app.emailPartialSkipped', { skipped: data.skipped, requested: data.requested });
          }
          showToast(msg, 'success');
        } else {
          showToast(data.error || uiT('app.emailSendError'), 'error');
        }
      } catch {
        showToast(uiT('app.networkError'), 'error');
      } finally {
        fmtBtn.disabled = false;
      }
    } catch {
      showToast(uiT('app.networkError'), 'error');
    }
  });
}

function attachSendBatchToTelegram() {
  if (attachSendBatchToTelegram._bound) return;
  attachSendBatchToTelegram._bound = true;

  document.addEventListener('click', async (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-batch-send-telegram]') : null;
    if (!btn || btn.disabled) return;
    const menu = btn.closest('details.batch-email-menu');
    if (!menu) return;
    e.preventDefault();

    const selection = collectBatchSendSelection(menu);
    if (!selection) return;
    const { ids } = selection;
    if (!ids.length) {
      showToast(uiT('app.batchSelectAtLeastOne'), 'error');
      return;
    }
    const max = Number(btn.getAttribute('data-batch-send-telegram')) || 20;
    if (ids.length > max) {
      showToast(uiTp('telegram.batchMax', { n: max }), 'error');
      return;
    }

    btn.disabled = true;
    menu.removeAttribute('open');
    showToast(uiT('telegram.sending'), 'info');
    try {
      const res = await fetch('/api/send-to-telegram/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ ids })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        let msg = data.message || uiT('telegram.sentOk');
        if (data.partial && data.skipped > 0) {
          msg += ' ' + uiTp('telegram.batchSkipped', { skipped: data.skipped, requested: data.requested });
        }
        showToast(msg, 'success');
      } else if (data.code === 'TELEGRAM_NOT_LINKED') {
        openModal(`
          <div class="modal-header">
            <span>${escapeHtml(uiT('telegram.sendToTelegram'))}</span>
            <button type="button" class="modal-close">&times;</button>
          </div>
          <div class="modal-form">
            <p>${escapeHtml(uiT('telegram.linkPrompt'))}</p>
            <p style="margin-top:8px;"><a href="${escapeHtml(data.linkUrl || '/profile#settings')}" style="color:var(--accent);">${escapeHtml(uiT('telegram.linkBtn'))}</a></p>
          </div>
        `);
      } else {
        showToast(data.error || uiT('telegram.sendFailed'), 'error');
      }
    } catch {
      showToast(uiT('app.networkError'), 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

function attachUsersImport() {
  const portableForm = document.querySelector('[data-portable-restore]');
  if (portableForm || document.querySelector('[data-portable-store]')) {
    const input = document.getElementById('portable-restore-input');
    const nameSpan = document.getElementById('portable-restore-name');
    const checkBtn = document.getElementById('portable-restore-check');
    const applyBtn = document.getElementById('portable-restore-apply');
    const result = document.getElementById('portable-restore-result');
    const flag = (name) => (portableForm.querySelector(`[name="${name}"]`)?.checked ? '1' : '0');
    const restorePw = () => document.getElementById('portable-restore-pw')?.value || '';
    const describe = (d) => uiTp('admin.portable.result', {
      created: d.users?.created || 0, replaced: d.users?.replaced || 0, kept: d.users?.kept || 0,
      shelves: (d.shelves || 0) + (d.smartShelves || 0), books: d.bookRows || 0,
      waiting: Math.max(0, (d.bookRefs || 0) - (d.matchedNow || 0)),
      settings: d.settings || 0, sources: d.sources || 0
    });
    input?.addEventListener('change', () => {
      const file = input.files[0];
      if (nameSpan) nameSpan.textContent = file ? file.name : '';
      if (checkBtn) checkBtn.disabled = !file;
      if (applyBtn) applyBtn.disabled = !file;
      if (result) result.textContent = '';
    });
    const run = async (dryRun) => {
      const file = input?.files[0];
      if (!file) return;
      if (!dryRun && !(await confirmAction(uiT('admin.portable.confirm'), { danger: true }))) return;
      checkBtn.disabled = true;
      applyBtn.disabled = true;
      result.textContent = uiT('app.running');
      try {
        const qs = new URLSearchParams({
          dryRun: dryRun ? '1' : '0', replaceUsers: flag('replaceUsers'),
          includeSettings: flag('includeSettings'), includeSources: flag('includeSources')
        });
        const response = await fetch(`/api/operations/portable-restore?${qs}`, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/gzip', 'X-Backup-Password': restorePw() }, body: file
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          result.textContent = data.error || data.flash || uiT('app.networkError');
          showToast(data.error || uiT('admin.portable.invalid'), 'error');
        } else {
          result.textContent = `${uiT(dryRun ? 'admin.portable.checked' : 'admin.portable.done')}\n${describe(data)}`;
          if (!dryRun) showToast(uiT('admin.portable.done'), 'success');
        }
      } catch {
        result.textContent = uiT('app.networkError');
      } finally {
        checkBtn.disabled = false;
        applyBtn.disabled = false;
      }
    };
    const post = async (url, opts) => {
      const response = await fetch(url, { credentials: 'same-origin', ...opts });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || uiT('app.networkError'));
      return data;
    };
    const savePassword = async (body) => {
      try {
        await post('/api/operations/portable-backup-password', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
        window.location.reload();
      } catch (error) {
        showToast(error.message, 'error');
      }
    };
    document.getElementById('portable-pw-save')?.addEventListener('click', () => {
      savePassword({ password: document.getElementById('portable-pw')?.value || '' });
    });
    document.getElementById('portable-pw-clear')?.addEventListener('click', async () => {
      if (await confirmAction(uiT('admin.portable.pwClearConfirm'))) savePassword({ clear: true });
    });
    const store = document.querySelector('[data-portable-store]');
    document.getElementById('portable-make-now')?.addEventListener('click', async (event) => {
      event.target.disabled = true;
      try {
        await post('/api/operations/portable-backups', { method: 'POST' });
        window.location.reload();
      } catch (error) {
        showToast(error.message, 'error');
        event.target.disabled = false;
      }
    });
    document.getElementById('portable-schedule-save')?.addEventListener('click', async () => {
      try {
        await post('/api/operations/portable-backup-schedule', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: Boolean(document.getElementById('portable-schedule-enabled')?.checked),
            keep: Number(document.getElementById('portable-schedule-keep')?.value) || 7
          })
        });
        showToast(uiT('admin.portable.scheduleSaved'), 'success');
      } catch (error) {
        showToast(error.message, 'error');
      }
    });
    store?.addEventListener('click', async (event) => {
      const del = event.target.closest('[data-portable-delete]');
      const rest = event.target.closest('[data-portable-restore-file]');
      if (del) {
        if (!(await confirmAction(uiT('admin.portable.deleteConfirm'), { danger: true }))) return;
        try {
          await post(`/api/operations/portable-backups/${encodeURIComponent(del.dataset.portableDelete)}`, { method: 'DELETE' });
          del.closest('tr')?.remove();
        } catch (error) {
          showToast(error.message, 'error');
        }
      } else if (rest) {
        if (!(await confirmAction(uiT('admin.portable.confirm'), { danger: true }))) return;
        const qs = new URLSearchParams({
          file: rest.dataset.portableRestoreFile, dryRun: '0', replaceUsers: flag('replaceUsers'),
          includeSettings: flag('includeSettings'), includeSources: flag('includeSources')
        });
        result.textContent = uiT('app.running');
        try {
          const data = await post(`/api/operations/portable-restore?${qs}`, { method: 'POST', headers: { 'X-Backup-Password': restorePw() } });
          result.textContent = `${uiT('admin.portable.done')}\n${describe(data)}`;
        } catch (error) {
          result.textContent = error.message;
        }
      }
    });
    checkBtn?.addEventListener('click', () => run(true));
    applyBtn?.addEventListener('click', () => run(false));
  }

  const form = document.querySelector('[data-users-import]');
  const fileInput = document.getElementById('users-import-input');
  const nameSpan = document.getElementById('users-import-name');
  const submitBtn = document.getElementById('users-import-btn');
  if (!form || !fileInput || !submitBtn) return;

  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    if (file) {
      if (nameSpan) nameSpan.textContent = file.name;
      submitBtn.disabled = false;
    } else {
      if (nameSpan) nameSpan.textContent = '';
      submitBtn.disabled = true;
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const file = fileInput.files[0];
    if (!file) return;
    submitBtn.disabled = true;
    const previousText = submitBtn.textContent;
    submitBtn.textContent = uiT('app.running');
    try {
      const text = await file.text();
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        showToast(uiT('admin.update.importUsersInvalid'), 'error');
        return;
      }
      const response = await fetch('/api/operations/users-import', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        showToast(data.error || uiT('admin.update.importUsersInvalid'), 'error');
        return;
      }
      showToast(
        `${uiT('admin.update.importUsersDone')}. ${uiTp('admin.update.importUsersResult', {
          created: data.created || 0,
          skipped: data.skipped || 0,
          favorites: data.favorites || 0
        })}`,
        'success'
      );
    } catch {
      showToast(uiT('app.networkError'), 'error');
    } finally {
      submitBtn.disabled = !fileInput.files[0];
      submitBtn.textContent = previousText;
    }
  });
}

function attachAdminCollapsePersistence() {
  const prefix = 'inpx-admin-collapse:';
  document.querySelectorAll('[data-admin-collapse]').forEach((el) => {
    const id = el.dataset.adminCollapse;
    if (!id) return;
    try {
      const saved = localStorage.getItem(prefix + id);
      if (saved === '1') el.open = true;
      else if (saved === '0') el.open = false;
    } catch {
      /* ignore */
    }
    el.addEventListener('toggle', () => {
      try {
        localStorage.setItem(prefix + id, el.open ? '1' : '0');
      } catch {
        /* ignore */
      }
    });
  });
}

function attachUpdateUpload() {
  const fileInput = document.getElementById('update-zip-input');
  const nameSpan = document.getElementById('update-zip-name');
  const startBtn = document.getElementById('update-start-btn');
  const progressWrap = document.getElementById('update-progress');
  const progressBar = document.getElementById('update-progress-bar');
  const logPre = document.getElementById('update-log');

  if (!fileInput || !startBtn) return;

  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    if (file) {
      if (nameSpan) nameSpan.textContent = file.name + ' (' + (file.size / 1024 / 1024).toFixed(1) + ' ' + uiT('app.unitMb') + ')';
      startBtn.disabled = false;
    } else {
      if (nameSpan) nameSpan.textContent = '';
      startBtn.disabled = true;
    }
  });

  startBtn.addEventListener('click', async () => {
    const file = fileInput.files[0];
    if (!file) return;
    if (!await confirmAction(uiTp('app.backupConfirm', { name: file.name }))) return;

    startBtn.disabled = true;
    fileInput.disabled = true;
    startBtn.textContent = uiT('app.backupUploading');
    if (progressWrap) progressWrap.style.display = 'block';
    if (progressBar) progressBar.style.width = '0%';
    if (logPre) {
      logPre.textContent = uiT('app.backupUploadLog1');
    }

    try {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/operations/update', true);
      xhr.setRequestHeader('Content-Type', 'application/zip');
      const csrf = getCsrfTokenFromPage();
      if (csrf) {
        xhr.setRequestHeader('X-CSRF-Token', csrf);
      }

      xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable) {
          const pct = Math.round((e.loaded / e.total) * 40);
          if (progressBar) progressBar.style.width = pct + '%';
          const up = Math.round((e.loaded / e.total) * 100);
          if (logPre) {
            logPre.textContent = uiTp('app.backupUploadLogPct', { p: up });
          }
        }
      });

      xhr.onload = () => {
        if (progressBar) progressBar.style.width = '40%';
        if (xhr.status < 200 || xhr.status >= 300) {
          let errMsg = uiT('app.backupStartFail');
          try {
            const j = JSON.parse(xhr.responseText || '{}');
            if (j.error) errMsg = j.error;
          } catch { /* ignore */ }
          if (logPre) logPre.textContent += `❌ ${errMsg} (HTTP ${xhr.status})\n`;
          startBtn.textContent = uiT('app.error');
          setTimeout(() => {
            startBtn.disabled = false;
            fileInput.disabled = false;
            startBtn.textContent = uiT('app.backupBtnUpdate');
          }, 3000);
          return;
        }
        startBtn.textContent = uiT('app.backupBtnUpdating');
        pollUpdateLog();
      };

      xhr.onerror = () => {
        if (logPre) logPre.textContent += uiT('app.backupNetworkErrLog');
        startBtn.textContent = uiT('app.error');
        setTimeout(() => {
          startBtn.disabled = false;
          fileInput.disabled = false;
          startBtn.textContent = uiT('app.backupBtnUpdate');
        }, 3000);
      };

      xhr.send(file);
    } catch (error) {
      if (logPre) logPre.textContent += '❌ ' + error.message + '\n';
      startBtn.disabled = false;
      fileInput.disabled = false;
      startBtn.textContent = uiT('app.backupBtnUpdate');
    }
  });

  async function pollUpdateLog(activeBtn = startBtn) {
    let finished = false;
    for (let i = 0; i < 120; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 800));
      try {
        const r = await fetch('/api/operations/update-log', { credentials: 'same-origin' });
        if (!r.ok) continue;
        const data = await r.json();
        if (logPre) {
          logPre.textContent = data.log || '';
          logPre.scrollTop = logPre.scrollHeight;
        }

        const lines = (data.log || '').split('\n').filter(Boolean);
        const totalSteps = 6;
        const doneSteps = lines.filter((l) => l.startsWith('✅') || l.startsWith('🎉')).length;
        if (progressBar) progressBar.style.width = Math.min(40 + Math.round((doneSteps / totalSteps) * 60), 100) + '%';

        if (data.log && (data.log.includes('[update:done] restart') || data.log.includes('[update:done] error'))) {
          finished = true;
          break;
        }
      } catch {
        // server may be restarting
      }
    }

    if (finished && logPre && logPre.textContent.includes('[update:done] restart')) {
      if (progressBar) progressBar.style.width = '100%';
      activeBtn.textContent = uiT('app.restarting');
      showToast(uiT('app.backupDoneRestart'), 'success');
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const r = await fetch('/api/operations', { credentials: 'same-origin' });
          if (r.ok) { window.location.reload(); return; }
        } catch {}
      }
      window.location.reload();
    } else if (finished) {
      activeBtn.textContent = uiT('app.error');
      showToast(uiT('app.backupDoneError'), 'error');
      setTimeout(() => {
        startBtn.disabled = false;
        fileInput.disabled = false;
        startBtn.textContent = uiT('app.backupBtnUpdate');
      }, 3000);
    } else {
      activeBtn.textContent = uiT('app.restarting');
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const r = await fetch('/api/operations', { credentials: 'same-origin' });
          if (r.ok) { window.location.reload(); return; }
        } catch {}
      }
      window.location.reload();
    }
  }

  // --- Проверка новой версии на GitHub + установка в один клик ---
  const checkBtn = document.getElementById('update-check-btn');
  const applyBtn = document.getElementById('update-apply-btn');
  const checkStatus = document.getElementById('update-check-status');
  let updateInfo = null;

  async function runUpdateCheck(force) {
    if (checkBtn) checkBtn.disabled = true;
    if (applyBtn) applyBtn.style.display = 'none';
    if (checkStatus) checkStatus.textContent = uiT('app.updateChecking');
    try {
      const r = await fetch('/api/operations/update-check' + (force ? '?force=1' : ''), { credentials: 'same-origin' });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
      updateInfo = data;
      if (!checkStatus) return;
      if (data.updateAvailable) {
        checkStatus.textContent = uiTp('app.updateAvailable', { v: data.latestVersion }) + ' ';
        if (data.releaseUrl) {
          const link = document.createElement('a');
          link.href = data.releaseUrl;
          link.target = '_blank';
          link.rel = 'noopener';
          link.textContent = uiT('app.updateNotesLink');
          checkStatus.appendChild(link);
        }
        if (applyBtn) {
          applyBtn.textContent = uiTp('app.updateInstallBtn', { v: data.latestVersion });
          applyBtn.style.display = '';
          applyBtn.disabled = false;
        }
      } else {
        checkStatus.textContent = uiTp('app.updateUpToDate', { v: data.currentVersion });
      }
    } catch (error) {
      updateInfo = null;
      if (checkStatus) checkStatus.textContent = uiT('app.updateCheckFail') + ': ' + error.message;
    } finally {
      if (checkBtn) checkBtn.disabled = false;
    }
  }

  if (checkBtn) {
    checkBtn.addEventListener('click', () => runUpdateCheck(true));
    runUpdateCheck(false);
  }

  if (applyBtn) {
    applyBtn.addEventListener('click', async () => {
      if (!updateInfo || !updateInfo.updateAvailable) return;
      if (!await confirmAction(uiTp('app.updateApplyConfirm', { v: updateInfo.latestVersion }))) return;

      applyBtn.disabled = true;
      if (checkBtn) checkBtn.disabled = true;
      startBtn.disabled = true;
      fileInput.disabled = true;
      if (progressWrap) progressWrap.style.display = 'block';
      if (progressBar) progressBar.style.width = '10%';
      if (logPre) logPre.textContent = '';

      try {
        const csrf = getCsrfTokenFromPage();
        const r = await fetch('/api/operations/update-apply', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
          body: '{}'
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.ok) throw new Error(data.error || ('HTTP ' + r.status));
        applyBtn.textContent = uiT('app.backupBtnUpdating');
        pollUpdateLog(applyBtn);
      } catch (error) {
        showToast(uiT('app.backupStartFail') + ': ' + error.message, 'error');
        applyBtn.disabled = false;
        if (checkBtn) checkBtn.disabled = false;
        startBtn.disabled = false;
        fileInput.disabled = false;
      }
    });
  }
}

function attachUiAppearanceUpload() {
  const page = document.querySelector('[data-ui-appearance-page]');
  if (!page) return;
  /* Theme being edited (?theme=<id>): uploads / removals / resets / previews target that theme. */
  const editTheme = page.getAttribute('data-ui-theme') || '';
  const themeQuery = editTheme ? `&theme=${encodeURIComponent(editTheme)}` : '';

  async function uploadUiAsset(asset, file, statusEl) {
    if (!file) return;
    if (statusEl) statusEl.textContent = uiT('admin.ui.uploading');
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch(`/api/admin/ui/upload?asset=${encodeURIComponent(asset)}${themeQuery}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
          ...(asset === 'font' && file.name ? { 'X-Ui-Asset-Name': encodeURIComponent(file.name) } : {}),
        },
        body: file,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || uiT('admin.ui.uploadFailed'));
      applyUiAssetState(asset, data.ui || {}, data.appearance);
      if (statusEl) statusEl.textContent = uiT('admin.ui.uploadAutoHint');
      showToast(uiT('admin.ui.uploadOk'), 'success');
    } catch (error) {
      if (statusEl) statusEl.textContent = uiT('admin.ui.uploadAutoHint');
      showToast(error.message || uiT('admin.ui.uploadFailed'), 'error');
    }
  }

  async function removeUiAssetClient(asset) {
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch('/api/admin/ui/remove', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify({ asset, theme: editTheme }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || uiT('admin.ui.uploadFailed'));
      applyUiAssetState(asset, data.ui || {}, data.appearance);
      showToast(uiT('admin.ui.flashRemoved'), 'success');
    } catch (error) {
      showToast(error.message || uiT('admin.ui.uploadFailed'), 'error');
    }
  }

  function syncBrandLogos(logoUrl) {
    const src = logoUrl || '/logo.png';
    document.querySelectorAll('.brand-logo').forEach((img) => {
      if (img instanceof HTMLImageElement) img.src = src;
    });
  }

  function syncBackgroundSections(hasBackground) {
    page.querySelector('[data-ui-bg-section]')?.toggleAttribute('hidden', !hasBackground);
    page.querySelector('[data-ui-bg-palette-wrap]')?.toggleAttribute('hidden', !hasBackground);
    const dynamic = page.querySelector('[name="dynamicThemeFromBg"]');
    if (dynamic) {
      dynamic.disabled = !hasBackground;
      if (!hasBackground) dynamic.checked = false;
    }
    syncDynamicBaseColorInputs();
  }

  function syncHeaderSections(hasHeader) {
    page.querySelector('[data-ui-header-section]')?.toggleAttribute('hidden', !hasHeader);
  }

  function applyUiAssetState(asset, ui, appearance) {
    const block = page.querySelector(`[data-ui-upload-status="${asset}"]`)?.closest('.ui-asset-block')
      || page.querySelector(`#ui-${asset}-input`)?.closest('.admin-field-group, .ui-asset-block, .ui-font-upload-toolbar');
    const preview = block?.querySelector('.ui-asset-block-preview, .ui-font-preview-wrap');
    const removeForm = block?.querySelector('.ui-asset-remove-form');

    if (asset === 'logo') {
      if (preview) {
        preview.innerHTML = ui.logoUrl
          ? `<img src="${escapeHtml(ui.logoUrl)}" alt="" class="ui-asset-preview">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.defaultAsset'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.hasLogo;
      syncBrandLogos(ui.logoUrl);
      schedulePreview();
      return;
    }
    if (asset === 'favicon') {
      if (preview) {
        preview.innerHTML = ui.faviconUrl
          ? `<img src="${escapeHtml(ui.faviconUrl)}" alt="" class="ui-asset-preview ui-asset-preview--favicon">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.defaultAsset'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.faviconUrl;
      schedulePreview();
      return;
    }
    if (asset === 'background') {
      if (preview) {
        preview.innerHTML = ui.backgroundUrl
          ? `<img src="${escapeHtml(ui.backgroundUrl)}" alt="" class="ui-asset-preview ui-asset-preview--bg">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.noBackground'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.hasBackground;
      syncBackgroundSections(Boolean(ui.hasBackground));
      schedulePreview();
      return;
    }
    if (asset === 'header' || asset === 'header-light' || asset === 'header-dark') {
      const shared = asset === 'header';
      const customUrl = shared ? ui.headerUrl : appearance?.headerVariants?.[asset.slice('header-'.length)];
      const url = customUrl || ui.headerUrl;
      if (preview) {
        preview.innerHTML = url
          ? `<img src="${escapeHtml(url)}" alt="" class="ui-asset-preview ui-asset-preview--bg">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.noHeader'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !(shared ? ui.hasCustomHeader : customUrl);
      syncHeaderSections(true);
      schedulePreview();
      return;
    }
    if (asset === 'cover') {
      const dark = ui.coverFallbackUrl || '/book-fallback.png';
      const light = ui.coverFallbackLightUrl || (ui.hasCustomCover ? dark : '/book-fallback-light.png');
      syncCoverFallbackImages(dark, light);
      if (preview) {
        preview.innerHTML = ui.hasCustomCover
          ? `<img src="${escapeHtml(dark)}" alt="" class="ui-asset-preview">`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.defaultAsset'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.hasCustomCover;
      if (appearance && typeof appearance.hasCustomCoverFallback === 'boolean') {
        setResetWrapVisible('cover', appearance.hasCustomCoverFallback);
      } else if (ui.hasCustomCover) {
        setResetWrapVisible('cover', true);
      }
      if (typeof appearance?.coverTitleColor === 'string' && appearance.coverTitleColor) {
        const colorInput = page.querySelector('[name="coverTitleColor"]');
        if (colorInput) colorInput.value = appearance.coverTitleColor;
        patchDirtyFormBaseline('ui-main-form', ['coverTitleColor']);
      }
      schedulePreview();
      return;
    }
    if (asset === 'font') {
      const fontWrap = block?.querySelector('.ui-font-upload-preview');
      if (fontWrap) {
        fontWrap.innerHTML = ui.hasCustomFont
          ? `<div class="ui-font-preview">${escapeHtml(uiT('admin.ui.fontPreviewSample'))}</div>`
          : `<span class="muted">${escapeHtml(uiT('admin.ui.fontCustomEmpty'))}</span>`;
      }
      if (removeForm) removeForm.hidden = !ui.hasCustomFont;
      const fontFamily = page.querySelector('[name="fontFamily"]');
      if (fontFamily && ui.fontFamily) fontFamily.value = ui.fontFamily;
      if (appearance) {
        applyTypographyState(appearance);
        updateResetWraps(appearance);
        patchDirtyFormBaseline('ui-main-form', 'typography');
      }
      schedulePreview();
    }
  }

  page.querySelectorAll('.ui-asset-remove-form').forEach((form) => {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const asset = form.querySelector('[name="asset"]')?.value;
      if (!asset) return;
      if (!(await confirmAction(uiT('admin.ui.confirmRemoveAsset'), { danger: true }))) return;
      removeUiAssetClient(String(asset));
    });
  });

  page.querySelectorAll('input[data-ui-asset]').forEach((input) => {
    const asset = input.dataset.uiAsset;
    const statusEl = page.querySelector(`[data-ui-upload-status="${asset}"]`);
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return;
      uploadUiAsset(asset, file, statusEl);
      input.value = '';
    });
  });

  function previewGlassFillOpacity(hex, surfaceOpacity, isLight) {
    const opacity = Number(surfaceOpacity);
    const base = Number.isFinite(opacity) ? opacity : 88;
    if (!isLight) return base;
    return Math.max(0, base - 14);
  }

  function buildPreviewPanelBackground(hex, surfaceOpacity, isLight) {
    const panelOpacity = previewGlassFillOpacity(hex, surfaceOpacity, isLight);
    const surface = String(hex || '').trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(surface)) {
      return `color-mix(in srgb, ${surface || '#fff9f0'} ${panelOpacity}%, transparent)`;
    }
    return `color-mix(in srgb, ${surface} ${panelOpacity}%, transparent)`;
  }

  function readSurfaceOpacity() {
    const input = page.querySelector('#ui-surface-opacity');
    const value = Number(input?.value);
    return Number.isFinite(value) ? value : 88;
  }

  /* Auto colors come only from the server (POST /api/admin/ui/preview): one palette engine, no
     client-side approximation that drifts from what the site really shows. */
  const lastPalettes = { dark: null, light: null };
  const COLOR_ROLES = ['surface', 'text', 'muted', 'link', 'accent'];

  function colorRow(theme, role) {
    return page.querySelector(`[data-ui-color-row="${role}"][data-ui-color-theme="${theme}"]`);
  }

  function rowIsAuto(row) {
    return Boolean(row?.querySelector('[data-ui-color-auto]')?.checked);
  }

  function setRowColor(row, color) {
    const input = row?.querySelector('[data-ui-color-input]');
    if (!input || !/^#[0-9a-fA-F]{6}$/.test(String(color || ''))) return;
    input.value = color;
    const hex = row.querySelector('[data-ui-color-hex]');
    if (hex) hex.textContent = color;
  }

  function setRowAuto(row, auto) {
    if (!row) return;
    const chk = row.querySelector('[data-ui-color-auto]');
    const hidden = row.querySelector('[data-ui-color-auto-value]');
    const input = row.querySelector('[data-ui-color-input]');
    if (chk) chk.checked = auto;
    if (hidden) hidden.value = auto ? '1' : '0';
    if (input) input.disabled = auto;
  }

  /* `min` per role from the preview API (`contrast.min`): text roles 4.5, the accent fill 3. */
  function setRowContrast(row, ratio, min = 4.5, fill = false) {
    const badge = row?.querySelector('[data-ui-contrast]');
    if (!badge) return;
    const value = Number(ratio);
    if (!Number.isFinite(value)) {
      badge.hidden = true;
      return;
    }
    const low = value < min;
    badge.hidden = false;
    badge.textContent = `${value}:1`;
    badge.classList.toggle('is-low', low);
    badge.title = uiTp(`admin.ui.${low ? 'contrastLow' : 'contrastOk'}${fill ? 'Fill' : ''}`, { min });
  }

  /* Same threshold as GLASS_WARNING_OPACITY in theme-engine.js. */
  const GLASS_WARNING_OPACITY = 70;
  function syncGlassWarning(theme) {
    const warning = page.querySelector(`[data-ui-glass-card="${theme}"] [data-ui-glass-warning]`);
    if (!warning) return;
    const bgSection = page.querySelector('[data-ui-bg-section]');
    const hasBackground = Boolean(bgSection && !bgSection.hidden);
    const opacity = readSurfaceOpacity();
    warning.hidden = !(hasBackground && opacity < GLASS_WARNING_OPACITY);
    warning.textContent = uiTp('admin.ui.glassContrastWarning', { n: opacity });
  }

  function syncGlassPreview(theme) {
    const panel = page.querySelector(`[data-ui-glass-preview-panel="${theme}"]`);
    if (!panel) return;
    const palette = lastPalettes[theme];
    const roleColor = (role) => {
      const row = colorRow(theme, role);
      const value = row?.querySelector('[data-ui-color-input]')?.value;
      if (role === 'surface') return palette && row?.querySelector('[data-ui-color-input]')?.disabled ? palette.surface : value;
      if (row && !rowIsAuto(row)) return value;
      return palette?.[role] || value;
    };
    const glassFill = buildPreviewPanelBackground(roleColor('surface'), readSurfaceOpacity(), theme === 'light');
    const pageBg = palette?.bg || roleColor('surface');
    panel.style.background = `linear-gradient(${glassFill}, ${glassFill}), ${pageBg}`;
    panel.style.color = roleColor('text') || '';
    const muted = panel.querySelector('[data-ui-preview-role="muted"]');
    if (muted) muted.style.color = roleColor('muted') || '';
    const link = panel.querySelector('[data-ui-preview-role="link"]');
    if (link) link.style.color = roleColor('link') || '';
    const accent = panel.querySelector('[data-ui-preview-role="accent"]');
    if (accent) accent.style.setProperty('--preview-accent', roleColor('accent') || '');
    syncGlassWarning(theme);
  }

  function applyPreviewPalettes(palettes) {
    if (!palettes) return;
    for (const theme of ['dark', 'light']) {
      const palette = palettes[theme];
      if (!palette) continue;
      lastPalettes[theme] = palette;
      for (const role of COLOR_ROLES) {
        const row = colorRow(theme, role);
        if (!row) continue;
        const input = row.querySelector('[data-ui-color-input]');
        if (role === 'surface' ? input?.disabled : rowIsAuto(row)) setRowColor(row, palette[role]);
        if (role !== 'surface') setRowContrast(row, palette.contrast?.[role], palette.contrast?.min?.[role] ?? 4.5, role === 'accent');
      }
      syncGlassPreview(theme);
    }
  }

  function markActivePreset(id) {
    page.querySelectorAll('[data-ui-preset]').forEach((b) => {
      const on = b.dataset.uiPreset === id;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const custom = page.querySelector('[data-ui-preset-custom]');
    if (custom) custom.hidden = id !== 'custom';
  }

  page.querySelectorAll('[data-ui-color-row]').forEach((row) => {
    const theme = row.dataset.uiColorTheme;
    const input = row.querySelector('[data-ui-color-input]');
    input?.addEventListener('input', () => {
      setRowColor(row, input.value);
      syncGlassPreview(theme);
      markActivePreset('custom');
      setResetWrapVisible('colors', true);
      schedulePreview();
    });
    row.querySelector('[data-ui-color-auto]')?.addEventListener('change', (event) => {
      setRowAuto(row, event.target.checked);
      syncGlassPreview(theme);
      markActivePreset('custom');
      setResetWrapVisible('colors', true);
      schedulePreview();
    });
  });
  ['dark', 'light'].forEach((theme) => syncGlassPreview(theme));

  function syncDynamicBaseColorInputs() {
    const dynamic = page.querySelector('[name="dynamicThemeFromBg"]')?.checked;
    page.querySelectorAll('[data-ui-glass-color]').forEach((input) => {
      input.disabled = Boolean(dynamic);
    });
  }

  page.querySelector('[name="dynamicThemeFromBg"]')?.addEventListener('change', (event) => {
    syncDynamicBaseColorInputs();
    markActivePreset(event.target.checked ? '' : 'custom');
    setResetWrapVisible('colors', true);
    schedulePreview();
  });
  syncDynamicBaseColorInputs();

  // ── Live preview (apply draft to the page without saving) ──
  const mainForm = document.getElementById('ui-main-form');
  const previewBar = page.querySelector('[data-ui-preview-bar]');
  let previewStyleEl = null;
  let previewFontLink = null;
  let previewTimer = 0;
  let showPreviewBar = false;

  function ensurePreviewStyle() {
    if (!previewStyleEl) {
      previewStyleEl = document.createElement('style');
      previewStyleEl.id = 'ui-live-preview';
      document.head.appendChild(previewStyleEl);
    }
    return previewStyleEl;
  }

  function setRootAttr(name, on) {
    if (on) document.documentElement.setAttribute(name, '1');
    else document.documentElement.removeAttribute(name);
  }

  function applyPreview(data, { showBar = false } = {}) {
    if (!data || !Array.isArray(data.vars)) return;
    ensurePreviewStyle().textContent = `:root{${data.vars.join(';')}}`;
    const attrs = data.attrs || {};
    setRootAttr('data-ui-theme', attrs.theme);
    setRootAttr('data-ui-sliders', attrs.sliders);
    setRootAttr('data-ui-bg', attrs.bg);
    setRootAttr('data-ui-header', attrs.header);
    if (attrs.headerFit === 'cover' || attrs.headerFit === 'contain') {
      document.documentElement.setAttribute('data-ui-header-fit', attrs.headerFit);
    } else {
      document.documentElement.removeAttribute('data-ui-header-fit');
    }
    if (attrs.logo === false) document.documentElement.setAttribute('data-ui-logo', '0');
    else document.documentElement.removeAttribute('data-ui-logo');
    if (attrs.manuscript === false) document.documentElement.setAttribute('data-ui-manuscript', '0');
    else document.documentElement.removeAttribute('data-ui-manuscript');
    if (attrs.book3d === false) document.documentElement.setAttribute('data-ui-book3d', '0');
    else document.documentElement.removeAttribute('data-ui-book3d');
    if (typeof attrs.decor === 'string' && attrs.decor) document.documentElement.setAttribute('data-ui-decor', attrs.decor.split(',').join(' '));
    else if (attrs.decor !== undefined) document.documentElement.removeAttribute('data-ui-decor');
    if (attrs.coverDim === false) document.documentElement.setAttribute('data-ui-cover-dim', '0');
    else if (attrs.coverDim !== undefined) document.documentElement.removeAttribute('data-ui-cover-dim');
    setRootAttr('data-ui-shape', attrs.shape);
    setRootAttr('data-ui-typography', attrs.typography);
    if (data.webfont && /^[a-z0-9-]+$/.test(data.webfont)) {
      const href = new URL(`/fonts/${data.webfont}.css`, location.origin).href;
      if (!previewFontLink) {
        previewFontLink = document.createElement('link');
        previewFontLink.rel = 'stylesheet';
        previewFontLink.id = 'ui-preview-font';
        document.head.appendChild(previewFontLink);
      }
      if (previewFontLink.href !== href) previewFontLink.href = href;
    }
    if (data.coverWebfont && /^[a-z0-9-]+$/.test(data.coverWebfont)) {
      const href = new URL(`/fonts/${data.coverWebfont}.css`, location.origin).href;
      let coverLink = document.getElementById('ui-preview-cover-font');
      if (!coverLink) {
        coverLink = document.createElement('link');
        coverLink.rel = 'stylesheet';
        coverLink.id = 'ui-preview-cover-font';
        document.head.appendChild(coverLink);
      }
      if (coverLink.href !== href) coverLink.href = href;
    }
    if (data.manuscriptWebfont && /^[a-z0-9-]+$/.test(data.manuscriptWebfont)) {
      const href = new URL(`/fonts/${data.manuscriptWebfont}.css`, location.origin).href;
      let manuscriptLink = document.getElementById('ui-preview-manuscript-font');
      if (!manuscriptLink) {
        manuscriptLink = document.createElement('link');
        manuscriptLink.rel = 'stylesheet';
        manuscriptLink.id = 'ui-preview-manuscript-font';
        document.head.appendChild(manuscriptLink);
      }
      if (manuscriptLink.href !== href) manuscriptLink.href = href;
    }
    mountManuscriptWash();
    if (previewBar) previewBar.hidden = !showBar;
  }

  function collectDraft() {
    const draft = {};
    if (!mainForm) return draft;
    page.querySelectorAll('[form="ui-main-form"]').forEach((el) => {
      if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) return;
      const name = el.name;
      if (!name) return;
      if (el instanceof HTMLInputElement) {
        if (el.type === 'checkbox') {
          draft[name] = el.checked ? (el.value || '1') : '0';
        } else if (el.type === 'radio') {
          if (el.checked) draft[name] = el.value;
        } else if (!el.disabled) {
          draft[name] = el.value;
        }
      } else if (!el.disabled) {
        draft[name] = el.value;
      }
    });
    return draft;
  }

  async function runPreview() {
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch('/api/admin/ui/preview', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify({ ...collectDraft(), ...(editTheme ? { theme: editTheme } : {}) }),
      });
      if (!resp.ok) return;
      const data = await resp.json().catch(() => null);
      if (data && data.ok) {
        applyPreview(data, { showBar: showPreviewBar });
        applyPreviewPalettes(data.palettes);
      }
    } catch { /* preview is best-effort */ }
  }

  function schedulePreview({ showBar = true } = {}) {
    if (showBar) showPreviewBar = true;
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = window.setTimeout(runPreview, 120);
  }

  function setResetWrapVisible(section, visible) {
    const wrap = page.querySelector(`[data-ui-reset-wrap="${section}"]`);
    if (wrap) wrap.hidden = !visible;
  }

  // Radius scale field visibility follows the radius preset select.
  const radiusPresetSel = page.querySelector('[name="radiusPreset"]');
  const radiusScaleField = page.querySelector('[data-ui-radius-scale-field]');
  function syncRadiusScaleField() {
    if (radiusScaleField) radiusScaleField.hidden = radiusPresetSel?.value !== 'custom';
  }
  radiusPresetSel?.addEventListener('change', () => { syncRadiusScaleField(); setResetWrapVisible('shape', true); schedulePreview(); });
  syncRadiusScaleField();

  const manuscriptWashChk = page.querySelector('[name="manuscriptWash"]');
  const manuscriptFields = page.querySelector('[data-ui-manuscript-fields]');
  function syncManuscriptFields() {
    if (manuscriptFields) manuscriptFields.hidden = Boolean(manuscriptWashChk) && !manuscriptWashChk.checked;
  }
  manuscriptWashChk?.addEventListener('change', syncManuscriptFields);
  syncManuscriptFields();

  // Accent / overlay color: hex label + auto checkbox enable/disable.
  function bindAutoColor(colorSel, autoAttr, hexAttr, autoHiddenId, resetSection) {
    page.querySelectorAll(`[${colorSel}]`).forEach((input) => {
      const key = input.getAttribute(colorSel);
      const hexEl = page.querySelector(`[${hexAttr}="${key}"]`);
      input.addEventListener('input', () => {
        if (hexEl) hexEl.textContent = input.value;
        if (resetSection) setResetWrapVisible(resetSection, true);
        schedulePreview();
      });
    });
    page.querySelectorAll(`[${autoAttr}]`).forEach((chk) => {
      const key = chk.getAttribute(autoAttr);
      const colorInput = page.querySelector(`[${colorSel}="${key}"]`);
      const hidden = page.querySelector(`#${autoHiddenId}-${key}`);
      chk.addEventListener('change', () => {
        if (hidden) hidden.value = chk.checked ? '1' : '0';
        if (colorInput) colorInput.disabled = chk.checked;
        if (resetSection) setResetWrapVisible(resetSection, true);
        schedulePreview();
      });
    });
  }
  bindAutoColor('data-ui-overlay', 'data-ui-overlay-auto', 'data-ui-overlay-hex', 'ui-overlay-auto', 'sliders');

  page.querySelector('[name="shadowPreset"]')?.addEventListener('change', () => {
    setResetWrapVisible('shape', true);
    schedulePreview();
  });
  page.querySelectorAll('[name="fontFamily"], [name="fontSize"], [name="density"]').forEach((el) => {
    el.addEventListener('change', () => {
      setResetWrapVisible('typography', true);
      schedulePreview();
    });
  });

  // Theme presets: apply surface + accent, put text / muted / link back on auto, then preview.
  page.querySelectorAll('[data-ui-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const map = [
        { theme: 'dark', surface: btn.dataset.presetDark, accent: btn.dataset.presetAccentDark },
        { theme: 'light', surface: btn.dataset.presetLight, accent: btn.dataset.presetAccentLight },
      ];
      const dynamic = page.querySelector('[name="dynamicThemeFromBg"]');
      if (dynamic?.checked) { dynamic.checked = false; syncDynamicBaseColorInputs(); }
      for (const { theme, surface, accent } of map) {
        const surfaceRow = colorRow(theme, 'surface');
        if (surfaceRow && surface) {
          surfaceRow.querySelector('[data-ui-color-input]').disabled = false;
          setRowColor(surfaceRow, surface);
        }
        for (const role of ['text', 'muted', 'link']) setRowAuto(colorRow(theme, role), true);
        const accentRow = colorRow(theme, 'accent');
        const hasAccent = Boolean(accent) && /^#[0-9a-fA-F]{6}$/.test(accent);
        setRowAuto(accentRow, !hasAccent);
        if (hasAccent) setRowColor(accentRow, accent);
        syncGlassPreview(theme);
      }
      markActivePreset(btn.dataset.uiPreset);
      setResetWrapVisible('colors', true);
      if (mainForm) mainForm.classList.add('is-dirty');
      schedulePreview();
    });
  });

  // All appearance controls (including those outside #ui-main-form via form=) trigger preview.
  page.addEventListener('input', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest('[data-ui-appearance-page]') && target.form === mainForm) {
      if (String(target.name || '').startsWith('coverTitle')) setResetWrapVisible('cover', true);
      if (String(target.name || '').startsWith('manuscript') && target.name !== 'manuscriptWash') {
        setResetWrapVisible('manuscript', true);
      }
      schedulePreview();
    }
  });
  page.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest('[data-ui-appearance-page]') && target.form === mainForm) {
      if (String(target.name || '').startsWith('coverTitle')) setResetWrapVisible('cover', true);
      if (String(target.name || '').startsWith('manuscript') && target.name !== 'manuscriptWash') {
        setResetWrapVisible('manuscript', true);
      }
      schedulePreview();
    }
  });
  page.querySelector('#admin-site-name')?.addEventListener('input', schedulePreview);
  page.querySelector('#admin-home-subtitle')?.addEventListener('input', schedulePreview);

  page.querySelectorAll('input[type="range"]').forEach((input) => {
    const valueEl = page.querySelector(`[data-ui-range-value="${input.name}"]`);
    if (!valueEl) return;
    const syncDisplay = () => {
      valueEl.textContent = input.value;
      if (input.name === 'surfaceOpacity') {
        ['dark', 'light'].forEach((theme) => syncGlassPreview(theme));
      }
    };
    const sync = () => {
      syncDisplay();
      if (['bgBlur', 'bgOverlay', 'surfaceOpacity', 'surfaceBlur'].includes(input.name)) {
        setResetWrapVisible('sliders', true);
      }
      if (input.name === 'radiusScale') setResetWrapVisible('shape', true);
      if (input.name === 'headingScale') setResetWrapVisible('typography', true);
      if (input.name === 'manuscriptInk' || input.name === 'manuscriptSize') {
        setResetWrapVisible('manuscript', true);
      }
      schedulePreview();
    };
    input.addEventListener('input', sync);
    syncDisplay();
  });

  page.querySelectorAll('[name="bgSize"], [name="bgPosition"]').forEach((sel) => {
    sel.addEventListener('change', () => {
      setResetWrapVisible('sliders', true);
      schedulePreview();
    });
  });

  function setHiddenFlag(name, auto) {
    const el = page.querySelector(`[name="${name}"]`);
    if (el) el.value = auto ? '1' : '0';
  }

  function setRangeField(name, value) {
    const input = page.querySelector(`[form="ui-main-form"][name="${name}"]`);
    if (!input) return;
    input.value = value;
    page.querySelector(`[data-ui-range-value="${name}"]`)?.replaceChildren(String(value));
  }

  function setOverlayColor(theme, color, auto) {
    const colorInput = page.querySelector(`[data-ui-overlay="${theme}"]`);
    const autoChk = page.querySelector(`[data-ui-overlay-auto="${theme}"]`);
    const hidden = page.querySelector(`#ui-overlay-auto-${theme}`);
    const hexEl = page.querySelector(`[data-ui-overlay-hex="${theme}"]`);
    if (autoChk) autoChk.checked = auto;
    if (hidden) hidden.value = auto ? '1' : '0';
    if (colorInput) {
      colorInput.disabled = auto;
      if (!auto && color) colorInput.value = color;
    }
    if (hexEl && !auto && color) hexEl.textContent = color;
  }

  function applySlidersState(st) {
    setRangeField('bgBlur', st.blur);
    setRangeField('bgOverlay', st.bgContrast);
    setRangeField('surfaceOpacity', st.surfaceOpacity);
    setRangeField('surfaceBlur', st.surfaceBlur);
    const bgSize = page.querySelector('[name="bgSize"]');
    if (bgSize) bgSize.value = st.bgSize;
    const bgPos = page.querySelector('[name="bgPosition"]');
    if (bgPos) bgPos.value = st.bgPosition;
    ['dark', 'light'].forEach((theme) => syncGlassPreview(theme));
  }

  function applyColorsState(st) {
    const dynamic = page.querySelector('[name="dynamicThemeFromBg"]');
    if (dynamic) dynamic.checked = Boolean(st.dynamicThemeFromBg);
    syncDynamicBaseColorInputs();
    for (const theme of ['dark', 'light']) {
      const sfx = theme === 'dark' ? 'Dark' : 'Light';
      setRowColor(colorRow(theme, 'surface'), st[`glassColor${sfx}`]);
      const roles = {
        text: ['glassText', 'glassTextAuto'],
        muted: ['glassMuted', 'glassMutedAuto'],
        link: ['glassLink', 'glassLinkAuto'],
        accent: ['glassAccent', 'glassAccentAuto'],
      };
      for (const [role, [colorKey, autoKey]] of Object.entries(roles)) {
        const row = colorRow(theme, role);
        setRowAuto(row, Boolean(st[`${autoKey}${sfx}`]));
        setRowColor(row, st[`${colorKey}${sfx}`]);
      }
      setOverlayColor(theme, st[`overlayColor${sfx}`], Boolean(st[`overlayColorAuto${sfx}`]));
      syncGlassPreview(theme);
    }
    markActivePreset(st.activePreset || '');
  }

  function applyShapeState(st) {
    const radiusPreset = page.querySelector('[name="radiusPreset"]');
    if (radiusPreset) radiusPreset.value = st.radiusPreset;
    setRangeField('radiusScale', st.radiusScale);
    const shadow = page.querySelector('[name="shadowPreset"]');
    if (shadow) shadow.value = st.shadowPreset;
    syncRadiusScaleField();
  }

  function applyTypographyState(st) {
    const fontFamily = page.querySelector('[name="fontFamily"]');
    if (fontFamily) fontFamily.value = st.fontFamily;
    const fontSize = page.querySelector('[name="fontSize"]');
    if (fontSize) fontSize.value = String(st.fontSize);
    setRangeField('headingScale', st.headingScale);
    const density = page.querySelector('[name="density"]');
    if (density) density.value = st.density;
    page.querySelectorAll('.ui-font-upload-toolbar .ui-asset-remove-form').forEach((form) => {
      form.hidden = !st.hasCustomFont;
    });
  }

  function applyManuscriptState(st) {
    const font = page.querySelector('[name="manuscriptFont"]');
    if (font) font.value = st.manuscriptFont || 'pochaevsk';
    setRangeField('manuscriptInk', st.manuscriptInk);
    setRangeField('manuscriptSize', st.manuscriptSize);
    const text = page.querySelector('[name="manuscriptText"]');
    if (text) text.value = st.manuscriptText || '';
  }

  function applyCoverState(st) {
    const font = page.querySelector('[name="coverTitleFont"]');
    if (font) font.value = st.coverTitleFont;
    const color = page.querySelector('[name="coverTitleColor"]');
    if (color && st.coverTitleColor) color.value = st.coverTitleColor;
    setRangeField('coverTitleSize', st.coverTitleSize);
    setRangeField('coverTitleX', st.coverTitleX);
    setRangeField('coverTitleY', st.coverTitleY);
    setRangeField('coverTitleShadow', st.coverTitleShadow);
    applyUiAssetState('cover', {
      coverFallbackUrl: st.coverFallbackUrl,
      coverFallbackLightUrl: st.coverFallbackLightUrl,
      hasCustomCover: st.hasCustomCover,
    }, st);
  }

  function updateResetWraps(st) {
    setResetWrapVisible('sliders', st.hasCustomThemeSliders);
    setResetWrapVisible('colors', st.hasCustomThemeColors);
    setResetWrapVisible('shape', st.hasCustomThemeShape);
    setResetWrapVisible('typography', st.hasCustomThemeTypography);
    setResetWrapVisible('cover', st.hasCustomCoverFallback);
    setResetWrapVisible('manuscript', st.hasCustomManuscript);
  }

  const RESET_FLASH = {
    sliders: 'admin.ui.flashResetSliders',
    colors: 'admin.ui.flashResetColors',
    shape: 'admin.ui.flashResetShape',
    typography: 'admin.ui.flashResetTypography',
    cover: 'admin.ui.flashResetCover',
    manuscript: 'admin.ui.flashResetManuscript',
  };

  async function runAppearanceReset(section) {
    const flashKey = RESET_FLASH[section];
    if (!flashKey) return;
    const btn = page.querySelector(`[data-ui-reset="${section}"]`);
    if (btn?.disabled) return;
    const label = (btn?.textContent || section).trim();
    if (!(await confirmAction(uiTp('admin.ui.confirmResetSection', { label }), { danger: true }))) return;
    if (btn) btn.disabled = true;
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch(`/api/admin/ui/reset/${encodeURIComponent(section)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify(editTheme ? { theme: editTheme } : {}),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || uiT('app.errorPrefix'));
      const st = data.state;
      if (!st) throw new Error(uiT('app.errorPrefix'));
      if (section === 'sliders') applySlidersState(st);
      else if (section === 'colors') applyColorsState(st);
      else if (section === 'shape') applyShapeState(st);
      else if (section === 'typography') applyTypographyState(st);
      else if (section === 'cover') applyCoverState(st);
      else if (section === 'manuscript') applyManuscriptState(st);
      updateResetWraps(st);
      schedulePreview();
      patchDirtyFormBaseline('ui-main-form', section);
      showToast(uiT(flashKey), 'success');
    } catch (error) {
      showToast(error.message || uiT('app.errorPrefix'), 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  page.querySelectorAll('[data-ui-reset]').forEach((btn) => {
    btn.addEventListener('click', () => runAppearanceReset(btn.dataset.uiReset));
  });

  async function runRefreshBgPalette() {
    const btn = page.querySelector('[data-ui-refresh-bg-palette]');
    if (btn?.disabled) return;
    if (btn) btn.disabled = true;
    try {
      const csrf = getCsrfTokenFromPage();
      const resp = await fetch('/api/admin/ui/refresh-bg-palette', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify(editTheme ? { theme: editTheme } : {}),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || uiT('app.errorPrefix'));
      const st = data.state;
      if (!st) throw new Error(uiT('app.errorPrefix'));
      applyColorsState(st);
      updateResetWraps(st);
      schedulePreview();
      patchDirtyFormBaseline('ui-main-form', 'colors');
      showToast(uiT('admin.ui.flashBgPaletteRefreshed'), 'success');
    } catch (error) {
      showToast(error.message || uiT('app.errorPrefix'), 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  page.querySelector('[data-ui-refresh-bg-palette]')?.addEventListener('click', () => runRefreshBgPalette());

  // Sync live preview with the current form (preserves panel glass after asset changes).
  showPreviewBar = false;
  schedulePreview({ showBar: false });
}

function attachAccountNavSelect() {
  document.querySelectorAll('[data-account-nav-select]').forEach((sel) => {
    if (sel.dataset.bound === '1') return;
    sel.dataset.bound = '1';
    sel.addEventListener('change', () => {
      const url = sel.value;
      if (!url) return;
      const cur = `${window.location.pathname}${window.location.search}`;
      if (url !== cur) window.location.assign(url);
    });
  });
}

function resolveBookIdFromRow(row) {
  if (!row) return '';
  if (typeof resolveBookIdFromElement === 'function') {
    const fromEl = resolveBookIdFromElement(row);
    if (fromEl) return fromEl;
  }
  return row.dataset.bookId || row.dataset.removeReading || '';
}

/** «Убрать» на странице «Читаю» (/library/continue): те же запросы и «Отменить», что в профиле. */
function attachReadingRemoveActions() {
  if (!document.querySelector('[data-reading-remove]')) return;
  const bumpHintTotal = (delta) => {
    const strong = document.querySelector('.list-context-hint strong');
    if (!strong) return;
    const n = parseInt(String(strong.textContent).replace(/\D/g, ''), 10);
    if (Number.isFinite(n)) strong.textContent = formatClientInt(Math.max(0, n + delta));
  };
  document.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-reading-remove]');
    if (!btn) return;
    event.preventDefault();
    const card = btn.closest('.card, .author-flibusta-book');
    const bookId = resolveBookIdFromElement(btn);
    if (!card || !bookId) {
      showToast(uiT('app.removeReadingFail'), 'error');
      return;
    }
    const title = (card.querySelector('.meta h3 a, .author-flibusta-title')?.textContent || '').trim();
    const msg = title ? uiTp('app.removeReadingConfirm', { title }) : uiT('app.removeReadingConfirmShort');
    if (!await confirmAction(msg, { danger: true })) return;

    const lastOpenedAt = btn.dataset.readingLastOpened || '';
    const openCount = Math.max(1, Number(btn.dataset.readingOpenCount) || 1);
    btn.disabled = true;
    try {
      const r = await fetch(apiReadingHistoryPath(bookId), { method: 'DELETE', credentials: 'same-origin' });
      if (await handleAuthRequired(r)) return;
      if (!r.ok) {
        btn.disabled = false;
        showToast(uiT('app.removeReadingFail'), 'error');
        return;
      }
    } catch {
      btn.disabled = false;
      showToast(uiT('app.networkError'), 'error');
      return;
    }
    card.style.display = 'none';
    bumpHintTotal(-1);
    const removeTimer = window.setTimeout(() => {
      if (card.style.display !== 'none') return;
      card.remove();
      // Last card of the page gone: reload to show the empty state / the previous page.
      if (!document.querySelector('[data-reading-remove]')) window.location.reload();
    }, 5500);
    showToast(uiT('app.removedFromReading'), 'success', {
      actionLabel: uiT('app.undo'),
      duration: 5000,
      onAction: () => {
        window.clearTimeout(removeTimer);
        void (async () => {
          try {
            const restore = await fetch(apiReadingHistoryPath(bookId), {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ lastOpenedAt, openCount })
            });
            if (await handleAuthRequired(restore)) return;
            if (!restore.ok) {
              showToast(uiT('app.restoreReadingFail'), 'error');
              return;
            }
            card.style.display = '';
            btn.disabled = false;
            bumpHintTotal(1);
          } catch {
            showToast(uiT('app.networkError'), 'error');
          }
        })();
      }
    });
  });
}

function attachProfileRemoveActions() {
  for (const btn of document.querySelectorAll('[data-remove-reading]')) {
    btn.addEventListener('click', async () => {
      const row = btn.closest('.profile-list-item');
      const bookId = resolveBookIdFromRow(row);
      if (!bookId) {
        showToast(uiT('app.removeReadingFail'), 'error');
        return;
      }
      const title = (row?.querySelector('a')?.textContent || '').trim();
      const msg = title ? uiTp('app.removeReadingConfirm', { title }) : uiT('app.removeReadingConfirmShort');
      if (!await confirmAction(msg, { danger: true })) return;

      const lastOpenedAt = row?.dataset.readingLastOpened || '';
      const openCount = Math.max(1, Number(row?.dataset.readingOpenCount) || 1);

      try {
        const r = await fetch(apiReadingHistoryPath(bookId), { method: 'DELETE', credentials: 'same-origin' });
        if (await handleAuthRequired(r)) return;
        if (!r.ok) {
          showToast(uiT('app.removeReadingFail'), 'error');
          return;
        }
        if (!row) return;
        row.style.display = 'none';
        bumpProfileReadingTotal(-1);
        const removeTimer = window.setTimeout(() => {
          if (row.style.display === 'none') row.remove();
        }, 5500);
        showToast(uiT('app.removedFromReading'), 'success', {
          actionLabel: uiT('app.undo'),
          duration: 5000,
          onAction: () => {
            window.clearTimeout(removeTimer);
            void (async () => {
              try {
                const restore = await fetch(apiReadingHistoryPath(bookId), {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ lastOpenedAt, openCount })
                });
                if (await handleAuthRequired(restore)) return;
                if (!restore.ok) {
                  showToast(uiT('app.restoreReadingFail'), 'error');
                  return;
                }
                row.style.display = '';
                bumpProfileReadingTotal(1);
              } catch {
                showToast(uiT('app.networkError'), 'error');
              }
            })();
          }
        });
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    });
  }
  for (const btn of document.querySelectorAll('[data-remove-bookmark]')) {
    btn.addEventListener('click', async () => {
      const bmId = btn.dataset.removeBookmark;
      const row = btn.closest('.profile-list-item');
      const bookId = row?.dataset.readerBmBookId;
      const position = row?.dataset.readerBmPosition ?? '';
      const bmTitle = row?.dataset.readerBmTitle ?? '';
      const link = row?.querySelector('a');
      const labelText = (link?.textContent || '').trim();
      const msg = labelText ? uiTp('app.deleteReaderBmConfirm', { label: labelText }) : uiT('app.deleteReaderBmConfirmShort');
      if (!await confirmAction(msg, { danger: true })) return;

      if (!bookId) {
        showToast(uiT('app.readerBmBookUnknown'), 'error');
        return;
      }

      try {
        const r = await fetch(`/api/reader-bookmarks/${encodeURIComponent(bmId)}`, { method: 'DELETE', credentials: 'same-origin' });
        if (await handleAuthRequired(r)) return;
        if (r.status === 404) {
          const error = await r.json().catch(() => null);
          if (error?.code === 'BOOKMARK_INVALID_ID') {
            window.location.reload();
            return;
          }
        }
        if (!r.ok) {
          showToast(uiT('app.readerBmDeleteFail'), 'error');
          return;
        }
        if (!row) return;
        row.style.display = 'none';
        bumpProfileReaderBmTotal(-1);
        const removeTimer = window.setTimeout(() => {
          if (row.style.display === 'none') row.remove();
        }, 5500);
        showToast(uiT('app.readerBmDeleted'), 'success', {
          actionLabel: uiT('app.undo'),
          duration: 5000,
          onAction: () => {
            window.clearTimeout(removeTimer);
            void (async () => {
              try {
                const restore = await fetch(`${apiBookPath(bookId, 'bookmarks')}`, {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ position, title: bmTitle })
                });
                if (await handleAuthRequired(restore)) return;
                if (!restore.ok) {
                  showToast(uiT('app.readerBmRestoreFail'), 'error');
                  return;
                }
                const payload = await restore.json();
                const newId = payload.id;
                if (newId != null) {
                  row.dataset.profileBookmark = String(newId);
                  btn.dataset.removeBookmark = String(newId);
                }
                row.style.display = '';
                bumpProfileReaderBmTotal(1);
              } catch {
                showToast(uiT('app.networkError'), 'error');
              }
            })();
          }
        });
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    });
  }
}

function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText && window.isSecureContext) {
    return navigator.clipboard.writeText(text);
  }
  return new Promise((resolve, reject) => {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(area);
    area.select();
    try {
      if (document.execCommand('copy')) resolve();
      else reject(new Error('copy failed'));
    } catch (error) {
      reject(error);
    } finally {
      area.remove();
    }
  });
}

function attachNotesPage() {
  const page = document.querySelector('[data-notes-page]');
  if (!page) return;
  const toolbar = page.querySelector('[data-notes-toolbar]');
  const selectAll = page.querySelector('[data-notes-select-all]');
  const selectedLabel = page.querySelector('[data-notes-selected]');
  const bulkMenu = page.querySelector('[data-notes-bulk]');
  const bulkDelete = page.querySelector('[data-notes-bulk-delete]');
  const cards = () => [...page.querySelectorAll('.note-card')];
  const selectedCards = () => cards().filter((card) => card.querySelector('[data-note-select]')?.checked);
  const selectedIds = () => selectedCards().map((card) => Number(card.dataset.noteId));

  function jsonHeaders() {
    const csrfMeta = document.querySelector('meta[name="csrf-token"]');
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (csrfMeta) headers['x-csrf-token'] = csrfMeta.content;
    return headers;
  }

  async function request(url, method, body) {
    const response = await fetch(url, {
      method, credentials: 'same-origin', headers: jsonHeaders(), body: body ? JSON.stringify(body) : undefined
    });
    if (await handleAuthRequired(response)) return null;
    const data = await response.json().catch(() => null);
    return { ok: response.ok && data?.ok !== false, data };
  }

  function syncSelection() {
    const all = cards();
    const count = selectedIds().length;
    for (const card of all) card.classList.toggle('is-selected', Boolean(card.querySelector('[data-note-select]')?.checked));
    if (selectAll) {
      selectAll.checked = all.length > 0 && count === all.length;
      selectAll.indeterminate = count > 0 && count < all.length;
    }
    if (selectedLabel) {
      selectedLabel.hidden = !count;
      selectedLabel.textContent = count ? uiTp('notes.select.count', { count }) : '';
    }
    if (bulkMenu) bulkMenu.hidden = !count;
    if (bulkDelete) bulkDelete.hidden = !count;
  }

  function removeCards(list) {
    for (const card of list) {
      const group = card.closest('.notes-group');
      card.remove();
      if (group && !group.querySelector('.note-card')) group.remove();
    }
    if (!cards().length) {
      window.location.reload();
      return;
    }
    syncSelection();
  }

  function applyCardColor(card, color) {
    card.className = card.className.replace(/\bnote-card-\w+/, `note-card-${color}`);
    card.dataset.noteColor = color;
    const swatch = card.querySelector('.note-meta-color .notes-swatch');
    if (swatch) swatch.className = `notes-swatch notes-swatch-${color}`;
    const label = card.querySelector('[data-note-color-label]');
    if (label) label.textContent = uiT(`notes.color.${color}`);
    const radio = card.querySelector(`.note-edit input[value="${color}"]`);
    if (radio) radio.checked = true;
  }

  function noteCopyText(card) {
    const quote = card.querySelector('.note-quote')?.textContent.trim() || '';
    const note = card.querySelector('.note-comment')?.textContent.trim() || '';
    const book = card.dataset.noteBook || '';
    return [quote && `\u00ab${quote}\u00bb`, note, book && `\u2014 ${book}`].filter(Boolean).join('\n\n');
  }

  function closeMenu(el) {
    el.closest('details')?.removeAttribute('open');
  }

  for (const select of page.querySelectorAll('[data-notes-autosubmit]')) {
    select.addEventListener('change', () => select.form?.submit());
  }

  selectAll?.addEventListener('change', () => {
    for (const box of page.querySelectorAll('[data-note-select]')) box.checked = selectAll.checked;
    syncSelection();
  });
  page.addEventListener('change', (event) => {
    if (event.target instanceof Element && event.target.matches('[data-note-select]')) syncSelection();
  });

  page.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || !form.classList.contains('note-edit')) return;
    event.preventDefault();
    const card = form.closest('.note-card');
    const note = form.elements.note.value;
    const color = form.querySelector('input[type="radio"]:checked')?.value || card.dataset.noteColor;
    try {
      const result = await request(card.dataset.noteUrl, 'PATCH', { note, color });
      if (!result) return;
      if (!result.ok) {
        showToast(result.data?.error || uiT('notes.saveFail'), 'error');
        return;
      }
      const comment = card.querySelector('.note-comment');
      comment.textContent = note.trim();
      comment.hidden = !note.trim();
      applyCardColor(card, color);
      form.hidden = true;
      showToast(uiT('notes.saved'), 'success');
    } catch {
      showToast(uiT('app.networkError'), 'error');
    }
  });

  page.addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const card = target.closest('.note-card');

    if (card && target.closest('[data-note-copy]')) {
      try {
        await copyTextToClipboard(noteCopyText(card));
        showToast(uiT('notes.copied'), 'success');
      } catch {
        showToast(uiT('notes.copyFail'), 'error');
      }
      return;
    }
    if (card && target.closest('[data-note-edit]')) {
      const form = card.querySelector('.note-edit');
      form.hidden = !form.hidden;
      if (!form.hidden) form.elements.note.focus();
      return;
    }
    if (card && target.closest('[data-note-edit-cancel]')) {
      const form = card.querySelector('.note-edit');
      form.elements.note.value = card.querySelector('.note-comment')?.textContent || '';
      const radio = form.querySelector(`input[value="${card.dataset.noteColor}"]`);
      if (radio) radio.checked = true;
      form.hidden = true;
      return;
    }
    if (card && target.closest('[data-note-delete]')) {
      if (!await confirmAction(uiT('notes.deleteConfirm'), { danger: true })) return;
      try {
        const result = await request(card.dataset.noteUrl, 'DELETE');
        if (!result) return;
        if (!result.ok) {
          showToast(uiT('app.annotationDeleteFail'), 'error');
          return;
        }
        showToast(uiT('notes.deleted'), 'success');
        removeCards([card]);
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
      return;
    }

    const exportBtn = target.closest('[data-notes-export]');
    if (exportBtn && toolbar) {
      closeMenu(exportBtn);
      const params = new URLSearchParams(toolbar.dataset.notesFilterQs || '');
      params.set('format', exportBtn.dataset.notesExport);
      const ids = selectedIds();
      if (ids.length) params.set('ids', ids.join(','));
      window.location.href = `/api/reader-notes/export?${params}`;
      return;
    }

    const sendBtn = target.closest('[data-notes-send]');
    if (sendBtn && toolbar) {
      closeMenu(sendBtn);
      const body = Object.fromEntries(new URLSearchParams(toolbar.dataset.notesFilterQs || ''));
      body.format = sendBtn.dataset.notesSend;
      const ids = selectedIds();
      if (ids.length) body.ids = ids;
      sendBtn.disabled = true;
      showToast(uiT('notes.send.sending'), 'info');
      try {
        const result = await request('/api/reader-notes/send', 'POST', body);
        if (!result) return;
        if (result.ok) showToast(result.data?.message || uiT('notes.send.sent'), 'success');
        else showToast(result.data?.error || uiT('notes.send.fail'), 'error');
      } catch {
        showToast(uiT('app.networkError'), 'error');
      } finally {
        sendBtn.disabled = false;
      }
      return;
    }

    const colorBtn = target.closest('[data-notes-bulk-color]');
    if (colorBtn) {
      closeMenu(colorBtn);
      const list = selectedCards();
      const color = colorBtn.dataset.notesBulkColor;
      if (!list.length) return;
      try {
        const result = await request('/api/reader-notes/bulk', 'POST', { action: 'color', color, ids: list.map((c) => Number(c.dataset.noteId)) });
        if (!result) return;
        if (!result.ok) {
          showToast(result.data?.error || uiT('notes.bulk.fail'), 'error');
          return;
        }
        for (const c of list) applyCardColor(c, color);
        showToast(uiTp('notes.bulk.recolored', { count: result.data?.updated ?? list.length }), 'success');
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
      return;
    }

    if (target.closest('[data-notes-bulk-delete]')) {
      const list = selectedCards();
      if (!list.length) return;
      if (!await confirmAction(uiTp('notes.bulk.confirmDelete', { count: list.length }), { danger: true })) return;
      try {
        const result = await request('/api/reader-notes/bulk', 'POST', { action: 'delete', ids: list.map((c) => Number(c.dataset.noteId)) });
        if (!result) return;
        if (!result.ok) {
          showToast(result.data?.error || uiT('notes.bulk.fail'), 'error');
          return;
        }
        showToast(uiTp('notes.bulk.deleted', { count: result.data?.deleted ?? list.length }), 'success');
        removeCards(list);
      } catch {
        showToast(uiT('app.networkError'), 'error');
      }
    }
  });
}

function registrationInviteShareUrl(token, serverUrl) {
  const code = String(token || '').trim();
  const fromServer = String(serverUrl || '').trim();
  if (/^https?:\/\//i.test(fromServer)) return fromServer;
  if (fromServer.includes('/register?invite=')) {
    try {
      return new URL(fromServer, window.location.origin).href;
    } catch {
      /* fall through */
    }
  }
  if (!code) return '';
  return `${window.location.origin}/register?invite=${encodeURIComponent(code)}`;
}

function attachRegistrationInviteForm() {
  const form = document.getElementById('registration-invite-form');
  if (!form) return;
  const tokenInput = document.getElementById('registration-invite-token');
  const linkWrap = document.getElementById('registration-invite-link-wrap');
  const linkInput = document.getElementById('registration-invite-url');
  const copyBtn = form.querySelector('[data-copy-invite]');
  const syncInviteLink = (token, serverUrl) => {
    const url = registrationInviteShareUrl(token, serverUrl);
    if (linkInput) linkInput.value = url;
    if (copyBtn) {
      if (url) copyBtn.setAttribute('data-copy-text', url);
      else copyBtn.removeAttribute('data-copy-text');
    }
    if (linkWrap) linkWrap.style.display = url ? '' : 'none';
    return url;
  };
  copyBtn?.addEventListener('click', async () => {
    const text = registrationInviteShareUrl(tokenInput?.value, linkInput?.value || copyBtn.getAttribute('data-copy-text'));
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast(copyBtn.getAttribute('data-copy-done') || uiT('admin.users.inviteCopied'), 'success');
    } catch {
      if (linkInput) {
        linkInput.focus();
        linkInput.select();
      }
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const btn = event.submitter || form.querySelector('button[type="submit"]');
    const params = new URLSearchParams(new FormData(form));
    if (btn?.name) params.set(btn.name, btn.value);
    const csrfMeta = document.querySelector('meta[name="csrf-token"]');
    const headers = { Accept: 'application/json' };
    if (csrfMeta) headers['x-csrf-token'] = csrfMeta.content;
    const prevHtml = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.running') || '\u0412\u044b\u043f\u043e\u043b\u043d\u044f\u0435\u0442\u0441\u044f\u2026');
    }
    const endpoint = form.getAttribute('action') || '/admin/settings/registration-invite';
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: params
      });
      const data = await response.json().catch(() => null);
      if (!data) {
        showToast(uiT('app.networkError'), 'error');
        return;
      }
      if (!data.ok) {
        showToast(data.flash || uiT('app.errorPrefix'), 'error');
        return;
      }
      if (tokenInput && typeof data.token === 'string') tokenInput.value = data.token;
      syncInviteLink(data.token, data.url);
      if (data.flash) showToast(data.flash, 'success');
    } catch {
      showToast(uiT('app.networkError'), 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = prevHtml;
      }
    }
  });
}

function attachCopyButtons() {
  document.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-copy-from], [data-copy-text]');
    if (!btn || btn.hasAttribute('data-copy-invite')) return;
    const input = document.querySelector(btn.getAttribute('data-copy-from') || '');
    const text = String(btn.getAttribute('data-copy-text') || input?.value || '').trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast(btn.getAttribute('data-copy-done') || uiT('admin.users.inviteCopied'), 'success');
    } catch {
      input?.focus();
      input?.select();
    }
  });
}

function attachAdminRecaptchaDisclosure() {
  const details = document.querySelector('.admin-recaptcha-disclosure, [data-admin-collapse="recaptcha"], [data-admin-collapse="admin-recaptcha"]')
    || document.querySelector('form[action="/admin/settings/recaptcha"]')?.closest('details');
  if (!details) return;
  const form = details.querySelector('form[action="/admin/settings/recaptcha"]');

  function collapseRecaptchaDisclosure() {
    details.open = false;
    details.removeAttribute('open');
    const active = document.activeElement;
    if (active && details.contains(active) && typeof active.blur === 'function') {
      active.blur();
    }
  }

  function stripRecaptchaSavedFromUrl() {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('recaptcha') !== 'saved') return;
      params.delete('recaptcha');
      const q = params.toString();
      const path = `${window.location.pathname}${q ? `?${q}` : ''}${window.location.hash}`;
      window.history.replaceState(null, '', path);
    } catch { /* ignore */ }
  }

  function applySavedRecaptchaState() {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('recaptcha') !== 'saved') return;
      collapseRecaptchaDisclosure();
      stripRecaptchaSavedFromUrl();
      requestAnimationFrame(() => {
        collapseRecaptchaDisclosure();
      });
    } catch { /* ignore */ }
  }

  applySavedRecaptchaState();
  window.addEventListener('pageshow', (ev) => {
    if (ev.persisted) applySavedRecaptchaState();
  });

  if (form) {
    form.addEventListener('submit', () => {
      collapseRecaptchaDisclosure();
    });
  }

  document.addEventListener('click', (e) => {
    if (!details.open) return;
    const t = e.target;
    if (t instanceof Node && details.contains(t)) return;
    collapseRecaptchaDisclosure();
  });
}

function attachSourceEdit() {
  const editBtns = document.querySelectorAll('[data-edit-source]');
  if (!editBtns.length) return;

  for (const btn of editBtns) {
    const id = btn.dataset.editSource;
    const editRow = document.getElementById(`source-edit-${id}`);
    const nameInput = editRow?.querySelector(`[data-edit-name="${id}"]`);
    const pathInput = editRow?.querySelector(`[data-edit-path="${id}"]`);
    const hint = editRow?.querySelector(`[data-edit-hint="${id}"]`);
    const checkBtn = editRow?.querySelector(`[data-check-edit="${id}"]`);
    const saveBtn = editRow?.querySelector(`[data-save-edit="${id}"]`);
    const cancelBtn = editRow?.querySelector(`[data-cancel-edit="${id}"]`);
    const actionsDiv = document.querySelector(`[data-source-actions="${id}"]`);
    const nameText = document.querySelector(`[data-source-name="${id}"]`);
    const pathText = document.querySelector(`[data-path-status="${id}"]`);

    if (!editRow || !nameInput || !pathInput || !hint || !checkBtn || !saveBtn || !cancelBtn) continue;

    const showEditor = () => {
      editRow.style.display = '';
      if (actionsDiv) actionsDiv.style.display = 'none';
      hint.textContent = '';
      hint.style.color = '';
      nameInput.focus();
    };
    const hideEditor = () => {
      editRow.style.display = 'none';
      if (actionsDiv) actionsDiv.style.display = '';
      hint.textContent = '';
      hint.style.color = '';
    };

    btn.addEventListener('click', showEditor);
    cancelBtn.addEventListener('click', hideEditor);

    checkBtn.addEventListener('click', async () => {
      hint.textContent = uiT('app.adminProbeRunning') || 'Checking…';
      hint.style.color = '';
      try {
        const probe = await fetch('/api/sources/probe', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ path: pathInput.value })
        }).then(r => r.json());
        if (probe.ok && probe.exists) {
          hint.textContent = (uiT('app.adminPathFound') || 'Path found') + (probe.isFile ? ' (INPX)' : ` (${probe.inpxFiles?.length ?? 0} INPX)`);
          hint.style.color = 'var(--success)';
        } else {
          hint.textContent = uiT('app.adminPathMissing') || 'Path not found';
          hint.style.color = 'var(--danger)';
        }
      } catch {
        hint.textContent = 'Error';
        hint.style.color = 'var(--danger)';
      }
    });

    saveBtn.addEventListener('click', async () => {
      const newName = nameInput.value.trim();
      const newPath = pathInput.value.trim();
      if (!newName || !newPath) return;
      saveBtn.disabled = true;
      try {
        const csrf = getCsrfTokenFromPage();
        const headers = { 'Content-Type': 'application/json' };
        if (csrf) headers['X-CSRF-Token'] = csrf;
        const resp = await fetch(`/api/admin/sources/${id}/edit`, {
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({ name: newName, path: newPath })
        });
        const data = await resp.json().catch(() => ({}));
        if (data.ok && data.source) {
          if (nameText) nameText.textContent = data.source.name;
          if (pathText) pathText.textContent = data.source.path;
          const row = document.querySelector(`tr[data-source-id="${id}"]`);
          if (row) row.dataset.sourcePath = data.source.path;
          const delBtn = document.querySelector(`[data-delete-source="${id}"]`);
          if (delBtn) delBtn.dataset.sourceName = data.source.name;
          hideEditor();
          showToast(uiT('app.adminPathSaved') || 'Saved', 'success');
        } else {
          hint.textContent = data.error || 'Error';
          hint.style.color = 'var(--danger)';
        }
      } catch {
        hint.textContent = 'Error';
        hint.style.color = 'var(--danger)';
      } finally {
        saveBtn.disabled = false;
      }
    });
  }

  /* Автопроверка текущих путей при загрузке страницы */
  async function checkCurrentPaths() {
    for (const row of document.querySelectorAll('tr[data-source-id]')) {
      const id = row.dataset.sourceId;
      const pathText = row.querySelector(`[data-path-status="${id}"]`);
      if (!pathText || !id) continue;
      try {
        const res = await fetch(`/api/admin/sources/${id}/check-path`, { credentials: 'same-origin' });
        const data = await res.json();
        if (!data.exists) {
          pathText.style.color = 'var(--danger)';
          pathText.title = uiT('app.adminPathMissing') || 'Path not found — click Edit to fix';
        } else {
          pathText.style.color = '';
          pathText.title = '';
        }
      } catch {
        /* ignore */
      }
    }
  }
  checkCurrentPaths();
}

function attachSourcesReindex() {
  const buttons = document.querySelectorAll('[data-reindex-btn]');
  if (!buttons.length) return;
  const controlsRoot = document.querySelector('[data-admin-index-controls]');
  if (controlsRoot) {
    const currentController = String(controlsRoot.dataset.progressController || '');
    if (currentController && currentController !== 'sources-reindex') return;
    controlsRoot.dataset.progressController = 'sources-reindex';
  }

  const progress = document.getElementById('sources-index-progress');
  const progressText = document.getElementById('sources-progress-text');
  const progressArchive = document.getElementById('sources-progress-archive');
  const progressBar = document.getElementById('sources-progress-bar');
  const progressTime = document.getElementById('sources-progress-time');
  const pauseToggleButtons = [...document.querySelectorAll('[data-operation-action="reindex-toggle-pause"]')];
  const stopButtons = [...document.querySelectorAll('[data-operation-action="reindex-stop"]')];
  let polling = false;

  function showProgress(text, percent, archiveText = '', timeText = '') {
    if (progress) progress.style.display = '';
    if (progressText) progressText.innerHTML = text;
    if (progressArchive) progressArchive.textContent = archiveText ? String(archiveText) : '';
    if (progressBar) progressBar.style.width = Math.min(100, Math.max(0, percent)) + '%';
    if (progressTime) progressTime.textContent = timeText;
  }

  function hideProgress() {
    if (progress) progress.style.display = 'none';
  }

  function setButtonsDisabled(disabled) {
    buttons.forEach((b) => { b.disabled = disabled; });
  }

  function syncIndexControlButtons(status) {
    if (!pauseToggleButtons.length && !stopButtons.length) return;
    const active = Boolean(status?.active);
    const paused = Boolean(status?.pauseRequested || status?.paused);
    for (const btn of pauseToggleButtons) {
      btn.disabled = !active;
      btn.dataset.reindexPaused = paused ? '1' : '0';
      btn.dataset.operationLabel = paused ? uiT('app.adminIndexResumeLabel') : uiT('app.adminIndexPauseLabel');
      btn.textContent = paused ? uiT('app.adminIndexResume') : uiT('app.adminIndexPause');
    }
    for (const btn of stopButtons) {
      btn.disabled = !active;
    }
  }

  async function refreshSourcesTable() {
    try {
      const res = await fetch('/api/sources', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!res.ok) return;
      const loc = getUiLocale() === 'en' ? 'en-US' : 'ru-RU';
      const { sources } = await res.json();
      for (const s of sources) {
        const row = document.querySelector(`tr[data-source-id="${s.id}"]`);
        if (!row) continue;
        const booksCell = row.querySelector('[data-source-books]');
        if (booksCell) booksCell.textContent = Number(s.bookCount || 0).toLocaleString(loc);
        const indexedCell = row.querySelector('[data-source-indexed]');
        if (indexedCell) {
          if (s.lastIndexedAt) {
            try { indexedCell.textContent = new Date(s.lastIndexedAt).toLocaleDateString(loc, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); }
            catch { indexedCell.textContent = s.lastIndexedAt; }
          } else {
            indexedCell.textContent = '\u2014';
          }
        }
      }
    } catch {}
  }

  async function pollProgress() {
    if (polling) return;
    polling = true;
    setButtonsDisabled(true);

    const POLL_MS = 1500;
    const MAX_CONSECUTIVE_POLL_FAILS = 20;
    let consecutiveFails = 0;
    let stoppedWhileActiveUnknown = false;

    while (true) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      try {
        const res = await fetch('/api/index-status', { credentials: 'same-origin' });
        if (!res.ok) {
          consecutiveFails += 1;
          if (consecutiveFails >= MAX_CONSECUTIVE_POLL_FAILS) {
            stoppedWhileActiveUnknown = true;
            break;
          }
          continue;
        }
        const status = await res.json();
        consecutiveFails = 0;
        syncIndexControlButtons(status);
        const phase = String(status?.phase || '');
        const stillBusy = Boolean(status?.active) || phase === 'maintenance';
        if (stillBusy) {
          const imported = Math.max(0, Math.floor(Number(status.importedBooks) || 0));
          const unique = Math.max(0, Math.floor(Number(status.uniqueBooks) || 0));
          const phaseDone = Number(status.phaseDone || 0);
          const phaseTotal = Number(status.phaseTotal || 0);
          const phaseLabel = String(status.phaseLabel || '');
          let percent = 0;
          let title = escapeHtml(uiT('app.adminIndexingLabel'));
          let detail = '';
          let indeterminate = false;
          if (phase === 'fts') {
            percent = phaseTotal > 0 ? Math.min(100, Math.round((phaseDone / phaseTotal) * 100)) : 0;
            title = escapeHtml(uiT('app.adminIndexPhaseFts'));
            detail = phaseTotal > 0 ? `<span class="muted" style="margin-left:12px">${phaseDone} / ${phaseTotal}</span>` : '';
          } else if (phase === 'maintenance') {
            indeterminate = true;
            percent = 100;
            title = escapeHtml(uiT('app.adminIndexPhaseMaintenance'));
            detail = phaseLabel ? `<span class="muted" style="margin-left:12px">${escapeHtml(phaseLabel)}</span>` : '';
          } else {
            percent = status.totalArchives ? Math.min(100, Math.round((status.processedArchives / status.totalArchives) * 100)) : 0;
            detail = `<span class="muted" style="margin-left:12px">${escapeHtml(uiTp('app.adminIndexFilesLine', { processed: status.processedArchives || 0, total: status.totalArchives || 0, imported, unique }))}</span>`;
          }
          const showEta = !phase || phase === 'archives';
          const archiveLabel = formatIndexArchiveLine(status);
          const { elapsed, eta } = computeIndexTimeInfo(status.startedAt, status.processedArchives || 0, status.totalArchives || 0);
          const timeParts = [];
          if (elapsed) timeParts.push(uiTp('app.indexElapsed', { time: elapsed }));
          if (showEta && eta) timeParts.push(uiTp('app.indexEta', { time: eta }));
          showProgress(
            `${title} ${indeterminate ? '' : `<strong>${percent}%</strong>`}${detail}`,
            percent,
            archiveLabel,
            timeParts.join('  \u00b7  ')
          );
          if (progressBar) progressBar.classList.toggle('progress-indeterminate', indeterminate);
        } else {
          break;
        }
      } catch {
        consecutiveFails += 1;
        if (consecutiveFails >= MAX_CONSECUTIVE_POLL_FAILS) {
          stoppedWhileActiveUnknown = true;
          break;
        }
      }
    }

    try {
      const finalRes = await fetch('/api/index-status', { credentials: 'same-origin' });
      const finalStatus = finalRes.ok ? await finalRes.json() : null;
      syncIndexControlButtons(finalStatus || { active: false, paused: false, pauseRequested: false });
      if (stoppedWhileActiveUnknown) {
        showProgress(`<span style="color:var(--danger)">${escapeHtml(uiT('app.adminIndexPollLost'))}</span>`, 100);
        if (progressBar) progressBar.style.background = 'var(--danger, #f43f5e)';
        showToast(uiT('app.adminIndexPollLost'), 'error');
      } else if (finalStatus?.error) {
        showProgress(`<span style="color:var(--danger)">${escapeHtml(uiT('app.errorPrefix'))} ${escapeHtml(finalStatus.error)}</span>`, 100);
        if (progressBar) progressBar.style.background = 'var(--danger, #f43f5e)';
      } else {
        const startAttr = progressTime?.dataset?.indexStarted || '';
        const { elapsed: totalElapsed } = computeIndexTimeInfo(startAttr || finalStatus?.startedAt, 1, 1);
        const doneTime = totalElapsed ? uiTp('app.indexElapsedDone', { time: totalElapsed }) : '';
        showProgress(escapeHtml(uiT('app.adminIndexingComplete')), 100, '', doneTime);
      }
    } catch {
      if (stoppedWhileActiveUnknown) {
        showProgress(`<span style="color:var(--danger)">${escapeHtml(uiT('app.adminIndexPollLost'))}</span>`, 100);
        if (progressBar) progressBar.style.background = 'var(--danger, #f43f5e)';
      } else {
        showProgress(escapeHtml(uiT('app.adminIndexingComplete')), 100);
      }
    }
    await refreshSourcesTable();
    setButtonsDisabled(false);
    polling = false;
    if (progressBar) progressBar.style.background = '';
    setTimeout(hideProgress, 4000);
  }

  for (const btn of buttons) {
    btn.addEventListener('click', async () => {
      const sourceId = btn.dataset.sourceId;
      const mode = btn.dataset.mode || 'incremental';
      if (mode === 'full' && !(await confirmAction(uiT('app.confirmSourceFullReindex'), { danger: true }))) return;

      btn.disabled = true;
      try {
        const res = await fetch(`/admin/sources/${sourceId}/reindex`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ mode })
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (!data.ok) {
          showToast(data.error || uiT('app.adminIndexStartError'), 'error');
          btn.disabled = false;
          return;
        }
        showProgress(escapeHtml(uiT('app.adminIndexLaunching')), 0);
        pollProgress();
      } catch (err) {
        showToast(uiT('app.errorPrefix') + ' ' + err.message, 'error');
        btn.disabled = false;
      }
    });
  }

  // If page loads while indexing is active, start polling immediately
  fetch('/api/index-status', { credentials: 'same-origin' })
    .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then((status) => {
      syncIndexControlButtons(status);
      if (status.active) { showProgress(escapeHtml(uiT('app.adminIndexingEllipsis')), 0); pollProgress(); }
    })
    .catch(() => {});
}

function attachSourceDelete() {
  const buttons = document.querySelectorAll('[data-delete-source]');

  const stageLabels = {
    prepare: uiT('app.adminDeleteStagePrepare') || 'Подготовка…',
    cleanup: uiT('app.adminDeleteStageCleanup') || 'Очистка связей…',
    books: uiT('app.adminDeleteStageBooks') || 'Удаление книг…',
    catalogs: uiT('app.adminDeleteStageCatalogs') || 'Очистка каталогов…',
    fts: uiT('app.adminDeleteStageFts') || 'Перестроение поиска…',
    vacuum: uiT('app.adminDeleteStageVacuum') || 'Сжатие базы…',
    done: uiT('app.adminDeleteStageDone') || 'Готово'
  };

  // Reuse the same progress banner as indexing
  const banner = document.getElementById('sources-index-progress');
  const bannerText = document.getElementById('sources-progress-text');
  const bannerArchive = document.getElementById('sources-progress-archive');
  const bannerBar = document.getElementById('sources-progress-bar');
  const bannerTime = document.getElementById('sources-progress-time');

  function showDeleteProgress(label, percent, detail) {
    if (banner) {
      banner.style.display = '';
      // Hide indexing-specific buttons during deletion
      for (const b of banner.querySelectorAll('[data-operation-action]')) b.style.display = 'none';
    }
    if (bannerText) bannerText.innerHTML = label;
    if (bannerBar) {
      bannerBar.style.width = Math.min(100, Math.max(0, percent)) + '%';
      bannerBar.style.background = 'var(--accent)';
    }
    if (bannerArchive) bannerArchive.textContent = detail || '';
    if (bannerTime) bannerTime.textContent = '';
  }

  function hideDeleteProgress() {
    if (banner) {
      setTimeout(() => { banner.style.display = 'none'; }, 3000);
      // Restore indexing-specific buttons
      for (const b of banner.querySelectorAll('[data-operation-action]')) b.style.display = '';
    }
  }

  /** Poll deletion progress and update banner until done. */
  async function pollDeleteProgress() {
    for (;;) {
      await new Promise(r => setTimeout(r, 500));
      try {
        const r = await fetch('/api/admin/sources/delete-progress', { credentials: 'same-origin' });
        const p = await r.json();
        const stage = stageLabels[p.stage] || p.stage;
        let percent = 0;
        let detail = '';
        if (p.stage === 'fts' && p.ftsTotal > 0) {
          percent = Math.round(p.ftsDone / p.ftsTotal * 100);
          detail = `${stage} ${p.ftsDone.toLocaleString()} / ${p.ftsTotal.toLocaleString()}`;
        } else if (p.stage === 'books' && p.total > 0) {
          percent = Math.round(p.deleted / p.total * 100);
          detail = `${stage} ${p.deleted.toLocaleString()} / ${p.total.toLocaleString()}`;
        } else {
          detail = stage;
        }
        const label = `${escapeHtml(uiT('app.adminDeletingSource') || 'Удаление источника')} <strong>${percent}%</strong>`;
        showDeleteProgress(label, percent, detail);
        if (!p.running) break;
      } catch { break; }
    }
    showDeleteProgress(
      escapeHtml(uiT('app.adminSourceDeleted') || 'Источник удалён'), 100, ''
    );
    showToast(uiT('app.adminSourceDeleted') || 'Источник удалён', 'success');
    hideDeleteProgress();
    window.location.reload();
  }

  // On page load: check if a deletion is already running and resume progress display.
  if (banner) {
    fetch('/api/admin/sources/delete-progress', { credentials: 'same-origin' })
      .then(r => r.json())
      .then(p => {
        if (p.running) {
          // Disable all delete buttons while deletion is in progress
          for (const b of buttons) {
            b.disabled = true;
            b.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.running') || 'Выполняется…');
          }
          showDeleteProgress(escapeHtml(uiT('app.adminDeletingSource') || 'Удаление источника') + ' <strong>…</strong>', 0, p.sourceName || '');
          pollDeleteProgress();
        }
      })
      .catch(() => {});
  }

  if (!buttons.length) return;

  for (const btn of buttons) {
    btn.addEventListener('click', async () => {
      const sourceId = btn.dataset.deleteSource;
      const sourceName = btn.dataset.sourceName || '';
      const confirmMsg = uiTp('app.adminDeleteSourceConfirm', { name: sourceName });
      if (!(await confirmAction(confirmMsg, { danger: true }))) return;

      btn.disabled = true;
      btn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.running') || 'Выполняется…');
      showDeleteProgress(escapeHtml(stageLabels.prepare), 0, sourceName);

      try {
        const csrf = getCsrfTokenFromPage();
        const headers = { 'Content-Type': 'application/json' };
        if (csrf) headers['X-CSRF-Token'] = csrf;
        const resp = await fetch(`/api/admin/sources/${sourceId}/delete`, {
          method: 'POST', credentials: 'same-origin', headers
        });
        const data = await resp.json().catch(() => ({}));
        if (!data.ok) {
          showToast(data.error || 'Error', 'error');
          window.location.reload();
          return;
        }

        await pollDeleteProgress();
      } catch (err) {
        showToast(err.message || 'Error', 'error');
        window.location.reload();
      }
    });
  }
}
function attachAddSourceForm() {
  const form = document.getElementById('add-source-form');
  if (!form) return;

  const nameInput = form.querySelector('#source-name');
  const pathInput = form.querySelector('#source-path');
  const typeSelect = form.querySelector('#source-type');
  const fastScanInput = form.querySelector('#source-fast-scan');
  const folderSeriesInput = form.querySelector('#source-folder-series');
  const submitBtn = form.querySelector('#add-source-btn');
  const calibreOptions = form.querySelector('#source-calibre-options');
  const calibreTagsInput = form.querySelector('#source-calibre-tags');
  const calibreDetected = form.querySelector('#source-calibre-detected');

  async function addSource(name, type, sourcePath, fastScan = false) {
    const body = { name, type, path: sourcePath, fast_scan: fastScan ? 1 : 0 };
    if (type === 'calibre' && calibreTagsInput) body.calibre_tags = calibreTagsInput.value;
    if (type === 'folder' && folderSeriesInput?.checked) body.folder_series = 1;
    const res = await fetch('/admin/sources/add', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  /* Calibre-библиотека (metadata.db в папке): показываем режим тегов ещё до «Добавить». */
  function showCalibreOptions(probe) {
    const isCalibre = Boolean(probe?.ok && probe.exists && probe.isCalibre);
    if (calibreOptions) calibreOptions.hidden = !isCalibre;
    // Быстрое сканирование — только для обычных папок: Calibre и так не распаковывает книги.
    const fastScanGroup = fastScanInput?.closest('.admin-field-group');
    if (fastScanGroup) fastScanGroup.hidden = isCalibre;
    const folderSeriesGroup = folderSeriesInput?.closest('.admin-field-group');
    if (folderSeriesGroup) folderSeriesGroup.hidden = isCalibre;
    if (calibreDetected) {
      calibreDetected.textContent = isCalibre && probe.calibreBooks != null
        ? uiTp('app.adminCalibreDetected', { count: probe.calibreBooks })
        : '';
    }
  }

  pathInput?.addEventListener('change', async () => {
    const sourcePath = pathInput.value.trim();
    if (!sourcePath || sourcePath.toLowerCase().endsWith('.inpx')) {
      showCalibreOptions(null);
      return;
    }
    try {
      const probe = await fetch('/api/sources/probe', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ path: sourcePath })
      }).then((r) => (r.ok ? r.json() : null));
      if (pathInput.value.trim() === sourcePath) showCalibreOptions(probe);
    } catch {
      showCalibreOptions(null);
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = nameInput.value.trim();
    const sourcePath = pathInput.value.trim();
    if (!name || !sourcePath) return;

    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.adminProbeRunning'));

    try {
      const chosenType = typeSelect?.value || 'auto';
      if (form.closest('[data-setup]') && (chosenType !== 'auto' || /\.inpx$/i.test(sourcePath))) {
        const probe = await fetch('/api/sources/probe', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: sourcePath })
        }).then(r => r.json());
        const valid = chosenType === 'folder' ? !probe.isFile
          : chosenType === 'calibre' ? probe.isCalibre
            : chosenType === 'metabib' ? probe.isMetabib : probe.isInpx;
        if (!probe.exists || !valid) {
          showToast(probe.error || uiT('app.adminPathMissing'), 'error');
          return;
        }
      }
      if (chosenType === 'metabib') {
        const probe = await fetch('/api/sources/probe', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ path: sourcePath })
        }).then((r) => {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        });
        if (!probe.ok || !probe.exists) {
          showToast(probe.error || uiT('app.adminPathMissing'), 'error');
          return;
        }
        const result = await addSource(name, 'metabib', sourcePath);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
        return;
      }
      if (chosenType !== 'auto') {
        const result = await addSource(name, chosenType, sourcePath, fastScanInput ? fastScanInput.checked : false);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
        return;
      }
      if (sourcePath.toLowerCase().endsWith('.inpx')) {
        const result = await addSource(name, 'inpx', sourcePath);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
        return;
      }

      const probe = await fetch('/api/sources/probe', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ path: sourcePath })
      }).then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      });

      if (!probe.ok || !probe.exists) {
        showToast(probe.error || uiT('app.adminPathMissing'), 'error');
        return;
      }

      if (probe.isFile && probe.isInpx) {
        const result = await addSource(name, 'inpx', sourcePath);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
        return;
      }

      if (probe.isMetabib) {
        const result = await addSource(name, 'metabib', sourcePath);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
        return;
      }

      if (probe.isCalibre) {
        const result = await addSource(name, 'calibre', sourcePath);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
        return;
      }

      if (probe.inpxFiles && probe.inpxFiles.length > 0) {
        showInpxChoiceModal(name, sourcePath, probe.inpxFiles);
        return;
      }

      const result = await addSource(name, 'folder', sourcePath, fastScanInput ? fastScanInput.checked : false);
      if (result.ok) { window.location.reload(); return; }
      showToast(result.error || uiT('app.adminAddFail'), 'error');
    } catch (err) {
      showToast(uiT('app.errorPrefix') + ' ' + err.message, 'error');
    } finally {
      submitBtn.disabled = false;
      submitBtn.innerHTML = escapeHtml(uiT('app.adminAddBtn'));
    }
  });

  function showInpxChoiceModal(name, folderPath, inpxFiles) {
    const inpxList = inpxFiles.length > 1
      ? `<select id="inpx-file-choice" style="width:100%;margin:0 0 16px;padding:8px 10px;border-radius:6px;border:1px solid var(--border);background:var(--bg-input);color:inherit" aria-label="${escapeHtml(uiT('app.adminInpxSelectFile'))}">
          ${inpxFiles.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`).join('')}
        </select>`
      : `<ul style="margin:0 0 16px;padding-left:20px">${inpxFiles.map((f) => `<li style="margin:4px 0"><code style="font-size:.9em">${escapeHtml(f.split(/[/\\]/).pop())}</code></li>`).join('')}</ul>`;

    const html = `
      <button class="modal-close" aria-label="${escapeHtml(uiT('reader.close'))}">&times;</button>
      <div style="padding:4px 0">
        <h3 style="margin:0 0 12px">${escapeHtml(uiT('app.adminInpxFoundTitle'))}</h3>
        <p style="margin:0 0 8px;color:var(--text-secondary)">
          ${escapeHtml(uiT('app.adminInpxFoundIntro'))}
        </p>
        ${inpxList}
        <p style="margin:0 0 16px;color:var(--text-secondary);font-size:.95em">
          ${escapeHtml(uiT('app.adminInpxChooseMethod'))}
        </p>
        <div style="display:flex;flex-direction:column;gap:12px">
          <button type="button" data-choice="inpx" style="text-align:left;padding:12px 16px">
            <strong>${escapeHtml(uiT('app.adminInpxChoiceInpxTitle'))}</strong>
            <div class="muted" style="font-size:.85em;margin-top:4px">
              ${escapeHtml(uiT('app.adminInpxChoiceInpxText'))}
            </div>
          </button>
          <button type="button" data-choice="folder" style="text-align:left;padding:12px 16px">
            <strong>${escapeHtml(uiT('app.adminInpxChoiceFolderTitle'))}</strong>
            <div class="muted" style="font-size:.85em;margin-top:4px">
              ${escapeHtml(uiT('app.adminInpxChoiceFolderText'))}
            </div>
          </button>
        </div>
      </div>
    `;

    const modal = openModal(html);
    const panel = modal.overlay.querySelector('.modal-panel');

    panel.querySelector('[data-choice="inpx"]').addEventListener('click', async () => {
      const chosenInpx = panel.querySelector('#inpx-file-choice')?.value || inpxFiles[0];
      modal.forceClose();
      submitBtn.disabled = true;
      submitBtn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.adminAddingSource'));
      try {
        const result = await addSource(name, 'inpx', chosenInpx);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
      } catch (err) { showToast(uiT('app.errorPrefix') + ' ' + err.message, 'error'); }
      finally { submitBtn.disabled = false; submitBtn.innerHTML = escapeHtml(uiT('app.adminAddBtn')); }
    });

    panel.querySelector('[data-choice="folder"]').addEventListener('click', async () => {
      const fastScan = fastScanInput ? fastScanInput.checked : false;
      if (!fastScan && !(await confirmAction(uiT('app.adminFolderConfirmSlow'), { danger: true }))) return;
      modal.forceClose();
      submitBtn.disabled = true;
      submitBtn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.adminAddingSource'));
      try {
        const result = await addSource(name, 'folder', folderPath, fastScan);
        if (result.ok) { window.location.reload(); return; }
        showToast(result.error || uiT('app.adminAddFail'), 'error');
      } catch (err) { showToast(uiT('app.errorPrefix') + ' ' + err.message, 'error'); }
      finally { submitBtn.disabled = false; submitBtn.innerHTML = escapeHtml(uiT('app.adminAddBtn')); }
    });
  }
}

attachBfCacheFacetReload();
silenceSkippedViewTransitions();
attachScrollToTop();
attachSidebarToggle();
/**
 * `[data-sortable]` lists (Profile → «Главная страница», /shelves): drag a row by its
 * `[data-sort-handle]` (mouse, touch, pen) or move it with ↑↓ on the focused handle. The dragged
 * row follows the pointer, the others slide aside (FLIP on `offsetTop`, which ignores running
 * transforms) and the row settles into its slot on drop; `prefers-reduced-motion` turns the
 * motion off. On drop the new order (`data-sort-key` of the rows) goes to `data-sort-url` as
 * `order=a,b,c`; ▲▼ buttons stay for pages without JS and are hidden by `.is-sortable`.
 */
function initSortableLists() {
  const SLIDE_MS = 180;
  const reduceMotion = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

  document.querySelectorAll('[data-sortable]').forEach((list) => {
    const url = list.getAttribute('data-sort-url');
    if (!url) return;
    list.classList.add('is-sortable');
    const rows = () => [...list.children].filter((el) => el.hasAttribute('data-sort-key'));
    const keys = () => rows().map((el) => el.getAttribute('data-sort-key')).join(',');
    const save = () => {
      list.classList.add('is-saving');
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ order: keys() }),
      })
        .then((res) => { if (!res.ok) throw new Error(String(res.status)); })
        .catch(() => window.location.reload())
        .finally(() => list.classList.remove('is-saving'));
    };

    /** Runs `mutate` (a DOM move) and slides the other rows from their old to their new place. */
    const slideAround = (mutate, skip = null) => {
      const moving = rows().filter((el) => el !== skip);
      const before = new Map(moving.map((el) => [el, el.offsetTop]));
      mutate();
      if (reduceMotion()) return;
      for (const el of moving) {
        const dy = before.get(el) - el.offsetTop;
        if (!dy) continue;
        el.style.transition = 'none';
        el.style.transform = `translateY(${dy}px)`;
        // Force the start position before the transition back to 0.
        void el.offsetHeight;
        el.style.transition = `transform ${SLIDE_MS}ms ease`;
        el.style.transform = '';
      }
    };

    list.addEventListener('pointerdown', (e) => {
      const handle = e.target.closest('[data-sort-handle]');
      const row = handle?.closest('[data-sort-key]');
      if (!row || row.parentElement !== list || e.button > 0) return;
      e.preventDefault();
      const before = keys();
      const pointerId = e.pointerId;
      const startY = e.clientY;
      const startTop = row.offsetTop;
      const startScroll = window.scrollY;
      let lastY = e.clientY;
      let scrollTimer = 0;
      row.classList.add('is-dragging');
      row.style.transition = 'none';

      // The row stays under the pointer wherever the DOM put it.
      const follow = () => {
        const dy = lastY - startY + (window.scrollY - startScroll) - (row.offsetTop - startTop);
        row.style.transform = reduceMotion() ? '' : `translateY(${dy}px)`;
      };
      const reorder = () => {
        const y = lastY - list.getBoundingClientRect().top;
        const others = rows().filter((el) => el !== row);
        const next = others.find((el) => y < el.offsetTop + el.offsetHeight / 2);
        if (next) {
          if (row.nextElementSibling !== next) slideAround(() => list.insertBefore(row, next), row);
        } else if (list.lastElementChild !== row) {
          slideAround(() => list.appendChild(row), row);
        }
        follow();
      };
      // Near the top / bottom edge of the window the page scrolls on its own.
      const autoScroll = () => {
        const edge = 48;
        const step = lastY < edge ? -12 : lastY > window.innerHeight - edge ? 12 : 0;
        if (step) {
          window.scrollBy(0, step);
          reorder();
        }
        scrollTimer = step ? window.setTimeout(autoScroll, 16) : 0;
      };
      // Listen on the document: moving the row in the DOM drops any pointer capture on the handle.
      const onMove = (ev) => {
        if (ev.pointerId !== pointerId) return;
        ev.preventDefault();
        lastY = ev.clientY;
        reorder();
        if (!scrollTimer) autoScroll();
      };
      const onEnd = (ev) => {
        if (ev.pointerId !== pointerId) return;
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onEnd);
        document.removeEventListener('pointercancel', onEnd);
        window.clearTimeout(scrollTimer);
        scrollTimer = 0;
        const done = () => {
          row.classList.remove('is-dragging');
          row.style.transition = '';
          row.style.transform = '';
        };
        if (reduceMotion() || !row.style.transform) {
          done();
        } else {
          // Settle into the slot, then drop the lifted look.
          row.style.transition = `transform ${SLIDE_MS}ms ease`;
          row.style.transform = '';
          window.setTimeout(done, SLIDE_MS);
        }
        if (keys() !== before) save();
      };
      document.addEventListener('pointermove', onMove, { passive: false });
      document.addEventListener('pointerup', onEnd);
      document.addEventListener('pointercancel', onEnd);
    });

    list.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      const handle = e.target.closest('[data-sort-handle]');
      const row = handle?.closest('[data-sort-key]');
      if (!row || row.parentElement !== list) return;
      e.preventDefault();
      const sibling = e.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling;
      if (!sibling?.hasAttribute('data-sort-key')) return;
      slideAround(() => {
        if (e.key === 'ArrowUp') list.insertBefore(row, sibling);
        else list.insertBefore(sibling, row);
      });
      handle.focus();
      save();
    });
  });
}

function syncThemeColor() {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  const styles = getComputedStyle(document.documentElement);
  const background = styles.getPropertyValue('--bg-side').trim() || styles.getPropertyValue('--bg').trim();
  if (/^#[0-9a-f]{3,6}$/i.test(background)) meta.setAttribute('content', background);
}

function initThemeColor() {
  syncThemeColor();
  new MutationObserver(syncThemeColor).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

initThemeColor();
initAppDownloadUi();
initAppPairingUi();
initSortableLists();
attachTopbarSearchToggle();
attachGooeySearch();
attachAdminTabs();
attachAdminFilters();
initAdminHelp();
attachTopbarAutoHide();
attachThemeToggle();
attachCatalogFilters();
attachDownloadMenus();
attachCoverErrorFallback(document);
setTimeout(() => upgradeBookCoverQuality(document), 250);
loadCardDetails();
loadBookPageReview();
initBookFantlab();
loadBookPagePublishInfo();
attachBookmarkActions();
attachWantActions();
attachSeriesWantActions();
applyReadProgressMarks();
attachHideReadToggle();
attachMyRating();
attachReadingImport();
attachHotkeys();
attachReadBookActions();

/* Кнопка «Отмена» в редакторе метаданных книги: откатывает поля формы
   к исходным значениям (form.reset()) и закрывает <details>. */
document.querySelectorAll('[data-book-edit-cancel]').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    const form = btn.closest('form');
    if (form && typeof form.reset === 'function') form.reset();
    const details = btn.closest('details');
    if (details) details.open = false;
  });
});
attachCoverLongPress();
attachSeriesLongPress();
attachMarkSeriesReadActions();
attachFavoriteActions();
attachNotRecommendAuthorActions();
localizeAdminTimes();
attachOperationActions();
attachSidecarDiagnostics();
attachCatalogNavLoading();
attachSmartSearch();
attachBookIllustrationLightbox();
loadHomeRecommendationsProgressively();
loadHomeContinueProgressively();
syncSidebarBrandToHeader();
mountManuscriptWash();
initHomeWelcomeReveal();
initHomeQuoteRotation();
attachPointerSpotlight();
attachLoadMore();
attachBatchDownloadSelection();
attachConfirmedFormSubmits();
attachConfirmedButtonSubmits();
attachFormSubmitSpinners();
attachShelfActions();
attachAddToShelfButtons();
attachSendToEreader();
attachSendToTelegram();
attachSendBatchToEreader();
attachSendBatchToTelegram();
attachUpdateUpload();
attachUsersImport();
attachAdminCollapsePersistence();
/**
 * Appearance editor: the sticky save states whether there is anything to save and stays disabled
 * while the form matches its baseline (the generic `data-track-dirty` tracker flips `is-dirty`).
 */
function attachAppearanceSaveState() {
  const form = document.getElementById('ui-main-form');
  const label = document.querySelector('[data-ui-save-label]');
  const button = document.querySelector('[data-ui-save-button]');
  if (!form || !label) return;
  const apply = () => {
    const dirty = form.classList.contains('is-dirty');
    label.textContent = dirty ? (label.dataset.dirty || '') : (label.dataset.clean || '');
    if (button) button.disabled = !dirty;
  };
  new MutationObserver(apply).observe(form, { attributes: true, attributeFilter: ['class'] });
  apply();
}

/** A page rendered after a failed submit focuses the invalid input and opens its collapsed section. */
function focusFirstInvalidField() {
  const field = document.querySelector('[aria-invalid="true"]');
  if (!field) return;
  const tabPanel = field.closest('[data-admin-tab-panel]');
  if (tabPanel && tabPanel.hidden) {
    const group = tabPanel.getAttribute('data-admin-tab-group');
    const panelId = tabPanel.getAttribute('data-admin-tab-panel');
    const tabBtn = document.querySelector(`[data-admin-tabs="${CSS.escape(group || '')}"] [data-admin-tab="${CSS.escape(panelId || '')}"]`);
    if (tabBtn) tabBtn.click();
  }
  const details = field.closest('details');
  if (details) details.open = true;
  if (field.closest('.admin-split-main')) {
    const pane = field.closest('[data-admin-users-pane]');
    if (pane) pane.classList.add('is-user-selected');
  }
  field.focus({ preventScroll: true });
  field.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

/** Mobile user switcher & progressive instant filter on Admin -> Users. */
function attachAdminUsersMobileNav() {
  document.querySelectorAll('[data-admin-user-jump]').forEach((select) => {
    select.addEventListener('change', () => {
      if (select.value) window.location.href = select.value;
    });
  });

  const pane = document.querySelector('[data-admin-users-pane][data-server-filtered="0"]');
  if (!pane) return;
  const items = [...pane.querySelectorAll('.admin-user-list-item[data-user-filter-text]')];
  if (!items.length) return;
  const searchInput = pane.querySelector('.admin-users-toolbar input[name="q"]');
  const roleSelect = pane.querySelector('.admin-users-toolbar select[name="role"]');
  const statusSelect = pane.querySelector('.admin-users-toolbar select[name="status"]');
  const emptyEl = pane.querySelector('[data-admin-user-list-empty]');
  if (!searchInput && !roleSelect && !statusSelect) return;

  if (roleSelect) roleSelect.removeAttribute('data-auto-submit');
  if (statusSelect) statusSelect.removeAttribute('data-auto-submit');

  const applyFilter = () => {
    const q = (searchInput?.value || '').trim().toLowerCase();
    const role = (roleSelect?.value || '').trim();
    const status = (statusSelect?.value || '').trim();
    let visible = 0;
    for (const item of items) {
      const text = item.getAttribute('data-user-filter-text') || '';
      const itemRole = item.getAttribute('data-user-role') || '';
      const itemStatus = item.getAttribute('data-user-status') || '';
      const match = (!q || text.includes(q))
        && (!role || itemRole === role)
        && (!status || itemStatus === status);
      item.hidden = !match;
      if (match) visible += 1;
    }
    if (emptyEl) emptyEl.hidden = visible > 0;
  };

  if (searchInput) searchInput.addEventListener('input', applyFilter);
  if (roleSelect) roleSelect.addEventListener('change', applyFilter);
  if (statusSelect) statusSelect.addEventListener('change', applyFilter);
}

attachUiAppearanceUpload();
attachAppearanceSaveState();
focusFirstInvalidField();
attachProfileRemoveActions();
attachReadingRemoveActions();
attachNotesPage();
attachAccountNavSelect();
attachAdminRecaptchaDisclosure();
attachAdminUsersMobileNav();
attachRegistrationInviteForm();
attachCopyButtons();
if (document.querySelector('[data-index-status]')) pollIndexStatus();
if (document.querySelector('[data-admin-index-controls]')) pollAdminIndexControls();
if (document.querySelector('[data-operations-dashboard]')) pollOperationsDashboard();
if (document.querySelector('[data-admin-events-page]')) pollAdminEventsPage();
attachSourcesReindex();
attachSourceDelete();
attachAddSourceForm();
attachSourceEdit();

const dirtyBaselineUpdaters = new Map();
const dirtyBaselinePatchers = new Map();

const UI_APPEARANCE_FIELD_GROUPS = {
  sliders: [
    'bgBlur', 'bgOverlay', 'surfaceOpacity', 'surfaceBlur', 'bgSize', 'bgPosition',
    'overlayColorDark', 'overlayColorLight', 'overlayColorAutoDark', 'overlayColorAutoLight',
  ],
  colors: [
    'dynamicThemeFromBg',
    'glassColorDark', 'glassColorLight',
    'glassTextDark', 'glassTextLight', 'glassTextAutoDark', 'glassTextAutoLight',
    'glassMutedDark', 'glassMutedLight', 'glassMutedAutoDark', 'glassMutedAutoLight',
    'glassLinkDark', 'glassLinkLight', 'glassLinkAutoDark', 'glassLinkAutoLight',
    'accentDark', 'accentLight', 'accentAutoDark', 'accentAutoLight',
  ],
  shape: ['radiusPreset', 'radiusScale', 'shadowPreset'],
  typography: ['fontSize', 'fontFamily', 'density', 'headingScale'],
  cover: ['coverTitleFont', 'coverTitleColor', 'coverTitleSize', 'coverTitleX', 'coverTitleY', 'coverTitleShadow'],
  manuscript: ['manuscriptFont', 'manuscriptInk', 'manuscriptSize', 'manuscriptText'],
};

function patchDirtyFormBaseline(formId, sectionOrFields) {
  const fields = Array.isArray(sectionOrFields)
    ? sectionOrFields
    : UI_APPEARANCE_FIELD_GROUPS[sectionOrFields] || [];
  dirtyBaselinePatchers.get(formId)?.(fields);
}

function syncDirtyFormBaseline(formId = 'ui-main-form') {
  dirtyBaselineUpdaters.get(formId)?.();
}

attachDirtyFormTracking();
attachAdminUserFormAutofillGuard();

// --- Dirty form tracking ---
function attachDirtyFormTracking() {
  document.querySelectorAll('form[data-track-dirty]').forEach(form => {
    const getState = () => {
      const fd = new FormData(form);
      const state = {};
      for (const [k, v] of fd.entries()) state[k] = v;
      form.querySelectorAll('input[type="checkbox"]').forEach(cb => {
        if (!cb.checked) state[cb.name] = 'off';
      });
      if (form.id) {
        document.querySelectorAll(`[form="${CSS.escape(form.id)}"][type="checkbox"]`).forEach((cb) => {
          if (!cb.checked && cb.name) state[cb.name] = 'off';
        });
      }
      return JSON.stringify(state);
    };
    let baseline = getState();
    const check = () => {
      const dirty = getState() !== baseline;
      form.classList.toggle('is-dirty', dirty);
    };
    const syncBaseline = () => {
      baseline = getState();
      check();
    };
    const patchBaseline = (fields) => {
      const current = JSON.parse(getState());
      const base = JSON.parse(baseline);
      for (const key of fields) {
        if (key in current) base[key] = current[key];
        else delete base[key];
      }
      baseline = JSON.stringify(base);
      check();
    };
    if (form.id) {
      dirtyBaselineUpdaters.set(form.id, syncBaseline);
      dirtyBaselinePatchers.set(form.id, patchBaseline);
    }
    const bindDirtyEvents = (el) => {
      el.addEventListener('input', check);
      el.addEventListener('change', check);
    };
    bindDirtyEvents(form);
    if (form.id) {
      document.querySelectorAll(`[form="${CSS.escape(form.id)}"]`).forEach(bindDirtyEvents);
    }
    /* При сабмите снимаем «грязный» флаг: иначе beforeunload, который стреляет
       перед уходом на POST/redirect, увидит .is-dirty и покажет «Покинуть страницу?».
       Если сабмит провалится — сервер отдаст redirect с flash, страница перерендерится,
       initial пересчитается заново. */
    form.addEventListener('submit', () => {
      form.classList.remove('is-dirty');
    });
  });
  document.querySelectorAll('form[data-clears-dirty]').forEach((form) => {
    const targetId = form.getAttribute('data-clears-dirty');
    if (!targetId) return;
    const clearDirty = () => document.getElementById(targetId)?.classList.remove('is-dirty');
    form.addEventListener('submit', clearDirty);
    if (form.id) {
      document.querySelectorAll(`button[type="submit"][form="${CSS.escape(form.id)}"], input[type="submit"][form="${CSS.escape(form.id)}"]`).forEach((btn) => {
        btn.addEventListener('click', clearDirty, { capture: true });
      });
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (document.querySelector('form.is-dirty')) {
      e.preventDefault();
    }
  });
}

function attachAdminUserFormAutofillGuard() {
  document.querySelectorAll('.user-admin-form').forEach((form) => {
    const details = form.closest('details');
    const hydrateScopedFields = () => {
      form.querySelectorAll('[data-admin-fields-ready]').forEach((input) => {
        input.value = '1';
      });
      form.querySelectorAll('[data-initial-telegram-id]').forEach((input) => {
        if (input.dataset.hydrated === '1') return;
        input.value = input.getAttribute('data-initial-telegram-id') || '';
        input.dataset.hydrated = '1';
      });
      form.querySelectorAll('[data-initial-account-email]').forEach((input) => {
        if (input.dataset.hydrated === '1') return;
        input.value = input.getAttribute('data-initial-account-email') || '';
        input.dataset.hydrated = '1';
      });
      form.querySelectorAll('[data-initial-ereader-email]').forEach((input) => {
        if (input.dataset.hydrated === '1') return;
        input.value = input.getAttribute('data-initial-ereader-email') || '';
        input.dataset.hydrated = '1';
      });
    };
    if (details) {
      details.addEventListener('toggle', () => {
        if (details.open) hydrateScopedFields();
      });
      if (details.open) hydrateScopedFields();
    } else {
      hydrateScopedFields();
    }

    form.querySelectorAll('[data-admin-no-autofill]').forEach((input) => {
      input.setAttribute('readonly', 'readonly');
      const unlock = () => {
        input.removeAttribute('readonly');
      };
      input.addEventListener('focus', unlock, { once: true });
      input.addEventListener('mousedown', unlock, { once: true });
    });
  });
}

/* ── Форма расписания сканирования: переключение видимости полей по выбранному режиму
   и периодический поллинг /api/admin/scan-schedule, чтобы чип «Следующий запуск»
   и история запусков были живыми без перезагрузки страницы. ── */
(function initScanScheduleForm() {
  const form = document.querySelector('[data-scan-schedule-form]');
  if (!form) return;

  const modeSelect = form.querySelector('[data-scan-schedule-mode]');
  const sections = form.querySelectorAll('[data-scan-schedule-when]');
  function applyMode() {
    const mode = modeSelect ? modeSelect.value : 'off';
    sections.forEach(function(node) {
      const when = node.getAttribute('data-scan-schedule-when');
      if (when === mode) node.removeAttribute('hidden');
      else node.setAttribute('hidden', '');
    });
  }
  if (modeSelect) {
    modeSelect.addEventListener('change', applyMode);
    applyMode();
  }

  const nextRunEl = form.querySelector('[data-scan-schedule-next]');
  const logBody = form.querySelector('[data-scan-schedule-log]');
  /* fmtDateTime: используем браузерный toLocaleString — серверный formatLocaleDateTimeShort
     недоступен в клиенте, но локаль уже корректно определяется через getUiLocale(). */
  function fmtDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    const loc = getUiLocale() === 'en' ? 'en-US' : 'ru-RU';
    try {
      return d.toLocaleString(loc, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return d.toLocaleString();
    }
  }

  async function refresh() {
    try {
      const res = await fetch('/api/admin/scan-schedule', { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.ok) return;

      const mode = data.schedule && data.schedule.mode;
      if (nextRunEl) {
        let line;
        if (!mode || mode === 'off' || !data.nextRunAt) {
          line = uiT('admin.schedule.nextRunNone');
        } else {
          line = uiTp('admin.schedule.nextRun', { when: fmtDateTime(data.nextRunAt) });
        }
        nextRunEl.textContent = line;
        nextRunEl.setAttribute('data-next-run-at', data.nextRunAt || '');
      }

      if (logBody && Array.isArray(data.log)) {
        if (!data.log.length) {
          logBody.innerHTML = '<tr><td colspan="3" class="muted" style="text-align:center;padding:8px">'
            + escapeHtml(uiT('admin.schedule.logEmpty')) + '</td></tr>';
        } else {
          logBody.innerHTML = data.log.map(function(row) {
            const kind = row.full ? uiT('admin.schedule.kindFull') : uiT('admin.schedule.kindIncremental');
            let status;
            if (row.status === 'error') {
              status = escapeHtml(uiT('admin.schedule.statusError')) + ': ' + escapeHtml(row.message || '');
            } else if (row.status === 'ok') {
              status = escapeHtml(uiT('admin.schedule.statusOk'));
            } else {
              status = escapeHtml(uiT('admin.schedule.statusStarted'));
            }
            return '<tr>'
              + '<td>' + escapeHtml(fmtDateTime(row.ranAt)) + '</td>'
              + '<td><span class="admin-chip" style="font-size:.85em">' + escapeHtml(kind) + '</span></td>'
              + '<td>' + status + '</td>'
              + '</tr>';
          }).join('');
        }
      }
    } catch (e) {
      /* network hiccups — silent; следующая итерация попробует снова */
    }
  }

  /* Опрос каждые 30 секунд: «Следующий запуск» обычно меняется на минутах,
     чаще — лишний шум. */
  setInterval(refresh, 30_000);
  /* Первый отложенный refresh — чтобы подтянуть свежее значение nextRunAt
     после перезагрузки страницы (а вдруг таймер сработал между рендером и DOM). */
  setTimeout(refresh, 1500);
})();

/* ── Страница дубликатов в админке ──────────────────────────────────────────
   Точки монтирования задаёт renderAdminDuplicates (src/templates/admin.js):
     #dup-filter-wrap — поле поиска,
     #dup-results     — панель автоочистки + группы дубликатов + пагинация,
     #supp-wrap       — список подавленных книг.
   Данные тянутся из /api/admin/duplicates и /api/admin/suppressed. ── */
(function initDuplicatesPage() {
  const container = document.querySelector('[data-duplicates-page]');
  if (!container) return;
  const resultsWrap = container.querySelector('#dup-results');
  const suppWrap = container.querySelector('#supp-wrap');
  const filterWrap = container.querySelector('#dup-filter-wrap');
  if (!resultsWrap || !suppWrap || !filterWrap) return;
  const help = id => container.querySelector(`template[data-dup-help="${id}"]`)?.innerHTML || '';

  let currentPage = Math.max(1, parseInt(container.getAttribute('data-page'), 10) || 1);
  let currentFilter = '';
  let dupBusy = false;
  let suppPage = 1;
  let dupReqToken = 0;     // последовательность запросов дубликатов: игнорируем устаревшие ответы
  let suppReqToken = 0;    // то же для подавленных книг
  let filterTimer = 0;     // debounce живого поиска
  let firstLoadDup = true; // первая загрузка рисует крупный индикатор, далее — мягкий
  let firstLoadSupp = true;

  let cleanElapsedTimer = 0;
  let cleanClientStartedAt = 0;
  let cleanPolling = false;

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function fmtDupElapsed(ms) {
    const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m <= 0) return r + ' с';
    return m + ':' + String(r).padStart(2, '0');
  }

  function dupStageLabel(stage) {
    const key = {
      prepare: 'admin.duplicates.stagePrepare',
      rank: 'admin.duplicates.stageRank',
      hide: 'admin.duplicates.stageHide',
      suppress: 'admin.duplicates.stageSuppress',
      restore: 'admin.duplicates.stageRestore',
      clear: 'admin.duplicates.stageClear',
      catalog_authors: 'admin.duplicates.stageCatalogAuthors',
      catalog_series: 'admin.duplicates.stageCatalogSeries',
      catalog_genres: 'admin.duplicates.stageCatalogGenres',
      done: 'admin.duplicates.stageDone',
      error: 'admin.duplicates.stageError'
    }[stage];
    return key ? uiT(key) : String(stage || '');
  }

  function startCleanElapsedTicker(startedAt) {
    cleanClientStartedAt = Number(startedAt) || Date.now();
    if (cleanElapsedTimer) clearInterval(cleanElapsedTimer);
    cleanElapsedTimer = setInterval(function() {
      const text = uiTp('admin.duplicates.elapsed', { t: fmtDupElapsed(Date.now() - cleanClientStartedAt) });
      container.querySelectorAll('[data-dup-clean-elapsed]').forEach(function(el) {
        el.textContent = text;
      });
    }, 1000);
  }

  function stopCleanElapsedTicker() {
    if (cleanElapsedTimer) {
      clearInterval(cleanElapsedTimer);
      cleanElapsedTimer = 0;
    }
  }

  function renderCleanProgress(p) {
    const isRestore = p && p.mode === 'restore';
    const stage = (p && p.stage) || 'prepare';
    const percent = Math.max(0, Math.min(100, Number(p && p.percent) || 0));
    const pulse = stage === 'prepare' || stage === 'rank' || stage === 'hide'
      || stage === 'suppress' || stage === 'restore' || stage === 'clear'
      || String(stage).indexOf('catalog_') === 0;
    const started = Number((p && p.startedAt) || cleanClientStartedAt || 0);
    const elapsed = started ? Date.now() - started : Number(p && p.elapsedMs) || 0;
    let detail = dupStageLabel(stage);
    const count = isRestore ? Number(p && (p.restored || p.deleted) || 0) : Number(p && p.deleted || 0);
    const total = Number(p && p.total || 0);
    if (total > 0 && (stage === 'hide' || stage === 'suppress' || stage === 'restore' || stage === 'clear' || stage === 'done')) {
      detail += ' · ' + count.toLocaleString() + ' / ' + total.toLocaleString();
    }
    const title = uiT(isRestore ? 'admin.duplicates.restoreTitle' : 'admin.duplicates.autoCleanTitle');
    const hint = uiT(isRestore ? 'admin.duplicates.restoreProgressHint' : 'admin.duplicates.autoCleanProgressHint');
    const barClass = pulse ? 'progress-indeterminate' : '';
    const barWidth = pulse ? 100 : percent;
    return '<div class="admin-card admin-dup-auto-clean" data-dup-clean-progress style="margin-bottom:20px;box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--accent-color, var(--accent)) 35%, transparent)">'
      + '<div class="admin-card-title">' + escapeHtml(title) + '</div>'
      + '<p style="margin:8px 0">' + escapeHtml(detail)
      + (percent ? ' · <strong>' + percent + '%</strong>' : '') + '</p>'
      + '<p class="muted" data-dup-clean-elapsed style="font-size:.85em;margin:4px 0">'
      + escapeHtml(uiTp('admin.duplicates.elapsed', { t: fmtDupElapsed(elapsed) })) + '</p>'
      + '<p class="muted" style="font-size:.85em;margin:4px 0">' + escapeHtml(hint) + '</p>'
      + '<div style="margin-top:8px;height:4px;background:var(--border);border-radius:2px;overflow:hidden">'
      + '<div data-dup-clean-bar class="' + barClass + '" style="height:100%;width:' + barWidth + '%;background:var(--accent);transition:width .3s ease"></div>'
      + '</div></div>';
  }

  function paintCleanProgress(p) {
    const html = renderCleanProgress(p);
    resultsWrap.innerHTML = html;
    const splitPanels = resultsWrap.closest('[data-admin-tab-panel]') !== suppWrap.closest('[data-admin-tab-panel]');
    suppWrap.innerHTML = splitPanels ? html : '';
    startCleanElapsedTicker((p && p.startedAt) || cleanClientStartedAt);
  }

  async function pollAutoClean() {
    if (cleanPolling) return;
    cleanPolling = true;
    dupBusy = true;
    try {
      for (;;) {
        await new Promise(function(r) { setTimeout(r, 500); });
        try {
          const r = await fetch('/api/admin/duplicates/auto-clean/progress', { credentials: 'same-origin' });
          const p = await r.json();
          paintCleanProgress(p);
          if (!p.running) {
            stopCleanElapsedTicker();
            if (p.error) showToast(p.error, 'error');
            else if (p.mode === 'restore') {
              showToast(uiTp('admin.duplicates.flashUnsuppressedAll', {
                n: p.restored || p.deleted || 0
              }), 'success');
            } else if (p.stage === 'done' || Number(p.deleted) > 0) {
              showToast(uiTp('admin.duplicates.autoCleanDone', {
                groups: p.groups || 0,
                deleted: p.deleted || 0
              }), 'success');
            }
            break;
          }
        } catch {
          /* запрос мог зависнуть на занятом SQLite — таймер на клиенте продолжает тикать */
        }
      }
    } finally {
      cleanPolling = false;
      dupBusy = false;
    }
    firstLoadDup = true;
    loadDuplicates(currentPage);
    loadSuppressed(suppPage);
  }

  /* POST JSON на API, показываем спиннер на нажатой кнопке, перезагружаем данные при успехе. */
  async function dupAction(url, body, confirmMsg, danger, triggerBtn) {
    if (dupBusy) return;
    if (confirmMsg && !(await confirmAction(confirmMsg, { danger }))) return;
    dupBusy = true;
    let prevHtml = '';
    if (triggerBtn) {
      prevHtml = triggerBtn.innerHTML;
      triggerBtn.disabled = true;
      triggerBtn.innerHTML = '<span class="btn-spinner"></span>' + escapeHtml(uiT('app.running') || '…');
    }
    try {
      const csrf = getCsrfTokenFromPage();
      const headers = { 'Content-Type': 'application/json' };
      if (csrf) headers['X-CSRF-Token'] = csrf;
      const resp = await fetch(url, { method: 'POST', credentials: 'same-origin', headers, body: JSON.stringify(body || {}) });
      const data = await resp.json().catch(() => ({}));
      if (data.message) showToast(data.message, data.ok ? 'success' : 'error');
      else if (!data.ok) showToast(data.error || 'Error', 'error');
    } catch (err) {
      showToast(err.message || 'Error', 'error');
    } finally {
      dupBusy = false;
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.innerHTML = prevHtml;
      }
    }
    loadDuplicates(currentPage);
    loadSuppressed(suppPage);
  }

  function fmtScanWhen(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso || '');
    return d.toLocaleString(document.documentElement.lang || undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  /* Поиск дубликатов запускается только кнопкой; здесь же видно, когда он выполнялся в последний раз. */
  function renderScanCard(scan) {
    const info = scan
      ? uiTp('admin.duplicates.scanLast', {
        when: fmtScanWhen(scan.scannedAt),
        groups: scan.totalGroups,
        delete: scan.willDelete,
        sec: Math.max(0, Math.round((Number(scan.tookMs) || 0) / 1000))
      })
      : uiT('admin.duplicates.scanNever');
    return '<div class="admin-card" data-dup-scan-card>'
      + '<div class="admin-card-title">' + escapeHtml(uiT('admin.duplicates.scanTitle')) + help('dup-scan') + '</div>'
      + '<p class="muted" style="margin:0 0 6px">' + escapeHtml(info) + '</p>'
      + (scan ? '<p class="muted" style="font-size:.85em;margin:0 0 12px">' + escapeHtml(uiT('admin.duplicates.scanStale')) + '</p>' : '')
      + '<div class="admin-actions-row"><button type="button" class="button button-primary" data-dup-scan>'
      + escapeHtml(uiT(scan ? 'admin.duplicates.scanBtnAgain' : 'admin.duplicates.scanBtn'))
      + '</button></div></div>';
  }

  function renderScanSlot(scan) {
    const slot = filterWrap.querySelector('[data-dup-scan-slot]');
    if (!slot) return;
    if (!scan) {
      slot.innerHTML = '';
      return;
    }
    const info = uiTp('admin.duplicates.scanLast', {
      when: fmtScanWhen(scan.scannedAt),
      groups: scan.totalGroups,
      delete: scan.willDelete,
      sec: Math.max(0, Math.round((Number(scan.tookMs) || 0) / 1000))
    });
    slot.innerHTML = '<span class="muted" style="font-size:.8rem" title="' + escapeHtml(uiT('admin.duplicates.scanStale')) + '">' + escapeHtml(info) + '</span>'
      + '<button type="button" class="button button-primary" data-dup-scan>'
      + escapeHtml(uiT('admin.duplicates.scanBtnAgain'))
      + '</button>' + help('dup-scan');
  }

  function wireScanButton() {
    const btn = container.querySelector('[data-dup-scan]');
    if (!btn || btn.dataset.dupScanWired) return;
    btn.dataset.dupScanWired = '1';
    btn.addEventListener('click', function() {
      currentPage = 1;
      dupAction('/api/admin/duplicates/scan', {}, null, false, btn);
    });
  }

  function renderAutoCleanPanel(preview) {
    if (!preview || preview.willDelete <= 0) return '';
    return '<div class="admin-card admin-dup-auto-clean" style="box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--accent-color, var(--accent)) 35%, transparent)">'
      + '<div class="admin-card-title">' + escapeHtml(uiT('admin.duplicates.autoCleanTitle')) + help('dup-auto-clean') + '</div>'
      + '<p style="margin:8px 0">' + escapeHtml(uiTp('admin.duplicates.autoCleanDesc', { groups: preview.totalGroups, total: preview.totalBooks, delete: preview.willDelete })) + '</p>'
      + '<p class="muted" style="font-size:.85em;margin:4px 0">' + escapeHtml(uiT('admin.duplicates.autoCleanStrategy')) + '</p>'
      + '<div class="admin-actions-row">'
      + '<button type="button" class="button button-danger" data-dup-auto-clean data-n="' + preview.willDelete + '">'
      + escapeHtml(uiTp('admin.duplicates.autoCleanBtn', { n: preview.willDelete }))
      + '</button></div></div>';
  }

  /* Двухуровневая группировка: автор (заголовок <details>) → наборы дубликатов
     по названию книги (внутри). Сервер уже отдаёт строки, отсортированные по
     authors → title_sort, поэтому подгруппы формируются простым проходом. */
  function renderGroups(groups) {
    if (!groups || !groups.length) {
      return '<p class="muted" style="margin:24px 0">' + escapeHtml(uiT('admin.duplicates.empty')) + '</p>';
    }
    const thFormat = escapeHtml(uiT('admin.duplicates.thFormat'));
    const thSize = escapeHtml(uiT('admin.duplicates.thSize'));
    const thLang = escapeHtml(uiT('admin.duplicates.thLang'));
    const thFile = escapeHtml(uiT('admin.duplicates.thFile'));
    return groups.map(function(group, gi) {
      const sets = [];
      let cur = null;
      group.items.forEach(function(book) {
        const key = book.title_sort || book.title || '';
        if (!cur || cur.key !== key) {
          cur = { key: key, title: book.title || book.title_sort || '', items: [] };
          sets.push(cur);
        }
        cur.items.push(book);
      });
      const totalCopies = group.items.length;
      const setsHtml = sets.map(function(set) {
        const rows = set.items.map(function(book) {
          return '<tr>'
            + '<td data-label="' + thFormat + '"><a href="' + bookPagePath(book.id) + '" class="admin-chip admin-compact-btn">' + escapeHtml((book.ext || '').toUpperCase()) + '</a></td>'
            + '<td data-label="' + thSize + '" style="white-space:nowrap">' + escapeHtml(fmtSize(book.size)) + '</td>'
            + '<td data-label="' + thLang + '">' + escapeHtml(book.lang || '') + '</td>'
            + '<td data-label="' + thFile + '" class="muted" style="font-size:.85em;word-break:break-all">' + escapeHtml(book.archive_name || book.file_name || '') + '</td>'
            + '<td data-label=""><button type="button" class="button-danger admin-compact-btn" data-dup-delete="' + escapeHtml(book.id) + '" data-title="' + escapeHtml(book.title) + '">' + escapeHtml(uiT('admin.duplicates.delete')) + '</button></td></tr>';
        }).join('');
        return '<div class="admin-dup-set">'
          + '<div class="admin-dup-set-title"><span>' + escapeHtml(set.title) + '</span>'
          + '<span class="admin-chip" style="font-size:.78em">' + set.items.length + ' ' + escapeHtml(uiPlural('copy', set.items.length)) + '</span></div>'
          + '<table class="admin-table admin-dup-table" style="width:100%;margin:6px 0 0"><thead><tr>'
          + '<th>' + thFormat + '</th>'
          + '<th>' + thSize + '</th>'
          + '<th>' + thLang + '</th>'
          + '<th>' + thFile + '</th>'
          + '<th></th></tr></thead><tbody>' + rows + '</tbody></table></div>';
      }).join('');
      return '<details class="admin-dup-group">'
        + '<summary class="admin-dup-group-summary">'
        + '<strong class="admin-dup-group-title">' + escapeHtml(group.authors || uiT('book.authorUnknown')) + '</strong>'
        + '<span class="admin-chip admin-dup-group-count">' + totalCopies + ' ' + escapeHtml(uiPlural('copy', totalCopies)) + '</span>'
        + '</summary>'
        + '<div class="admin-dup-table-wrap">' + setsHtml + '</div></details>';
    }).join('');
  }

  function pageBtn(i, page, attr) {
    if (i === page) return '<span class="page-link page-link-active" aria-current="page">' + i + '</span> ';
    return '<button type="button" class="page-link" ' + attr + '="' + i + '">' + i + '</button> ';
  }

  /* Оконная пагинация: prev/next + первая/последняя страница и окно вокруг текущей,
     чтобы список кнопок оставался коротким даже на тысячах групп. attr задаёт
     data-атрибут кнопок (data-dup-page для дубликатов, data-supp-page для подавленных). */
  function renderPagination(total, pageSize, page, attr) {
    attr = attr || 'data-dup-page';
    const totalPages = Math.ceil(total / pageSize) || 1;
    if (totalPages <= 1) return '';
    let html = '<div class="pagination" style="margin-top:16px">';
    if (page > 1) html += '<button type="button" class="page-link page-link-prev" ' + attr + '="' + (page - 1) + '" aria-label="prev">\u2039</button> ';
    const win = 2;
    const from = Math.max(1, page - win);
    const to = Math.min(totalPages, page + win);
    if (from > 1) {
      html += pageBtn(1, page, attr);
      if (from > 2) html += '<span class="muted" style="padding:0 4px">\u2026</span> ';
    }
    for (let i = from; i <= to; i++) html += pageBtn(i, page, attr);
    if (to < totalPages) {
      if (to < totalPages - 1) html += '<span class="muted" style="padding:0 4px">\u2026</span> ';
      html += pageBtn(totalPages, page, attr);
    }
    if (page < totalPages) html += '<button type="button" class="page-link page-link-next" ' + attr + '="' + (page + 1) + '" aria-label="next">\u203a</button> ';
    html += '</div>';
    return html;
  }

  function reasonLabel(reason) {
    if (reason === 'auto_clean') return uiT('admin.duplicates.reasonAutoClean');
    return uiT('admin.duplicates.reasonUser');
  }

  /* Секция подавленных книг: тоже группируется по авторам (раскрывающиеся блоки)
     и пагинируется независимо от дубликатов (data-supp-page). Фильтр общий. */
  function renderSuppressedSection(sdata) {
    const totalBooks = Number(sdata && sdata.totalBooks) || 0;
    if (!totalBooks) {
      return '<div class="admin-card"><div class="admin-card-title">' + escapeHtml(uiT('admin.duplicates.suppressedTitle')) + help('suppressed') + '</div><p class="muted">' + escapeHtml(uiT('admin.duplicates.suppressedEmpty')) + '</p></div>';
    }
    const thTitle = escapeHtml(uiT('admin.duplicates.thTitle'));
    const groups = [];
    let cur = null;
    (sdata.rows || []).forEach(function(s) {
      const a = s.authors || '';
      if (!cur || cur.key !== a) { cur = { key: a, author: a, items: [] }; groups.push(cur); }
      cur.items.push(s);
    });
    const groupsHtml = groups.map(function(group, gi) {
      const rows = group.items.map(function(s) {
        return '<tr>'
          + '<td data-label="' + thTitle + '">' + escapeHtml(s.title || s.book_id) + '</td>'
          + '<td data-label=""><span class="admin-chip" style="font-size:.8em">' + escapeHtml(reasonLabel(s.reason)) + '</span></td>'
          + '<td data-label="" style="text-align:right;white-space:nowrap"><button type="button" class="button admin-compact-btn" data-dup-unsuppress="' + escapeHtml(s.book_id) + '">' + escapeHtml(uiT('admin.duplicates.unsuppress')) + '</button></td></tr>';
      }).join('');
      return '<details class="admin-dup-group">'
        + '<summary class="admin-dup-group-summary">'
        + '<strong class="admin-dup-group-title">' + escapeHtml(group.author || uiT('book.authorUnknown')) + '</strong>'
        + '<span class="admin-chip admin-dup-group-count">' + group.items.length + ' ' + escapeHtml(uiPlural('copy', group.items.length)) + '</span>'
        + '</summary>'
        + '<div class="admin-dup-table-wrap"><table class="admin-table admin-dup-table" style="width:100%;margin:6px 0 0"><tbody>' + rows + '</tbody></table></div></details>';
    }).join('');
    const unsuppressAllBtn = totalBooks > 1
      ? '<div class="admin-actions-row"><button type="button" class="button button-danger" data-dup-unsuppress-all data-n="' + totalBooks + '">' + escapeHtml(uiT('admin.duplicates.unsuppressAll')) + '</button></div>'
      : '';
    return '<div class="admin-card">'
      + '<div class="admin-card-title">' + escapeHtml(uiT('admin.duplicates.suppressedTitle')) + help('suppressed') + '</div>'
      + '<div class="admin-card-subtitle">' + escapeHtml(uiT('admin.duplicates.suppressedHint')) + '</div>'
      + '<div class="list-context-hint" style="margin:12px 0">' + escapeHtml(uiTp('admin.duplicates.suppressedCount', { n: totalBooks })) + '</div>'
      + groupsHtml
      + renderPagination(Number(sdata.total) || 0, Number(sdata.pageSize) || 50, Number(sdata.page) || suppPage, 'data-supp-page')
      + unsuppressAllBtn
      + '</div>';
  }

  function wireDupActions() {
    resultsWrap.querySelectorAll('[data-dup-delete]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        const id = btn.getAttribute('data-dup-delete');
        const title = btn.getAttribute('data-title') || id;
        dupAction('/api/admin/duplicates/delete', { bookId: id }, uiTp('admin.duplicates.deleteConfirm', { title: title }), true, btn);
      });
    });
    resultsWrap.querySelectorAll('[data-dup-auto-clean]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        const n = Number(btn.getAttribute('data-n') || 0);
        if (dupBusy) return;
        if (!(await confirmAction(uiTp('admin.duplicates.autoCleanConfirm', { n: n }), { danger: true }))) return;
        dupBusy = true;
        paintCleanProgress({ stage: 'prepare', percent: 1, startedAt: Date.now(), deleted: 0, total: n });
        try {
          const csrf = getCsrfTokenFromPage();
          const headers = { 'Content-Type': 'application/json' };
          if (csrf) headers['X-CSRF-Token'] = csrf;
          const resp = await fetch('/api/admin/duplicates/auto-clean', {
            method: 'POST', credentials: 'same-origin', headers, body: '{}'
          });
          const data = await resp.json().catch(function() { return {}; });
          if (!data.ok && !data.started) {
            stopCleanElapsedTicker();
            dupBusy = false;
            showToast(data.error || 'Error', 'error');
            loadDuplicates(currentPage);
            return;
          }
          if (data.cleanProgress) paintCleanProgress(data.cleanProgress);
          pollAutoClean();
        } catch (err) {
          stopCleanElapsedTicker();
          dupBusy = false;
          showToast(err.message || 'Error', 'error');
          loadDuplicates(currentPage);
        }
      });
    });
    resultsWrap.querySelectorAll('[data-dup-page]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        const p = Math.max(1, parseInt(btn.getAttribute('data-dup-page'), 10) || 1);
        loadDuplicates(p);
        resultsWrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  function wireSuppActions() {
    suppWrap.querySelectorAll('[data-dup-unsuppress]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        dupAction('/api/admin/duplicates/unsuppress', { bookId: btn.getAttribute('data-dup-unsuppress') }, null, false, btn);
      });
    });
    suppWrap.querySelectorAll('[data-dup-unsuppress-all]').forEach(function(btn) {
      btn.addEventListener('click', async function() {
        const n = Number(btn.getAttribute('data-n') || 0);
        if (dupBusy) return;
        if (!(await confirmAction(uiTp('admin.duplicates.unsuppressAllConfirm', { n: n }), { danger: true }))) return;
        dupBusy = true;
        const scrollTarget = resultsWrap.closest('[hidden]') ? suppWrap : resultsWrap;
        scrollTarget.scrollIntoView({ behavior: 'smooth', block: 'start' });
        paintCleanProgress({ mode: 'restore', stage: 'prepare', percent: 1, startedAt: Date.now(), restored: 0, deleted: 0, total: n });
        try {
          const csrf = getCsrfTokenFromPage();
          const headers = { 'Content-Type': 'application/json' };
          if (csrf) headers['X-CSRF-Token'] = csrf;
          const resp = await fetch('/api/admin/duplicates/unsuppress-all', {
            method: 'POST', credentials: 'same-origin', headers, body: '{}'
          });
          const data = await resp.json().catch(function() { return {}; });
          if (!data.ok && !data.started) {
            stopCleanElapsedTicker();
            dupBusy = false;
            showToast(data.error || 'Error', 'error');
            loadDuplicates(currentPage);
            loadSuppressed(suppPage);
            return;
          }
          if (data.cleanProgress) paintCleanProgress(data.cleanProgress);
          pollAutoClean();
        } catch (err) {
          stopCleanElapsedTicker();
          dupBusy = false;
          showToast(err.message || 'Error', 'error');
          loadDuplicates(currentPage);
          loadSuppressed(suppPage);
        }
      });
    });
    suppWrap.querySelectorAll('[data-supp-page]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        const p = Math.max(1, parseInt(btn.getAttribute('data-supp-page'), 10) || 1);
        loadSuppressed(p);
        suppWrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  }

  /* Живой поиск: фильтрация по мере ввода с debounce, без перезагрузки страницы.
     Поле ввода рендерится один раз и не пересоздаётся при обновлении данных,
     чтобы не терять фокус и позицию курсора. */
  function renderFilterBox() {
    filterWrap.innerHTML = '<div class="admin-card admin-toolbar" data-dup-toolbar>'
      + '<div class="admin-toolbar-group" style="flex:1 1 240px">'
      + '<input type="search" data-dup-filter-input placeholder="' + escapeHtml(uiT('admin.duplicates.filterPlaceholder')) + '" value="' + escapeHtml(currentFilter) + '" style="flex:1 1 200px;max-width:360px">'
      + '<span data-dup-filter-spinner class="btn-spinner" style="display:none"></span>'
      + '</div>'
      + '<div class="admin-toolbar-group" data-dup-scan-slot></div>'
      + '</div>';
    const input = filterWrap.querySelector('[data-dup-filter-input]');
    input.addEventListener('input', function() {
      const val = String(input.value || '').trim();
      if (filterTimer) clearTimeout(filterTimer);
      const delay = val.length === 0 ? 0 : 300;
      filterTimer = setTimeout(function() {
        filterTimer = 0;
        if (val === currentFilter) return;
        currentFilter = val;
        loadDuplicates(1);
        loadSuppressed(1);
      }, delay);
    });
  }

  function dim(el, on) {
    el.style.opacity = on ? '0.55' : '';
    el.style.pointerEvents = on ? 'none' : '';
  }
  function spinner(on) {
    const sp = filterWrap.querySelector('[data-dup-filter-spinner]');
    if (sp) sp.style.display = on ? 'inline-block' : 'none';
  }

  function loadDuplicates(page) {
    currentPage = Math.max(1, page || 1);
    container.setAttribute('data-page', String(currentPage));
    const token = ++dupReqToken;
    if (!firstLoadDup) {
      spinner(true); dim(resultsWrap, true);
    }
    const q = 'page=' + currentPage + (currentFilter ? '&filter=' + encodeURIComponent(currentFilter) : '');
    fetch('/api/admin/duplicates?' + q, { credentials: 'same-origin' })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (token !== dupReqToken) return; // устаревший ответ — игнорируем
        firstLoadDup = false;
        spinner(false); dim(resultsWrap, false);
        if (!data || !data.ok) {
          resultsWrap.innerHTML = '<div class="admin-card"><p class="muted">' + escapeHtml((data && data.error) || 'Error loading duplicates') + '</p></div>';
          return;
        }
        if (data.cleanProgress && data.cleanProgress.running) {
          paintCleanProgress(data.cleanProgress);
          pollAutoClean();
          return;
        }
        if (!data.scan) {
          renderScanSlot(null);
          resultsWrap.innerHTML = renderScanCard(null);
          wireScanButton();
          return;
        }
        renderScanSlot(data.scan);
        resultsWrap.innerHTML = renderAutoCleanPanel(data.preview)
          + '<div class="admin-card">'
          + '<div class="admin-card-title">' + escapeHtml(uiT('admin.duplicates.cardTitle')) + help('dup-manual-suppress') + '</div>'
          + '<div class="admin-card-subtitle">' + escapeHtml(uiT('admin.duplicates.cardSubtitle')) + '</div>'
          + '<div class="list-context-hint" style="margin:12px 0">' + escapeHtml(uiTp('admin.duplicates.totalGroups', { n: data.total })) + '</div>'
          + renderGroups(data.groups)
          + renderPagination(data.total, data.pageSize, data.page, 'data-dup-page')
          + '</div>';
        wireDupActions();
        wireScanButton();
      })
      .catch(function(err) {
        if (token !== dupReqToken) return;
        firstLoadDup = false;
        spinner(false); dim(resultsWrap, false);
        resultsWrap.innerHTML = '<div class="admin-card"><p class="muted">Error: ' + escapeHtml(String(err)) + '</p></div>';
      });
  }

  function loadSuppressed(page) {
    suppPage = Math.max(1, page || 1);
    const token = ++suppReqToken;
    if (!firstLoadSupp) dim(suppWrap, true);
    const q = 'page=' + suppPage + (currentFilter ? '&filter=' + encodeURIComponent(currentFilter) : '');
    fetch('/api/admin/suppressed?' + q, { credentials: 'same-origin' })
      .then(function(r) { return r.json(); })
      .then(function(sdata) {
        if (token !== suppReqToken) return;
        firstLoadSupp = false;
        dim(suppWrap, false);
        if (sdata && sdata.cleanProgress && sdata.cleanProgress.running) {
          if (!cleanPolling) {
            paintCleanProgress(sdata.cleanProgress);
            pollAutoClean();
          }
          return;
        }
        suppWrap.innerHTML = renderSuppressedSection(sdata && sdata.ok ? sdata : { totalBooks: 0, rows: [] });
        wireSuppActions();
      })
      .catch(function() {
        if (token !== suppReqToken) return;
        firstLoadSupp = false;
        dim(suppWrap, false);
        suppWrap.innerHTML = '';
      });
  }

  renderFilterBox();
  loadDuplicates(currentPage);
  loadSuppressed(suppPage);
})();

function formatAppPairCountdown(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function initAppDownloadUi() {
  const btn = document.querySelector('[data-app-download-open]');
  if (!btn) return;
  const url = btn.getAttribute('data-app-download-url') || '';
  const qrHtml = btn.querySelector('[data-app-download-qr]')?.innerHTML || '';
  let modalEl = null;

  function ensureModal() {
    if (modalEl) return modalEl;
    modalEl = document.createElement('div');
    modalEl.className = 'app-pair-modal';
    modalEl.hidden = true;
    modalEl.setAttribute('role', 'dialog');
    modalEl.setAttribute('aria-modal', 'true');
    modalEl.setAttribute('aria-label', uiT('profile.appDownload.title'));
    modalEl.innerHTML = `
      <div class="app-pair-modal-backdrop" data-app-download-close></div>
      <div class="app-pair-modal-card">
        <h3 class="app-pair-modal-title">${escapeHtml(uiT('profile.appDownload.title'))}</h3>
        <p class="muted app-pair-hint">${escapeHtml(uiT('profile.appDownload.hint'))}</p>
        <div class="app-pair-modal-qr" data-app-download-modal-qr></div>
        <p class="app-pair-app-link"><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(uiT('profile.appPair.appLink'))}</a></p>
        <div class="app-pair-modal-actions">
          <button type="button" class="button" data-app-download-close>${escapeHtml(uiT('profile.appPair.close'))}</button>
        </div>
      </div>`;
    const qrEl = modalEl.querySelector('[data-app-download-modal-qr]');
    if (qrEl) qrEl.innerHTML = qrHtml;
    document.body.appendChild(modalEl);
    modalEl.addEventListener('click', (event) => {
      if (event.target.closest('[data-app-download-close]')) closeModal();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && modalEl && !modalEl.hidden) {
        event.preventDefault();
        closeModal();
      }
    });
    return modalEl;
  }

  function closeModal() {
    if (!modalEl) return;
    modalEl.hidden = true;
  }

  btn.addEventListener('click', () => {
    ensureModal().hidden = false;
  });
}

function initAppPairingUi() {
  const roots = [...document.querySelectorAll('[data-app-pair-root]')];
  if (!roots.length) return;

  let sharedState = null;
  let sharedPromise = null;
  let tickTimer = 0;

  async function fetchPairing(force) {
    const expiresAt = sharedState?.expiresAt ? Date.parse(sharedState.expiresAt) : 0;
    if (!force && sharedState?.svg && expiresAt > Date.now() + 15_000) {
      return sharedState;
    }
    if (sharedPromise) return sharedPromise;
    sharedPromise = (async () => {
      try {
        const res = await fetch('/api/auth/pairing', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: '{}',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.ok) {
          throw new Error(data?.error || uiT('profile.appPair.error'));
        }
        sharedState = {
          svg: String(data.svg || ''),
          serverUrl: String(data.serverUrl || ''),
          username: String(data.username || ''),
          expiresAt: String(data.expiresAt || ''),
          error: '',
        };
        return sharedState;
      } catch (err) {
        sharedState = {
          svg: '',
          serverUrl: sharedState?.serverUrl || '',
          username: sharedState?.username || '',
          expiresAt: '',
          error: err?.message || uiT('profile.appPair.error'),
        };
        return sharedState;
      } finally {
        sharedPromise = null;
      }
    })();
    return sharedPromise;
  }

  function paintExpires(el, expiresAt) {
    if (!el) return;
    const ms = expiresAt ? Date.parse(expiresAt) - Date.now() : 0;
    if (!expiresAt) {
      el.textContent = '';
      return;
    }
    if (ms <= 0) {
      el.textContent = uiT('profile.appPair.expired');
      return;
    }
    el.textContent = uiTp('profile.appPair.expiresIn', { time: formatAppPairCountdown(ms) });
  }

  function setQr(el, svg) {
    if (!el) return;
    if (svg) {
      el.innerHTML = svg;
    } else if (!el.innerHTML) {
      el.innerHTML = `<span class="muted" style="font-size:11px">${escapeHtml(uiT('profile.appPair.loading'))}</span>`;
    }
  }

  function paintRoot(root) {
    if (!sharedState) return;
    const qr = root.querySelector('[data-app-pair-qr]');
    setQr(qr, sharedState.svg);
    const urlEl = root.querySelector('[data-app-pair-url]');
    const userEl = root.querySelector('[data-app-pair-user]');
    const expEl = root.querySelector('[data-app-pair-expires]');
    const errEl = root.querySelector('[data-app-pair-error]');
    if (urlEl) urlEl.textContent = sharedState.serverUrl || '';
    if (userEl) userEl.textContent = sharedState.username || '';
    paintExpires(expEl, sharedState.expiresAt);
    if (errEl) {
      errEl.hidden = !sharedState.error;
      errEl.textContent = sharedState.error || '';
    }
  }

  function paintAll() {
    roots.forEach(paintRoot);
  }

  function startTicker() {
    if (tickTimer) return;
    tickTimer = window.setInterval(() => {
      if (!sharedState?.expiresAt) return;
      const ms = Date.parse(sharedState.expiresAt) - Date.now();
      paintAll();
      if (ms <= 0) {
        fetchPairing(true).then(() => paintAll());
      }
    }, 1000);
  }

  roots.forEach((root) => {
    root.querySelector('[data-app-pair-refresh]')?.addEventListener('click', () => {
      fetchPairing(true).then(() => paintAll());
    });
    function loadPairing() {
      setQr(root.querySelector('[data-app-pair-qr]'), '');
      fetchPairing(false).then(() => {
        paintAll();
        startTicker();
      });
    }
    if (root.dataset.appPairAutoload === '1') loadPairing();
    else root.closest('details')?.addEventListener('toggle', loadPairing, { once: true });
  });
}

document.querySelectorAll('.page-picker').forEach((picker) => {
  const form = picker.querySelector('.page-jump');
  const input = form.querySelector('.page-jump-input');
  const summary = picker.querySelector('summary');
  const close = () => {
    picker.open = false;
    summary.focus({ preventScroll: true });
  };
  picker.addEventListener('toggle', () => {
    if (!picker.open) return;
    const rect = summary.getBoundingClientRect();
    const bottom = document.querySelector('.bottom-nav')?.getBoundingClientRect();
    const limit = bottom?.height ? bottom.top : window.innerHeight;
    picker.classList.toggle('page-picker-up', rect.bottom + form.offsetHeight + 12 > limit && rect.top > form.offsetHeight);
    input.value = input.dataset.page;
    input.focus({ preventScroll: true });
    input.select();
  });
  document.addEventListener('click', (event) => {
    if (picker.open && !picker.contains(event.target)) picker.open = false;
  });
  picker.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && picker.open) close();
  });
  form.addEventListener('submit', (event) => {
    if (!input.value) {
      event.preventDefault();
      input.focus();
      return;
    }
    input.value = String(Math.min(Number(input.dataset.max), Math.max(1, Number(input.value))));
    if (input.value === input.dataset.page) {
      event.preventDefault();
      close();
    }
  });
});

function initAdminHelp() {
  const root = document.querySelector('[data-admin-help-root]');
  if (!root) return;

  const searchInput = root.querySelector('[data-help-search]');
  const clearBtn = root.querySelector('[data-help-search-clear]');
  const mobileJump = root.querySelector('[data-help-mobile-jump]');
  const levelButtons = [...root.querySelectorAll('[data-help-level-filter]')];
  const sectionLinks = [...root.querySelectorAll('[data-help-section-link]')];
  const tocSectionLinks = [...root.querySelectorAll('.admin-help-toc [data-help-section-link]')];
  const subLinks = [...root.querySelectorAll('[data-help-sub-link]')];
  const tocItems = [...root.querySelectorAll('[data-help-toc-item]')];
  const chaptersWrap = root.querySelector('[data-help-chapters]');
  const chapters = [...root.querySelectorAll('[data-help-section]')];
  const emptyBox = root.querySelector('[data-help-empty]');
  const resultsBar = root.querySelector('[data-help-results-bar]');
  const resultsCountEl = root.querySelector('[data-help-results-count]');
  const resetBtns = [...root.querySelectorAll('[data-help-reset]')];
  const zoomBtns = [...root.querySelectorAll('[data-help-zoom-btn]')];
  const lightbox = root.querySelector('#admin-help-lightbox');
  const lightboxImg = lightbox?.querySelector('[data-help-lightbox-img]');
  const lightboxCaption = lightbox?.querySelector('[data-help-lightbox-caption]');
  const lightboxClose = lightbox?.querySelector('[data-help-lightbox-close]');

  if (!chapters.length) return;

  const chapterIds = new Set(chapters.map((el) => el.dataset.helpSection));
  let activeSection = root.dataset.activeSection || chapters[0].dataset.helpSection || 'overview';
  if (activeSection !== 'all' && !chapterIds.has(activeSection)) {
    activeSection = chapters[0].dataset.helpSection || 'overview';
  }
  let activeLevel = root.dataset.activeLevel || 'all';
  if (!['all', 'core', 'optional', 'advanced'].includes(activeLevel)) activeLevel = 'all';

  root.classList.add('is-js-ready');

  const prefersReducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function syncUrl(hash = '') {
    try {
      const url = new URL(window.location.href);
      if (activeSection) url.searchParams.set('section', activeSection);
      else url.searchParams.delete('section');
      if (activeLevel && activeLevel !== 'all') url.searchParams.set('level', activeLevel);
      else url.searchParams.delete('level');
      const qVal = (searchInput?.value || '').trim();
      if (qVal) url.searchParams.set('q', qVal);
      else url.searchParams.delete('q');
      url.hash = hash || '';
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    } catch { /* ignore history errors in restricted contexts */ }
  }

  function updateControlsState(hasQuery) {
    if (clearBtn) clearBtn.hidden = !(searchInput?.value || '');
    levelButtons.forEach((btn) => {
      const active = btn.dataset.helpLevelFilter === activeLevel;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    const showSingleHighlight = !hasQuery && activeLevel === 'all';
    tocSectionLinks.forEach((link) => {
      const target = link.dataset.helpSectionLink;
      const isCurrent = showSingleHighlight && target === activeSection;
      link.classList.toggle('is-active', isCurrent);
      if (isCurrent) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    tocItems.forEach((item) => {
      const isCurrent = showSingleHighlight && item.dataset.helpTocItem === activeSection;
      item.classList.toggle('is-active', isCurrent);
    });
    if (mobileJump && mobileJump.value !== activeSection) {
      mobileJump.value = activeSection;
    }
    const hasFilters = hasQuery || activeLevel !== 'all';
    resetBtns.forEach((btn) => { btn.hidden = !hasFilters; });
  }

  function applyView({ updateHistory = false, hash = '' } = {}) {
    const rawQuery = (searchInput?.value || '').trim().toLowerCase();
    const tokens = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];
    const hasQuery = tokens.length > 0;
    const isFiltering = hasQuery || activeLevel !== 'all';
    const showAllChapters = isFiltering || activeSection === 'all';

    let visibleChapters = 0;
    let visibleOptions = 0;

    chapters.forEach((chap) => {
      const secId = chap.dataset.helpSection || '';
      if (!showAllChapters && secId !== activeSection) {
        chap.hidden = true;
        return;
      }

      const chapBlob = chap.dataset.helpSearchText || '';
      const subsections = [...chap.querySelectorAll('[data-help-subsection]')];
      let chapterVisibleSubs = 0;
      let chapterVisibleOpts = 0;

      subsections.forEach((sub) => {
        const subBlob = sub.dataset.helpSearchText || '';
        const options = [...sub.querySelectorAll('[data-help-option]')];
        let subVisibleOpts = 0;

        options.forEach((opt) => {
          const optLevel = opt.dataset.helpLevel || 'optional';
          const levelOk = activeLevel === 'all' || optLevel === activeLevel;
          let queryOk = true;
          if (hasQuery) {
            const combined = `${chapBlob} ${subBlob} ${opt.dataset.helpSearchText || ''}`;
            queryOk = tokens.every((tk) => combined.includes(tk));
          }
          const showOpt = levelOk && queryOk;
          opt.hidden = !showOpt;
          if (showOpt) subVisibleOpts += 1;
        });

        let showSub = subVisibleOpts > 0;
        if (!options.length && activeLevel === 'all') {
          const combinedSub = `${chapBlob} ${subBlob}`;
          showSub = !hasQuery || tokens.every((tk) => combinedSub.includes(tk));
        }

        sub.hidden = !showSub;
        if (showSub) {
          chapterVisibleSubs += 1;
          chapterVisibleOpts += subVisibleOpts;
        }
      });

      const showChapter = chapterVisibleSubs > 0
        || (!subsections.length && activeLevel === 'all' && (!hasQuery || tokens.every((tk) => chapBlob.includes(tk))));

      chap.hidden = !showChapter;
      if (showChapter) {
        visibleChapters += 1;
        visibleOptions += chapterVisibleOpts;
      }
    });

    if (chaptersWrap) chaptersWrap.hidden = visibleChapters === 0;
    if (emptyBox) emptyBox.hidden = visibleChapters > 0;
    if (resultsBar) {
      resultsBar.hidden = !showAllChapters || visibleChapters === 0;
    }
    if (resultsCountEl) {
      resultsCountEl.textContent = uiTp('admin.help.resultsCount', {
        sections: visibleChapters,
        options: visibleOptions
      });
    }

    updateControlsState(hasQuery);
    if (updateHistory) syncUrl(hash);
  }

  function scrollToTarget(el) {
    if (!el) return;
    const behavior = prefersReducedMotion() ? 'auto' : 'smooth';
    el.scrollIntoView({ behavior, block: 'start' });
  }

  function selectSection(sectionId, { scroll = true, subTargetId = '' } = {}) {
    if (sectionId !== 'all' && !chapterIds.has(sectionId)) return;
    activeSection = sectionId;
    if (searchInput && searchInput.value.trim()) {
      searchInput.value = '';
    }
    if (activeLevel !== 'all' && !subTargetId) {
      activeLevel = 'all';
    }
    applyView({ updateHistory: true, hash: subTargetId ? `#${subTargetId}` : '' });
    if (subTargetId) {
      const subEl = document.getElementById(subTargetId);
      if (subEl) {
        scrollToTarget(subEl);
        return;
      }
    }
    if (scroll) {
      const activeChapterEl = activeSection !== 'all'
        ? document.getElementById(`help-sec-${activeSection}`)
        : root.querySelector('.admin-help-main');
      scrollToTarget(activeChapterEl || root.querySelector('.admin-help-main') || root);
    }
  }

  let searchTimer = 0;
  searchInput?.addEventListener('input', () => {
    window.clearTimeout(searchTimer);
    if (clearBtn) clearBtn.hidden = !searchInput.value;
    searchTimer = window.setTimeout(() => {
      applyView({ updateHistory: true });
    }, 100);
  });

  searchInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && searchInput.value) {
      event.preventDefault();
      searchInput.value = '';
      applyView({ updateHistory: true });
    }
  });

  clearBtn?.addEventListener('click', () => {
    if (!searchInput) return;
    searchInput.value = '';
    searchInput.focus();
    applyView({ updateHistory: true });
  });

  levelButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.helpLevelFilter || 'all';
      activeLevel = next === activeLevel && next !== 'all' ? 'all' : next;
      applyView({ updateHistory: true });
    });
  });

  sectionLinks.forEach((link) => {
    link.addEventListener('click', (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      selectSection(link.dataset.helpSectionLink || 'overview');
    });
  });

  subLinks.forEach((link) => {
    link.addEventListener('click', (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      selectSection(link.dataset.helpSubLink || activeSection, {
        scroll: true,
        subTargetId: link.dataset.helpSubTarget || ''
      });
    });
  });

  mobileJump?.addEventListener('change', () => {
    selectSection(mobileJump.value || 'overview', { scroll: true });
  });

  resetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (searchInput) searchInput.value = '';
      activeLevel = 'all';
      applyView({ updateHistory: true });
    });
  });

  if (lightbox && lightboxImg && zoomBtns.length) {
    let lastTrigger = null;

    const pickVisibleShot = (btn) => {
      const html = document.documentElement;
      const useLight = html.dataset.theme === 'light' || html.dataset.eink === '1';
      const preferred = btn.querySelector(useLight ? '.admin-help-shot--light' : '.admin-help-shot--dark');
      if (preferred && window.getComputedStyle(preferred).display !== 'none') return preferred;
      const imgs = [...btn.querySelectorAll('img.admin-help-shot')];
      return imgs.find((img) => window.getComputedStyle(img).display !== 'none') || preferred || imgs[0] || null;
    };

    const openLightbox = (btn) => {
      const shot = pickVisibleShot(btn);
      if (!shot) return;
      lastTrigger = btn;
      lightboxImg.src = shot.currentSrc || shot.getAttribute('src') || '';
      lightboxImg.alt = shot.getAttribute('alt') || '';
      if (lightboxCaption) {
        lightboxCaption.textContent = btn.dataset.helpCaption || '';
      }
      if (typeof lightbox.showModal === 'function') {
        if (!lightbox.open) lightbox.showModal();
      } else {
        lightbox.setAttribute('open', '');
      }
      lightboxClose?.focus({ preventScroll: true });
    };

    const closeLightbox = () => {
      if (typeof lightbox.close === 'function') {
        if (lightbox.open) lightbox.close();
      } else {
        lightbox.removeAttribute('open');
      }
    };

    zoomBtns.forEach((btn) => {
      btn.addEventListener('click', () => openLightbox(btn));
    });

    lightboxClose?.addEventListener('click', closeLightbox);

    lightbox.addEventListener('click', (event) => {
      if (event.target === lightbox) closeLightbox();
    });

    lightbox.addEventListener('close', () => {
      if (lastTrigger && typeof lastTrigger.focus === 'function') {
        lastTrigger.focus({ preventScroll: true });
      }
    });
  }

  applyView({ updateHistory: false });

  if (/^#help-(sub|opt)-/.test(window.location.hash)) {
    const target = document.getElementById(window.location.hash.slice(1));
    if (target) {
      const parentChapter = target.closest('[data-help-section]');
      if (parentChapter && parentChapter.dataset.helpSection && parentChapter.dataset.helpSection !== activeSection) {
        activeSection = parentChapter.dataset.helpSection;
        applyView({ updateHistory: false });
      }
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
  }
}

// PWA: Service Worker registered by pageShell with versioned URL

function initSetupWizard() {
  const panel = document.querySelector('.setup-panel');
  if (!panel) return;
  panel.querySelector('[data-setup-invite]')?.addEventListener('focus', event => event.target.select());
  panel.addEventListener('input', event => {
    if (event.target.closest('[data-setup-inline]')) event.target.form?.classList.add('is-dirty');
  });
  let saving = false;
  panel.addEventListener('submit', async event => {
    const form = event.target;
    const block = form.closest('[data-setup-inline]');
    if (!block && !saving) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (saving) return;
    const submitter = event.submitter;
    if (form.dataset.confirm && !await confirmAction(form.dataset.confirm, { danger: true })) return;
    const body = new URLSearchParams(new FormData(form));
    if (submitter?.name) body.set(submitter.name, submitter.value);
    const status = block.querySelector('[data-setup-result]') || document.createElement('p');
    status.dataset.setupResult = '';
    status.setAttribute('role', 'status');
    status.textContent = uiT('app.running');
    block.append(status);
    const navigation = panel.querySelectorAll(':scope > form button');
    navigation.forEach(button => { button.disabled = true; });
    saving = true;
    form.inert = true;
    try {
      const response = await fetch(form.action, {
        method: 'POST', headers: { 'X-Setup-Form': '1', Accept: 'application/json' }, body
      });
      const result = await response.json();
      status.textContent = result.flash || uiT('app.networkError');
      if (!response.ok || !result.ok || (submitter?.name === 'test' && form.getAttribute('action') === '/admin/telegram')) return;
      if (result.csrfToken) {
        document.querySelector('meta[name="csrf-token"]').content = result.csrfToken;
        document.querySelectorAll('input[name="_csrf"]').forEach(input => { input.value = result.csrfToken; });
      }
      form.classList.remove('is-dirty');
      const path = form.getAttribute('action');
      if (path === '/admin/users/create' || path === '/profile/password') form.reset();
      if (path === '/admin/content' || path === '/admin/users/create' || path === '/profile/email') return;
      // Refresh only this section so other drafts and the Android pairing code survive.
      form.querySelectorAll('input[type="password"]').forEach(input => { input.value = ''; });
      const page = await fetch('/admin/setup', { cache: 'no-store' });
      const fresh = new DOMParser().parseFromString(await page.text(), 'text/html');
      const updated = fresh.getElementById(block.parentElement.id)?.querySelector('[data-setup-inline]');
      if (updated) block.replaceChildren(...updated.childNodes, status);
    } catch {
      if (status.textContent === uiT('app.running')) status.textContent = uiT('app.networkError');
    } finally {
      navigation.forEach(button => { button.disabled = false; });
      saving = false;
      form.inert = false;
      status.scrollIntoView({ block: 'nearest' });
    }
  }, true);

  const scan = panel.querySelector('[data-setup-index]');
  scan?.addEventListener('click', async () => {
    scan.disabled = true;
    const status = panel.querySelector('[data-setup-status]');
    status.textContent = uiT('app.running');
    try {
      const result = await fetch('/api/operations/reindex', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'incremental' })
      }).then(r => r.json());
      if (!result.started) throw new Error(result.error || uiT('app.networkError'));
      window.location.reload();
    } catch (error) {
      status.textContent = error.message;
      scan.disabled = false;
    }
  });

  const picker = panel.querySelector('[data-setup-picker]');
  if (!picker) return;
  const path = panel.querySelector('#source-path');
  const name = panel.querySelector('#source-name');
  panel.querySelector('#setup-move').addEventListener('submit', event => {
    if (event.submitter?.value !== 'next' || (!name.value.trim() && !path.value.trim())) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    panel.querySelector('#add-source-form').requestSubmit();
  }, true);
  const list = picker.querySelector('[data-folders]');
  const up = picker.querySelector('[data-folder-up]');
  const use = picker.querySelector('[data-folder-use]');
  const status = picker.querySelector('[data-folder-path]');
  function select(value) {
    path.value = value;
    if (!name.value.trim()) name.value = value.split(/[\\/]/).filter(Boolean).pop() || value;
    path.dispatchEvent(new Event('change'));
    picker.open = false;
    path.focus();
  }
  async function browse(value) {
    up.disabled = use.disabled = true;
    list.replaceChildren();
    status.textContent = uiT('app.running');
    picker.querySelector('[data-folder-limit]').hidden = true;
    try {
      const data = await fetch('/admin/setup/folders', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ path: value })
      }).then(r => r.json());
      if (!data.folders) throw new Error(data.error || uiT('app.networkError'));
      status.textContent = data.current;
      use.disabled = !data.current;
      up.disabled = data.parent === null;
      up.onclick = () => browse(data.parent);
      use.onclick = () => select(data.current);
      const prefix = data.current && !data.current.endsWith(data.separator) ? data.current + data.separator : data.current;
      function add(item, folder) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button';
        button.textContent = item + (folder ? ' ›' : '');
        button.onclick = () => folder ? browse(prefix + item) : select(prefix + item);
        list.append(button);
      }
      data.folders.forEach(item => add(item, true));
      data.files.forEach(item => add(item, false));
      picker.querySelector('[data-folder-limit]').hidden = !data.truncated;
    } catch (error) {
      status.textContent = error.message;
      up.disabled = false;
      up.onclick = () => browse('');
    }
  }
  picker.addEventListener('toggle', () => { if (picker.open) browse(''); });
}
initSetupWizard();
