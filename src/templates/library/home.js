/**
 * Home page template.
 */
import {
  escapeHtml, pageShell,
  renderBatchDownloadToolbar, renderHomeShelf, renderSkeletonGrid,
  canDownloadInUi, renderWelcomeQuoteAuthor, isWelcomeQuoteAuthorLinkable,
  siteTitleForDisplay, renderCoverFallbackImage,
  t, tp, getLocale
} from '../shared.js';
import { pickHomeWelcomeQuote, getHomeWelcomeQuotePool } from '../../home-welcome-quotes.js';
import { normalizeHomeLayout, isHomeSectionVisible, WEB_HOME_SECTION_IDS } from '../../home-layout.js';
import { renderViewToggle } from './catalog.js';

export function renderHome({ user, stats, indexStatus, history = [], favoriteAuthors = [], favoriteSeries = [], sections = {}, recommendations = [], homeSubtitle = '', csrfToken = '', readBookIds = null, hasContinueData = false, listView = false, homeShelves = [], homeCollections = [], followingShelf = null, homeLayout = null }) {
  const isAuthenticated = Boolean(user);
  // Profile → view «Главная страница»: order and hidden blocks (guests get the default layout).
  const layout = isAuthenticated && homeLayout ? homeLayout : normalizeHomeLayout('');
  const shown = (id) => isHomeSectionVisible(layout, id);
  const shelfOrder = layout.order.filter((id) => id !== 'continue' && WEB_HOME_SECTION_IDS.includes(id) && shown(id));
  // The grid/list toggle sits on the first shelf, whichever it is now.
  const toggleFor = (id) => (shelfOrder[0] === id ? viewToggle : '');
  const loginHint = tp('home.loginHint', { login: `<a href="/login">${escapeHtml(t('nav.login'))}</a>` });
  const welcomeQuotePool = getHomeWelcomeQuotePool(getLocale());
  const welcomeQuote = pickHomeWelcomeQuote(getLocale());
  // The quote cover is the author's "book": same link as the author name under the quote.
  const welcomeQuoteHref = isWelcomeQuoteAuthorLinkable(welcomeQuote.author)
    ? `/catalog?field=authors&q=${encodeURIComponent(welcomeQuote.author)}`
    : '';
  const welcomeQuotesJson = JSON.stringify(welcomeQuotePool.map(({ quote, author }) => ({
    quote,
    author,
    href: isWelcomeQuoteAuthorLinkable(author) ? `/catalog?field=authors&q=${encodeURIComponent(author)}` : ''
  }))).replace(/</g, '\\u003c');
  const subtitleText = homeSubtitle === '-' ? '' : (homeSubtitle || t('home.subtitle'));
  const homeViewAttr = listView ? 'list' : 'grid';
  const homeBatch = canDownloadInUi(user);
  const viewToggle = user
    ? renderViewToggle({ isListView: listView, formAction: '/profile/home-view', csrfToken })
    : renderViewToggle({ href: listView ? '/?view=grid' : '/?view=list', isListView: listView });
  const eagerFor = (id) => (shelfOrder[0] === id ? 6 : 0);
  const recommendationsShelf = isAuthenticated
    ? (recommendations.length
        ? renderHomeShelf({ title: t('home.shelfRecommended'), href: '/library/recommended', items: recommendations, type: 'books', isAuthenticated, batchSelect: homeBatch, user, readBookIds, listView, extraActions: toggleFor('recommended'), eagerCount: eagerFor('recommended') })
        : `
    <section class="library-shelf" data-home-recommendations data-home-view="${homeViewAttr}" data-loaded="0">
      <div class="section-title">
        <h2>${escapeHtml(t('home.shelfRecommended'))}</h2>
        <div class="actions">${toggleFor('recommended')}<a class="shelf-link" href="/library/recommended">${escapeHtml(t('home.showAll'))}</a></div>
      </div>
      <div data-home-recommendations-grid>${renderSkeletonGrid(8)}</div>
    </section>`)
    : '';
  const continueAttr = isAuthenticated && hasContinueData && shown('continue') ? ' data-home-continue' : '';
  const heroHtml = `
    <section class="welcome-hero-banner home-reveal"${continueAttr}>
      <div class="welcome-hero-cover">
      <a class="welcome-hero-mark cover"${welcomeQuoteHref ? ` href="${escapeHtml(welcomeQuoteHref)}"` : ''} tabindex="-1" aria-hidden="true">
        ${welcomeQuoteHref ? `<img class="cover-image" src="/api/authors/portrait?name=${escapeHtml(encodeURIComponent(welcomeQuote.author))}" alt="" data-img-loaded-class="is-loaded" data-img-error="remove">` : ''}
        <span class="cover-fallback">
          ${renderCoverFallbackImage()}
          <span class="cover-fallback-overlay"></span>
          <span class="cover-fallback-copy">
            <span class="cover-fallback-title">${escapeHtml(welcomeQuote.author || t('home.quoteCoverTitle'))}</span>
          </span>
        </span>
        <span class="welcome-hero-mark-title">${escapeHtml(welcomeQuote.author)}</span>
      </a>
      </div>
      <div class="welcome-hero-content">
        <blockquote class="welcome-hero-quote">${escapeHtml(welcomeQuote.quote)}</blockquote>
        <cite class="welcome-hero-author">${renderWelcomeQuoteAuthor(welcomeQuote.author)}</cite>
        <a class="button button-primary" href="/catalog">${escapeHtml(t('nav.allBooks'))}</a>
      </div>
      <script type="application/json" data-home-quotes>${welcomeQuotesJson}</script>
    </section>`;
  const shelfHtml = (shelf, id) => renderHomeShelf({ title: shelf.title, href: escapeHtml(shelf.href), items: shelf.items, type: 'books', isAuthenticated, batchSelect: homeBatch, user, readBookIds, listView, extraActions: toggleFor(id), eagerCount: eagerFor(id) });
  const blocks = {
    novinki: () => renderHomeShelf({ title: t('home.shelfNew'), href: '/library/recent', items: sections.newest || [], type: 'books', isAuthenticated, batchSelect: homeBatch, user, readBookIds, listView, extraActions: toggleFor('novinki'), eagerCount: eagerFor('novinki') }),
    recommended: () => recommendationsShelf,
    following: () => (isAuthenticated && followingShelf ? shelfHtml(followingShelf, 'following') : ''),
    shelves: () => (isAuthenticated ? homeShelves.map((shelf, i) => shelfHtml(shelf, i === 0 ? 'shelves' : '')).join('') : ''),
    collections: () => (isAuthenticated ? homeCollections.map((shelf, i) => shelfHtml(shelf, i === 0 ? 'collections' : '')).join('') : '')
  };
  /* The banner stays on top while «Продолжить чтение» is hidden (quote only) or first. */
  const continuePos = shown('continue') ? layout.order.filter((id) => WEB_HOME_SECTION_IDS.includes(id) && shown(id)).indexOf('continue') : 0;
  const shelvesBeforeHero = shelfOrder.slice(0, continuePos);
  const shelvesAfterHero = shelfOrder.slice(continuePos);
  const renderBlocks = (ids) => ids.map((id) => blocks[id]()).join('');
  const content = `
    <h1 class="visually-hidden">${escapeHtml(siteTitleForDisplay())}</h1>
    ${subtitleText ? `<header class="home-page-intro"><p class="home-page-subtitle">${escapeHtml(subtitleText)}</p></header>` : ''}
    ${shelvesBeforeHero.length ? '' : heroHtml}
    ${!isAuthenticated ? `<div class="home-inline-note">${loginHint}</div>` : ''}
    ${homeBatch ? `<div class="batch-select-scope">${renderBatchDownloadToolbar({ adhoc: true }, { user })}` : ''}
    ${renderBlocks(shelvesBeforeHero)}
    ${shelvesBeforeHero.length ? heroHtml : ''}
    ${renderBlocks(shelvesAfterHero)}
    ${homeBatch ? '</div>' : ''}
    `;
  return pageShell({ title: t('home.title'), content, user, stats, indexStatus, breadcrumbs: [{ label: t('nav.home') }], currentPath: '/', csrfToken, readBookIds });
}
