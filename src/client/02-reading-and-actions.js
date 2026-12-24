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
