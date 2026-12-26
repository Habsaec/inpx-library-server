/**
 * Home page template.
 */
import {
  escapeHtml, pageShell,
  renderBatchDownloadToolbar, renderHomeShelf, renderSkeletonGrid,
  canDownloadInUi, renderWelcomeQuoteAuthor, isWelcomeQuoteAuthorLinkable,
  siteTitleForDisplay, renderCoverFallbackImage,
  bookPagePath, readPagePath, apiBookPath, coverAlt,
  formatAuthorLabel, renderAuthorLinks, renderCoverRatingBadge,
  readActionLabel, safeDomIdPart,
  t, tp, getLocale
} from '../shared.js';
import { pickHomeWelcomeQuote, getHomeWelcomeQuotePool } from '../../home-welcome-quotes.js';
import { normalizeHomeLayout, isHomeSectionVisible, WEB_HOME_SECTION_IDS } from '../../home-layout.js';
import { renderViewToggle } from './catalog.js';

const READ_BOOK_ICON_SVG = '<svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';
const CONTINUE_HERO_MAX_SLIDES = 24;

function formatHeroAnnotationText(raw, isHtml) {
  let text = String(raw || '').trim();
  if (!text) return '';
  if (isHtml) {
    text = text
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'");
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > 320) text = `${text.slice(0, 317)}…`;
  return text;
}

function renderContinueHero({ book, total, user }) {
  const safeTotal = Math.max(1, Number(total) || 1);
  const slideCount = Math.min(safeTotal, CONTINUE_HERO_MAX_SLIDES);
  const multi = slideCount > 1;
  const title = escapeHtml(book.title || '');
  const progress = Math.max(0, Math.min(100, Math.round(Number(book.readProgress) || 0)));
  const coverSrc = apiBookPath(book.id, 'cover-thumb');
  const washCover = String(coverSrc || '').replace(/'/g, '%27').replace(/"/g, '%22');
  const coverRating = renderCoverRatingBadge(book.libRate);
  const readLabel = readActionLabel(user, book, 'home.heroReadBook');
  const authorHtml = book.authors
    ? renderAuthorLinks(book.authorsList, { limit: 1, bookAuthors: book.authors, popoverId: `hero-a-${safeDomIdPart(book.id)}` })
    : escapeHtml(t('book.authorUnknown'));
  const annotationText = formatHeroAnnotationText(book.annotation, book.annotationIsHtml);
  const annotationHtml = annotationText
    ? `<p class="hero-card-annotation" data-hero-annotation>${escapeHtml(annotationText)}</p>`
    : '<p class="hero-card-annotation" data-hero-annotation hidden></p>';
  const dots = multi ? Array.from({ length: slideCount }, (_, index) => `
    <button type="button" class="hero-carousel-dot${index === 0 ? ' is-active' : ''}" data-hero-dot="${index}" aria-label="${escapeHtml(tp('home.heroGoTo', { n: index + 1 }))}" ${index === 0 ? 'aria-current="true"' : ''}></button>`).join('') : '';
  const more = safeTotal > slideCount
    ? `<a class="hero-carousel-all" href="/library/continue">${escapeHtml(t('home.showAll'))}</a>`
    : '';
  return `
    <section class="premium-hero-card hero-carousel" data-hero-carousel data-home-continue data-home-continue-ssr="1" data-hero-book-id="${escapeHtml(String(book.id))}" data-hero-total="${safeTotal}"${multi ? ' aria-roledescription="carousel"' : ''} aria-label="${escapeHtml(t('home.shelfContinue'))}">
      <div class="hero-cover-wash" style="--hero-cover:${washCover ? `url('${washCover}')` : 'none'}" aria-hidden="true"></div>
      <div class="hero-carousel-head">
        <div class="hero-card-kicker">${escapeHtml(t('home.heroKicker'))}</div>
        ${multi ? `<p class="hero-carousel-status" data-hero-status aria-live="polite">${escapeHtml(tp('home.heroSlide', { current: 1, total: slideCount }))}</p>` : ''}
        ${more}
      </div>
      <div class="hero-carousel-viewport" data-hero-viewport tabindex="0">
        <div class="hero-carousel-track" data-hero-track>
          <article class="hero-carousel-slide" data-hero-slide>
            <div class="hero-card-cover-side book-3d"><div class="book-3d-body">
              <a class="hero-cover-link cover" href="${bookPagePath(book.id)}">
                <img class="cover-image hero-cover-image" loading="eager" decoding="async" fetchpriority="high" draggable="false" data-img-loaded-class="is-loaded" src="${coverSrc}" data-cover-src="${coverSrc}" alt="${escapeHtml(coverAlt(book))}">
                <span class="cover-fallback hero-cover-fallback" hidden>
                  ${renderCoverFallbackImage()}
                  <span class="cover-fallback-overlay"></span>
                  <span class="cover-fallback-copy"><span class="cover-fallback-title">${title}</span><span class="cover-fallback-author">${escapeHtml(formatAuthorLabel(book.authors) || t('book.authorUnknown'))}</span></span>
                </span>
                ${coverRating}
              </a>
            </div></div>
            <div class="hero-card-info-side">
              <h2 class="hero-card-title">${title}</h2>
              <div class="hero-card-author">${authorHtml}</div>
              ${annotationHtml}
              <div class="hero-card-progress">
                <div class="hero-card-progress-bar" role="progressbar" aria-label="${escapeHtml(tp('home.heroProgress', { pct: progress }))}" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100"><div class="hero-card-progress-fill" style="width:${progress}%"></div></div>
                <span class="hero-card-progress-label">${escapeHtml(tp('home.heroProgress', { pct: progress }))}</span>
              </div>
              <div class="hero-card-actions">
                ${readLabel ? `<a class="button button-primary hero-read-btn" href="${readPagePath(book.id)}">${READ_BOOK_ICON_SVG}${escapeHtml(readLabel)}</a>` : ''}
                <a class="button button-secondary hero-about-btn" href="${bookPagePath(book.id)}">${escapeHtml(t('home.heroAboutBook'))}</a>
              </div>
            </div>
          </article>
        </div>
      </div>
      ${multi ? `<div class="hero-carousel-dots" data-hero-dots>${dots}</div>` : ''}
    </section>`;
}

export function renderHome({ user, stats, indexStatus, history = [], favoriteAuthors = [], favoriteSeries = [], sections = {}, recommendations = [], homeSubtitle = '', csrfToken = '', readBookIds = null, hasContinueData = false, continueHero = null, listView = false, homeShelves = [], homeCollections = [], followingShelf = null, homeLayout = null }) {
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
  const expectsContinueHero = isAuthenticated && hasContinueData && shown('continue');
  const hasSsrContinueHero = Boolean(expectsContinueHero && continueHero?.book);
  const emitWelcomePortrait = Boolean(welcomeQuoteHref) && !expectsContinueHero;
  const heroHtml = hasSsrContinueHero
    ? renderContinueHero({ book: continueHero.book, total: continueHero.total, user })
    : `
    <section class="welcome-hero-banner"${expectsContinueHero ? ' data-home-continue' : ''}>
      <div class="welcome-hero-cover">
      <a class="welcome-hero-mark cover"${welcomeQuoteHref ? ` href="${escapeHtml(welcomeQuoteHref)}"` : ''} tabindex="-1" aria-hidden="true">
        ${emitWelcomePortrait ? `<img class="cover-image" src="/api/authors/portrait?name=${escapeHtml(encodeURIComponent(welcomeQuote.author))}" alt="" data-img-loaded-class="is-loaded" data-img-error="remove">` : ''}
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
