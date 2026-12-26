/**
 * Web reader template.
 */
import {
  escapeHtml, STATIC_ASSET_VERSION, READER_JS_ASSET_FILE, READER_CSS_ASSET_FILE,
  renderFaviconLinks, renderInlineDomBootScript,
  bookPagePath, liteBookPagePath,
  t, getLocale, clientI18nScriptUrl, formatAuthorLabel
} from '../shared.js';
import { cspNonceAttr } from '../../middleware/security-headers.js';
import { READER_ICONS, READER_THEMES, READER_EINK_UA_RE, readerQuickTile, readerSettingsRow } from '../reader-chrome.js';

export function renderReader({ book, details, user, csrfToken = '', lite = false, sample = false }) {
  const readerCssFile = typeof READER_CSS_ASSET_FILE === 'string' ? READER_CSS_ASSET_FILE : 'reader.css';
  const readerJsFile = typeof READER_JS_ASSET_FILE === 'string' ? READER_JS_ASSET_FILE : 'reader.js';
  const rawExt = String(book.ext || 'fb2').toLowerCase();
  const ext = sample
    ? (rawExt.replace(/^\./, '').replace(/\.zip$/, '') === 'epub' ? 'epub' : 'fb2')
    : rawExt;
  const title = details?.title || book.title || t('opds.noTitle');
  const authorLabel = formatAuthorLabel(book.authors) || '';
  const documentTitle = authorLabel ? `${title} \u2014 ${authorLabel}` : title;
  const readerAuth = Boolean(user);
  const htmlLang = getLocale() === 'en' ? 'en' : 'ru';
  const backHref = lite ? liteBookPagePath(book.id) : bookPagePath(book.id);
  const readerBackClick = lite
    ? ' data-history-back="1"'
    : '';
  const htmlAttrs = lite ? ' data-eink="1" data-lite="1" data-reader-theme="eink"' : '';
  const themeBoot = lite
    ? "document.documentElement.dataset.readerTheme='eink';try{var _ls=JSON.parse(localStorage.getItem('reader-settings-lite')||'{}');if(_ls.chromePinned)document.documentElement.dataset.chromePinned='1'}catch(e){}"
    : `try{var _s=JSON.parse(localStorage.getItem('reader-settings')||'{}'),_d=document.documentElement;_d.dataset.readerTheme=_s.theme||'sepia';if(_s.chromePinned)_d.dataset.chromePinned='1';var _e=_s.einkMode;if(_e==='on'||(_e!=='off'&&${READER_EINK_UA_RE}.test(navigator.userAgent)))_d.dataset.eink='1'}catch(e){document.documentElement.dataset.readerTheme='sepia'}`;
  const liteBoot = lite
    ? `<script${cspNonceAttr()}>window.__READER_LITE=1;window.__READER_BOOK_PAGE_PATH=${JSON.stringify(backHref)}</script>`
    : '';
  const themeDots = (cls) => READER_THEMES.map((th) => `<button class="${cls}" type="button" data-set-theme="${th}" title="${escapeHtml(t(`reader.theme.${th}`))}" aria-label="${escapeHtml(t(`reader.theme.${th}`))}"><span class="rs-dot-label">${escapeHtml(t(`reader.theme.${th}`))}</span></button>`).join('');
  const quickThemes = lite ? '' : `<div class="rq-themes" role="group" aria-label="${escapeHtml(t('reader.theme'))}">${themeDots('rs-theme-dot rq-theme-dot')}</div>`;
  return `<!DOCTYPE html>
<html lang="${htmlLang}"${htmlAttrs}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
${csrfToken ? `<meta name="csrf-token" content="${escapeHtml(csrfToken)}">` : ''}
<title>${escapeHtml(documentTitle)}</title>
${renderFaviconLinks()}
<link rel="stylesheet" href="/${readerCssFile}?v=${STATIC_ASSET_VERSION}">
<script${cspNonceAttr()}>${themeBoot}</script>
${renderInlineDomBootScript()}
</head>
<body class="chrome-hidden${lite ? ' reader-lite' : ''}">
<script src="${clientI18nScriptUrl()}" defer></script>

<header class="reader-toolbar reader-chrome" id="toolbar">
  <h1 class="reader-sr-only">${escapeHtml(documentTitle)}</h1>
  <div class="tb-left">
    <a href="${backHref}" class="tb-btn"${readerBackClick} title="${escapeHtml(t('reader.back'))}" aria-label="${escapeHtml(t('reader.backToBook'))}"><svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg></a>
    <div class="tb-meta">
      <span class="tb-title">${escapeHtml(title)}</span>
      <span class="tb-chapter" id="toolbar-chapter">${escapeHtml(sample ? `(${t('book.sampleSubtitle')})` : t('reader.loading'))}</span>
    </div>
  </div>
  <div class="tb-right">
    <span class="tb-progress" id="progress-text">0%</span>
    ${readerAuth ? `<button class="tb-btn" type="button" id="btn-bookmark-add" title="${escapeHtml(t('reader.bookmark'))}" aria-label="${escapeHtml(t('reader.addBookmark'))}">${READER_ICONS.bookmark}</button>` : ''}
  </div>
</header>

<main id="reader-body">
  <div class="reader-loading" id="reader-loading">
    <div class="reader-spinner"></div>
    <div class="reader-loading-text">${escapeHtml(t('reader.loadingBook'))}</div>
  </div>
</main>

<footer class="reader-footer reader-chrome" id="reader-footer">
  <span class="ft-chapter" id="ft-chapter">${sample ? escapeHtml(`(${t('book.sampleSubtitle')})`) : ''}</span>
  <div class="ft-seek-wrap">
    <input type="range" class="ft-seek" id="ft-seek" name="readerSeek" min="0" max="1" step="0.001" value="0" aria-label="${escapeHtml(t('reader.position'))}">
  </div>
  <span class="ft-pct" id="ft-pct">0%</span>
</footer>

<nav class="reader-quick reader-chrome" id="reader-quick" aria-label="${escapeHtml(t('reader.quickMenu'))}">
  <div class="rq-tiles">
    ${readerQuickTile('btn-toc', 'toc', t('reader.panelToc'), t('reader.toc'))}
    ${readerAuth ? readerQuickTile('', 'bookmarks', t('reader.panelBookmarks'), '', 'data-quick-tab="bookmarks"') : ''}
    ${readerAuth ? readerQuickTile('', 'notes', t('reader.panelNotes'), '', 'data-quick-tab="notes"') : ''}
    ${readerQuickTile('btn-search', 'search', t('reader.panelSearch'), t('reader.searchBook'))}
    <button class="rq-tile" type="button" id="btn-tts" title="${escapeHtml(t('reader.ttsPlay'))}" aria-label="${escapeHtml(t('reader.ttsShort'))}"><svg class="tts-main-icon" viewBox="0 0 24 24" aria-hidden="true"><path class="tts-main-path" fill="currentColor" d="M8 5v14l11-7z"/></svg><span class="rq-label">${escapeHtml(t('reader.ttsShort'))}</span></button>
    ${readerQuickTile('btn-day-night', 'moon', t('reader.dayNight'), t('reader.dayModeToggle'))}
    ${readerQuickTile('btn-fullscreen', 'fullscreen', t('reader.fullscreenShort'), t('reader.fullscreen'))}
    ${readerQuickTile('btn-settings', 'settings', t('reader.panelSettings'), t('reader.settingsReading'))}
  </div>
  <div class="rq-row">
    <div class="rq-step" role="group" aria-label="${escapeHtml(t('reader.fontSize'))}">
      <button type="button" class="rq-step-btn" id="rq-font-dec" aria-label="${escapeHtml(t('reader.fontSmaller'))} A−">A&minus;</button>
      <span class="rq-step-val" id="rq-font-val">18</span>
      <button type="button" class="rq-step-btn rq-step-btn-lg" id="rq-font-inc" aria-label="${escapeHtml(t('reader.fontLarger'))} A+">A+</button>
    </div>
    ${quickThemes}
  </div>
</nav>

<div class="reader-tts-dock" id="reader-tts-dock" role="region" aria-hidden="true" aria-label="${escapeHtml(t('reader.ttsBar'))}"></div>

<div class="reader-book-pages" id="reader-book-pages" aria-hidden="true">
  <span class="book-page-num" id="book-page-left"></span>
  <span class="book-page-num" id="book-page-right"></span>
</div>

<div class="reader-sel-menu" id="reader-sel-menu" role="menu" aria-hidden="true">
  ${readerAuth ? `<div class="rsm-colors">
    <button type="button" class="rsm-color" data-color="yellow" title="${escapeHtml(t('readerJs.highlight'))}" aria-label="${escapeHtml(t('readerJs.highlight'))}"></button>
    <button type="button" class="rsm-color" data-color="green" title="${escapeHtml(t('readerJs.highlight'))}" aria-label="${escapeHtml(t('readerJs.highlight'))}"></button>
    <button type="button" class="rsm-color" data-color="blue" title="${escapeHtml(t('readerJs.highlight'))}" aria-label="${escapeHtml(t('readerJs.highlight'))}"></button>
    <button type="button" class="rsm-color" data-color="pink" title="${escapeHtml(t('readerJs.highlight'))}" aria-label="${escapeHtml(t('readerJs.highlight'))}"></button>
  </div>
  <span class="rsm-sep"></span>
  <button type="button" class="rsm-btn" id="rsm-note" title="${escapeHtml(t('readerJs.addNote'))}">${escapeHtml(t('readerJs.addNote'))}</button>` : ''}
  <button type="button" class="rsm-btn" id="rsm-copy" title="${escapeHtml(t('readerJs.copy'))}">${escapeHtml(t('readerJs.copy'))}</button>
  <button type="button" class="rsm-btn" id="rsm-mentions" title="${escapeHtml(t('readerJs.earlierMentions'))}">${escapeHtml(t('readerJs.earlierMentions'))}</button>
  <button type="button" class="rsm-btn" id="rsm-dict" title="${escapeHtml(t('readerJs.dictionary'))}">${escapeHtml(t('readerJs.dictionary'))}</button>
  <button type="button" class="rsm-btn rsm-btn-danger" id="rsm-remove" title="${escapeHtml(t('readerJs.remove'))}" hidden>${escapeHtml(t('readerJs.remove'))}</button>
</div>

<dialog id="reader-lookup" class="reader-lookup" aria-labelledby="lookup-title">
  <header class="lookup-header">
    <h2 id="lookup-title" data-lookup-title></h2>
    <button type="button" class="panel-close" data-lookup-close aria-label="${escapeHtml(t('reader.close'))}">&times;</button>
  </header>
  <div class="lookup-word" data-lookup-word></div>
  <div class="lookup-results" data-lookup-results role="status" aria-live="polite"></div>
</dialog>

<div class="reader-note-editor" id="reader-note-editor" aria-hidden="true">
  <div class="rne-card">
    <div class="rne-quote" id="rne-quote"></div>
    <textarea id="rne-text" class="rne-text" rows="4" placeholder="${escapeHtml(t('readerJs.notePlaceholder'))}"></textarea>
    <div class="rne-actions">
      <button type="button" class="rne-btn" id="rne-cancel">${escapeHtml(t('readerJs.cancel'))}</button>
      <button type="button" class="rne-btn rne-btn-primary" id="rne-save">${escapeHtml(t('readerJs.save'))}</button>
    </div>
  </div>
</div>

<div class="panel-overlay" id="panel-overlay" role="dialog" aria-modal="true" aria-label="${escapeHtml(t('reader.panelNav'))}">
  <button type="button" class="panel-backdrop" id="panel-backdrop" tabindex="-1" aria-label="${escapeHtml(t('reader.closePanel'))}"></button>
  <section class="panel" aria-label="${escapeHtml(t('reader.panelNav'))}">
    <div class="panel-header">
      <button type="button" class="panel-back" id="panel-back" hidden title="${escapeHtml(t('reader.back'))}" aria-label="${escapeHtml(t('reader.settingsBack'))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg></button>
      <div class="panel-heading">
        <div class="panel-kicker" id="panel-kicker">${escapeHtml(t('readerJs.panelTocKicker'))}</div>
        <div class="panel-title" id="panel-title">${escapeHtml(t('readerJs.panelTocTitle'))}</div>
      </div>
      <button type="button" class="panel-close" id="panel-close" title="${escapeHtml(t('reader.close'))}" aria-label="${escapeHtml(t('reader.closePanel'))}">&times;</button>
    </div>
    <div class="panel-tabs" role="tablist">
      <button type="button" role="tab" aria-selected="true" class="panel-tab is-active" data-tab="toc">${escapeHtml(t('reader.panelToc'))}</button>
      <button type="button" role="tab" aria-selected="false" class="panel-tab" data-tab="search">${escapeHtml(t('reader.panelSearch'))}</button>
      ${readerAuth ? `<button type="button" role="tab" aria-selected="false" class="panel-tab" data-tab="bookmarks">${escapeHtml(t('reader.panelBookmarks'))}</button>` : ''}
      ${readerAuth ? `<button type="button" role="tab" aria-selected="false" class="panel-tab" data-tab="notes">${escapeHtml(t('reader.panelNotes'))}</button>` : ''}
    </div>
    <div class="panel-body" data-panel-tab="toc">
      <div class="toc-tools">
        <input type="search" id="toc-search-input" name="tocSearch" class="toc-search-input" placeholder="${escapeHtml(t('reader.findChapter'))}" aria-label="${escapeHtml(t('reader.findChapter'))}" autocomplete="off">
        <div class="toc-actions">
          <button type="button" class="toc-action-btn" id="toc-prev-chapter">${escapeHtml(t('reader.prevChapter'))}</button>
          <button type="button" class="toc-action-btn" id="toc-next-chapter">${escapeHtml(t('reader.nextChapter'))}</button>
        </div>
      </div>
      <div id="toc-content"><div class="bm-empty">${escapeHtml(t('reader.loading'))}</div></div>
    </div>
    <div class="panel-body" data-panel-tab="search" hidden>
      <div class="toc-tools">
        <input type="search" id="book-search-input" name="bookSearch" class="toc-search-input" placeholder="${escapeHtml(t('readerJs.searchPlaceholder'))}" aria-label="${escapeHtml(t('readerJs.searchPlaceholder'))}" autocomplete="off" enterkeyhint="search">
      </div>
      <div id="search-content"><div class="bm-empty">${escapeHtml(t('readerJs.searchHint'))}</div></div>
    </div>
    <div class="panel-body" data-panel-tab="bookmarks" hidden>
      <div id="bookmarks-content"><div class="bm-empty">${escapeHtml(t('reader.loading'))}</div></div>
    </div>
    <div class="panel-body" data-panel-tab="notes" hidden>
      <div id="notes-content"><div class="bm-empty">${escapeHtml(t('reader.loading'))}</div></div>
    </div>
    <div class="panel-body rs-body" data-panel-tab="settings" hidden>
      <nav class="rs-root" id="rs-root" aria-label="${escapeHtml(t('reader.panelSettings'))}">
        ${readerSettingsRow('text', 'text', t('reader.rs.text'))}
        ${readerSettingsRow('look', 'palette', lite ? t('reader.color') : t('reader.rs.look'))}
        ${readerSettingsRow('page', 'page', t('reader.rs.page'))}
        ${readerSettingsRow('controls', 'hand', t('reader.rs.controls'))}
        ${readerSettingsRow('tts', 'tts', t('reader.rs.tts'))}
        ${lite ? '' : readerSettingsRow('eink', 'eink', t('reader.rs.eink'))}
        <button type="button" class="rs-root-row rs-root-reset" id="reader-reset-settings"><span class="rs-root-ico" aria-hidden="true">${READER_ICONS.reset}</span><span class="rs-root-label">${escapeHtml(t('reader.reset'))}</span></button>
      </nav>

      <section class="rs-page" data-rs-page="text" data-rs-title="${escapeHtml(t('reader.rs.text'))}" hidden>
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.fontSize'))}</div>
          <div class="rs-slider">
            <input type="range" id="rs-font-size" name="readerFontSize" min="12" max="48" step="1" aria-label="${escapeHtml(t('reader.fontSize'))}">
            <span class="rs-val" id="rs-font-size-val">18</span>
          </div>
        </div>
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.presets'))}</div>
          <div class="rs-seg rs-preset-seg">
            <button type="button" data-preset="compact">${escapeHtml(t('reader.presetCompact'))}</button>
            <button type="button" data-preset="balanced">${escapeHtml(t('reader.presetBalanced'))}</button>
            <button type="button" data-preset="relaxed">${escapeHtml(t('reader.presetRelaxed'))}</button>
          </div>
        </div>
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.font'))}</div>
          <select id="rs-font-family" name="readerFontFamily" class="rs-select" aria-label="${escapeHtml(t('reader.fontFaceAria'))}"></select>
          <label class="rs-check">
            <input type="checkbox" id="rs-publisher-font" name="readerPublisherFont">
            <span>${escapeHtml(t('reader.publisherFont'))}</span>
          </label>
        </div>
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.fontWeight'))}</div>
          <select id="rs-font-weight" name="readerFontWeight" class="rs-select" aria-label="${escapeHtml(t('reader.fontWeight'))}">
            <option value="400">${escapeHtml(t('reader.fontWeight.regular'))}</option>
            <option value="500">${escapeHtml(t('reader.fontWeight.medium'))}</option>
            <option value="600">${escapeHtml(t('reader.fontWeight.semibold'))}</option>
            <option value="700">${escapeHtml(t('reader.fontWeight.bold'))}</option>
          </select>
        </div>
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.lineHeight'))}</div>
          <div class="rs-slider">
            <input type="range" id="rs-line-height" name="readerLineHeight" min="1.2" max="2.4" step="0.1" aria-label="${escapeHtml(t('reader.lineHeight'))}">
            <span class="rs-val" id="rs-line-height-val">1.6</span>
          </div>
        </div>
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.typography'))}</div>
          <label class="rs-check">
            <input type="checkbox" id="rs-justify" name="readerJustify" checked>
            <span>${escapeHtml(t('reader.justify'))}</span>
          </label>
          <label class="rs-check">
            <input type="checkbox" id="rs-hyphenate" name="readerHyphenate" checked>
            <span>${escapeHtml(t('reader.hyphenate'))}</span>
          </label>
        </div>
        <div class="rs-group">
          <div class="rs-sublabel">${escapeHtml(t('reader.paragraphSpacing'))}</div>
          <div class="rs-slider">
            <input type="range" id="rs-paragraph-spacing" name="readerParagraphSpacing" min="0" max="1.5" step="0.05" aria-label="${escapeHtml(t('reader.paragraphSpacing'))}">
            <span class="rs-val" id="rs-paragraph-spacing-val">0.40</span>
          </div>
          <div class="rs-sublabel">${escapeHtml(t('reader.textIndent'))}</div>
          <div class="rs-slider">
            <input type="range" id="rs-text-indent" name="readerTextIndent" min="0" max="3" step="0.1" aria-label="${escapeHtml(t('reader.textIndent'))}">
            <span class="rs-val" id="rs-text-indent-val">0.0 em</span>
          </div>
          <div class="rs-sublabel">${escapeHtml(t('reader.letterSpacing'))}</div>
          <div class="rs-slider">
            <input type="range" id="rs-letter-spacing" name="readerLetterSpacing" min="-0.05" max="0.2" step="0.01" aria-label="${escapeHtml(t('reader.letterSpacing'))}">
            <span class="rs-val" id="rs-letter-spacing-val">0.00</span>
          </div>
        </div>
      </section>

      <section class="rs-page" data-rs-page="look" data-rs-title="${escapeHtml(lite ? t('reader.color') : t('reader.rs.look'))}" hidden>
        ${lite ? '' : `<div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.theme'))}</div>
          <div class="rs-themes">${themeDots('rs-theme-dot')}</div>
        </div>`}
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.color'))}</div>
          <div class="rs-color-stack">
            <div class="rs-color-line">
              <div class="rs-color-sub">${escapeHtml(t('reader.textColor'))}</div>
              <div class="rs-color-row">
                <input type="color" id="rs-text-color" name="readerTextColor" value="#3d3121" aria-label="${escapeHtml(t('reader.textColor'))}" title="${escapeHtml(t('reader.customTextColorTitle'))}">
                <button type="button" class="rs-color-default" id="rs-text-color-default" title="${escapeHtml(t('reader.fromTheme'))}">${escapeHtml(t('reader.fromTheme'))}</button>
              </div>
            </div>
            <div class="rs-color-line">
              <div class="rs-color-sub">${escapeHtml(t('reader.bgColor'))}</div>
              <div class="rs-color-row">
                <input type="color" id="rs-bg-color" name="readerBgColor" value="#f4edd5" aria-label="${escapeHtml(t('reader.bgColor'))}" title="${escapeHtml(t('reader.customBgColorTitle'))}">
                <button type="button" class="rs-color-default" id="rs-bg-color-default" title="${escapeHtml(t('reader.fromTheme'))}">${escapeHtml(t('reader.fromTheme'))}</button>
              </div>
            </div>
            <div class="rs-color-line">
              <div class="rs-color-sub">${escapeHtml(t('reader.linkColor'))}</div>
              <div class="rs-color-row">
                <input type="color" id="rs-link-color" name="readerLinkColor" value="#6b4226" aria-label="${escapeHtml(t('reader.linkColor'))}" title="${escapeHtml(t('reader.customLinkColorTitle'))}">
                <button type="button" class="rs-color-default" id="rs-link-color-default" title="${escapeHtml(t('reader.fromTheme'))}">${escapeHtml(t('reader.fromTheme'))}</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="rs-page" data-rs-page="page" data-rs-title="${escapeHtml(t('reader.rs.page'))}" hidden>
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.layoutMode'))}</div>
          <div class="rs-seg">
            <button type="button" data-set-layout="paginated">${escapeHtml(t('reader.layoutPaginated'))}</button>
            <button type="button" data-set-layout="dual" class="rs-layout-dual-btn">${escapeHtml(t('reader.layoutDual'))}</button>
            <button type="button" data-set-layout="scrolled">${escapeHtml(t('reader.layoutScrolled'))}</button>
          </div>
        </div>
        <div class="rs-group" id="rs-layout-paginated">
          <div class="rs-label">${escapeHtml(t('reader.columnWidth'))}</div>
          <div class="rs-slider">
            <input type="range" id="rs-column-width" name="readerColumnWidth" min="480" max="920" step="20" aria-label="${escapeHtml(t('reader.columnWidth'))}">
            <span class="rs-val" id="rs-column-width-val">720 px</span>
          </div>
          <label class="rs-check">
            <input type="checkbox" id="rs-full-width" name="readerFullWidth">
            <span>${escapeHtml(t('reader.fullWidth'))}</span>
          </label>
        </div>
        <div class="rs-group" id="rs-layout-dual" hidden>
          <div class="rs-label">${escapeHtml(t('reader.columnGap'))}</div>
          <div class="rs-slider">
            <input type="range" id="rs-column-gap" name="readerColumnGap" min="4" max="16" step="1" aria-label="${escapeHtml(t('reader.columnGap'))}">
            <span class="rs-val" id="rs-column-gap-val">7%</span>
          </div>
          <div class="rs-hint">${escapeHtml(t('reader.columnGapHint'))}</div>
        </div>
        <div class="rs-group" id="rs-layout-scrolled" hidden>
          <div class="rs-label">${escapeHtml(t('reader.maxBlockSize'))}</div>
          <div class="rs-slider">
            <input type="range" id="rs-max-block-size" name="readerMaxBlockSize" min="720" max="2400" step="40" aria-label="${escapeHtml(t('reader.maxBlockSize'))}">
            <span class="rs-val" id="rs-max-block-size-val">1440 px</span>
          </div>
          <div class="rs-hint">${escapeHtml(t('reader.maxBlockSizeHint'))}</div>
        </div>
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.margins'))}</div>
          <div class="rs-sublabel">${escapeHtml(t('reader.pageMargin'))}</div>
          <div class="rs-slider">
            <input type="range" id="rs-page-margin" name="readerPageMargin" min="0" max="72" step="4" aria-label="${escapeHtml(t('reader.pageMargin'))}">
            <span class="rs-val" id="rs-page-margin-val">32 px</span>
          </div>
          <div class="rs-sublabel">${escapeHtml(t('reader.verticalMargin'))}</div>
          <div class="rs-slider">
            <input type="range" id="rs-vertical-margin" name="readerVerticalMargin" min="0" max="96" step="4" aria-label="${escapeHtml(t('reader.verticalMargin'))}">
            <span class="rs-val" id="rs-vertical-margin-val">32 px</span>
          </div>
          <div class="rs-hint">${escapeHtml(t('reader.pageMarginHint'))}</div>
        </div>
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.chromePinned'))}</div>
          <label class="rs-check">
            <input type="checkbox" id="rs-chrome-pinned" name="readerChromePinned">
            <span>${escapeHtml(t('reader.chromePinnedLabel'))}</span>
          </label>
          <div class="rs-hint">${escapeHtml(t('reader.chromePinnedHint'))}</div>
        </div>
      </section>

      <section class="rs-page" data-rs-page="controls" data-rs-title="${escapeHtml(t('reader.rs.controls'))}" hidden>
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.tapZones'))}</div>
          <div class="rs-seg rs-tap-mode-seg">
            <button type="button" data-tap-edit="short" class="is-active">${escapeHtml(t('reader.tapZones.short'))}</button>
            <button type="button" data-tap-edit="long">${escapeHtml(t('reader.tapZones.long'))}</button>
          </div>
          <div class="rs-tap-grid" id="rs-tap-grid" role="group" aria-label="${escapeHtml(t('reader.tapZones'))}"></div>
          <select id="rs-tap-action" class="rs-select" aria-label="${escapeHtml(t('reader.tapZones.action'))}" hidden></select>
          <div class="rs-hint" id="rs-tap-hint">${escapeHtml(t('reader.tapZones.hint'))}</div>
          <button type="button" class="rs-tap-reset" id="rs-tap-reset">${escapeHtml(t('reader.tapZones.reset'))}</button>
        </div>
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.shortcuts'))}</div>
          <div class="rs-hint" id="rs-shortcuts-hint">${escapeHtml(t('reader.shortcuts.hint'))}</div>
          <div class="rs-shortcuts-list" id="rs-shortcuts-list" role="list"></div>
          <button type="button" class="rs-tap-reset" id="rs-shortcuts-reset">${escapeHtml(t('reader.shortcuts.reset'))}</button>
        </div>
      </section>

      <section class="rs-page" data-rs-page="tts" data-rs-title="${escapeHtml(t('reader.rs.tts'))}" hidden>
        <div class="rs-group">
          <div id="rs-tts-mount"></div>
        </div>
      </section>
      ${lite ? '' : `
      <section class="rs-page" data-rs-page="eink" data-rs-title="${escapeHtml(t('reader.rs.eink'))}" hidden>
        <div class="rs-group">
          <div class="rs-label">${escapeHtml(t('reader.einkMode'))}</div>
          <div class="rs-seg">
            <button type="button" data-set-eink-mode="auto">${escapeHtml(t('reader.einkMode.auto'))}</button>
            <button type="button" data-set-eink-mode="on">${escapeHtml(t('reader.einkMode.on'))}</button>
            <button type="button" data-set-eink-mode="off">${escapeHtml(t('reader.einkMode.off'))}</button>
          </div>
          <div class="rs-hint">${escapeHtml(t('reader.einkMode.hint'))}</div>
        </div>
      </section>`}
    </section>
  </div>
</div>

<button type="button" class="finish-cue" id="finish-cue" aria-label="${escapeHtml(t(sample ? 'book.sampleFinished' : 'reader.finish.cueAria'))}" hidden>
  <span class="finish-cue-label">${escapeHtml(t(sample ? 'book.sampleFinished' : 'reader.finish.cueLabel'))}</span>
  <span class="finish-cue-arrow" aria-hidden="true">→</span>
</button>

<div class="finish-overlay" id="finish-overlay" role="dialog" aria-modal="true" aria-labelledby="finish-dialog-title" hidden>
  <div class="finish-backdrop" id="finish-backdrop"></div>
  <div class="finish-card">
    <div class="finish-head">
      <div>
        <div class="finish-kicker">${escapeHtml(t(sample ? 'book.sampleFinished' : 'reader.finish.title'))}</div>
        <h2 class="finish-title" id="finish-dialog-title">${escapeHtml(title)}</h2>
        ${authorLabel ? `<div class="finish-book-title">${escapeHtml(authorLabel)}</div>` : ''}
      </div>
      <button type="button" class="panel-close" id="finish-close-x" aria-label="${escapeHtml(t('reader.finish.close'))}">&times;</button>
    </div>${sample ? `\n    <p class="finish-book-title" style="margin:0 0 16px">${escapeHtml(t('book.sampleEnd'))}</p>` : ''}
    <div class="finish-stats" id="finish-stats" hidden></div>
    ${readerAuth ? `
    <div class="finish-rate-section" id="finish-rate-section">
      <div class="finish-rate-label">${escapeHtml(t('reader.finish.rateLabel'))}</div>
      <div class="finish-stars" id="finish-stars" role="group" aria-label="${escapeHtml(t('reader.finish.rateLabel'))}">
        ${[1, 2, 3, 4, 5].map((n) => `<button type="button" class="finish-star" data-finish-star="${n}" aria-label="${n} / 5" aria-pressed="false">★</button>`).join('')}
      </div>
    </div>` : ''}
    <div class="finish-next" id="finish-next-wrap" hidden>
      <div class="finish-next-kicker">${escapeHtml(t('reader.finish.nextSeries'))}</div>
      <div class="finish-next-meta" id="finish-next-meta"></div>
      <div class="finish-next-title" id="finish-next-title"></div>
      <a class="finish-btn finish-btn-primary" id="finish-next-link" href="#">${escapeHtml(t('reader.finish.readNext'))}</a>
    </div>
    <div class="finish-actions">${sample ? `\n      <a class="finish-btn finish-btn-primary" href="${lite ? '/lite/login' : '/login'}">${escapeHtml(t('nav.login'))}</a>` : ''}
      <button type="button" class="finish-btn" id="finish-close-btn">${escapeHtml(t('reader.finish.backToBook'))}</button>
      <a class="finish-btn" id="finish-to-book-link" href="${backHref}">${escapeHtml(t('reader.finish.toBook'))}</a>
    </div>
  </div>
</div>

<div class="reader-toast" id="reader-toast"></div>

<script src="/book-ref.js?v=${STATIC_ASSET_VERSION}" defer></script>
${liteBoot}
<script${cspNonceAttr()}>window.__READER_BOOK_ID=${JSON.stringify(book.id).replace(/</g, '\\u003c')};window.__READER_BOOK_EXT=${JSON.stringify(ext).replace(/</g, '\\u003c')};window.__READER_SAMPLE=${sample};window.__READER_AUTH=${Boolean(user)};window.__READER_BOOK_SERIES=${JSON.stringify(book.series || '').replace(/</g, '\\u003c')};window.__READER_BOOK_SERIES_DISPLAY=${JSON.stringify(book.seriesDisplay || book.seriesList?.[0]?.displayName || book.series || '').replace(/</g, '\\u003c')}</script>
<script type="module" src="/${readerJsFile}?v=${STATIC_ASSET_VERSION}"></script>
</body>
</html>`;
}
