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

/* Faint Pochaevsk wash of the Tale, repeated to fill the bounded top fade area. */
function fillManuscript(el) {
  const passage = el.dataset.passage || '';
  if (!passage || el.clientHeight < 8 || el.clientWidth < 8) return;
  const style = getComputedStyle(el);
  const fontSize = parseFloat(style.fontSize) || 21;
  const lineHeight = parseFloat(style.lineHeight) || fontSize * 1.7;
  const cols = Math.max(1, parseInt(style.columnCount, 10) || 1);
  const lines = Math.ceil(el.clientHeight / lineHeight) + 2;
  const charsPerLine = Math.max(16, Math.floor((el.clientWidth / cols) / (fontSize * 0.42)));
  const copies = Math.min(16, Math.max(1, Math.ceil((lines * charsPerLine * cols) / passage.length)));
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

let _manuscriptResizeBound = false;
let _manuscriptResizeRaf = 0;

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
    }
    if (el.dataset.passage !== text) {
      el.dataset.passage = text;
      el.textContent = text;
    }
    const paint = () => fillManuscript(el);
    requestAnimationFrame(paint);
    if (document.fonts?.ready) document.fonts.ready.then(paint);
  }
  if (!_manuscriptResizeBound) {
    _manuscriptResizeBound = true;
    window.addEventListener('resize', () => {
      if (_manuscriptResizeRaf) return;
      _manuscriptResizeRaf = requestAnimationFrame(() => {
        _manuscriptResizeRaf = 0;
        document.querySelectorAll('.magic-manuscript').forEach(fillManuscript);
      });
    }, { passive: true });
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
  const url = String(apiBookPath(book?.id, 'cover-thumb') || '').replace(/'/g, '%27').replace(/"/g, '%22');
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
