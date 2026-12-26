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
