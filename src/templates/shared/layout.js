import { BATCH_ZIP_MAX } from '../../constants.js';
import { getInProgressBookMap } from '../../inpx.js';
import { effectiveContentLangs } from '../../user-content-langs.js';
import { cspNonceAttr } from '../../middleware/security-headers.js';
import { t, tp, getLocale, clientI18nScriptUrl } from '../../i18n.js';
import { getUiCustomization, getThemeCssVars, coverFallbackToCssVars, manuscriptToCssVars, FONT_FAMILY_WEBFONT, DISPLAY_FONT_WEBFONT, COVER_TITLE_FONTS, bundledLogoUrl, bundledFaviconUrl, bundledFaviconAppleUrl, bundledManifestUrl } from '../../services/ui-customization.js';
import { APP_DOWNLOAD_URL, appDownloadQrSvg } from '../../app-download-qr.js';
import { currentThemeSetPreview } from '../../services/theme-sets.js';
import { csrfTokenForSession } from '../../services/session.js';
import { escapeHtml, csrfHiddenField, renderAlert, renderIndexStatus, renderAdminIndexControls, siteTitleForDisplay, canDownloadInUi, canReadInUi, guestSamplesOnly, coverFallbackPair, getPackageVersion, STATIC_ASSET_VERSION, APP_ASSET_FILE, CSS_ASSET_FILE, ADMIN_JS_ASSET_FILE, ADMIN_CSS_ASSET_FILE, DECOR_ASSET_FILE } from './helpers.js';
import { renderBreadcrumbs, renderSidebarNavigation, renderTopbarSearch, renderChromeAccountTools, renderLangToggle } from './controls.js';
import { resolveHelpSectionForPath } from '../../help/admin-help-schema.js';


export function renderSiteLogoImg(className = 'brand-logo', ui = getUiCustomization()) {
  if (ui.showLogo === false) return '';
  const fallback = bundledLogoUrl();
  const src = ui.logoUrl || fallback;
  return `<img src="${escapeHtml(src)}" alt="" class="${className}" data-img-error="fallback" data-fallback-src="${escapeHtml(fallback)}">`;
}

function renderBrandLogoImg(className = 'brand-logo', ui = getUiCustomization()) {
  return renderSiteLogoImg(className, ui);
}

export function renderFaviconLinks(ui = getUiCustomization()) {
  const icon = ui.faviconUrl || bundledFaviconUrl();
  const apple = ui.faviconAppleUrl || bundledFaviconAppleUrl();
  const appTitle = siteTitleForDisplay();
  return `<link rel="icon" href="${escapeHtml(icon)}" type="image/png">
  <link rel="apple-touch-icon" href="${escapeHtml(apple)}">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="default">
  <meta name="apple-mobile-web-app-title" content="${escapeHtml(appTitle)}">`;
}

/** Login has no app.js: keep its browser-chrome color in step with the boot-selected theme. */
function renderThemeColorSyncScript() {
  return `<script${cspNonceAttr()}>
    (() => {
      const meta = document.querySelector('meta[name="theme-color"]');
      if (!meta) return;
      const apply = () => {
        try {
          const styles = getComputedStyle(document.documentElement);
          const background = (styles.getPropertyValue('--bg-side') || styles.getPropertyValue('--bg')).trim();
          if (/^#[0-9a-f]{3,6}$/i.test(background)) meta.setAttribute('content', background);
        } catch { /* keep the static color */ }
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
      else apply();
      new MutationObserver(apply).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    })();
  </script>`;
}

/**
 * Delegated DOM handlers for declarative attributes (replaces inline on* handlers so CSP
 * can drop 'unsafe-inline' from script-src). Placed in <head> so capture-phase image
 * load/error listeners are active before any <img> renders.
 */
export function renderInlineDomBootScript() {
  return `<script${cspNonceAttr()}>!function(){function markLoaded(){var imgs=document.querySelectorAll('img[data-img-loaded-class]');for(var i=0;i<imgs.length;i++){var el=imgs[i];if(el.complete&&el.naturalWidth>0)el.classList.add(el.dataset.imgLoadedClass);}}document.addEventListener('error',function(e){var el=e.target;if(!el||el.tagName!=='IMG')return;var m=el.dataset&&el.dataset.imgError;if(!m)return;if(m==='remove'){el.remove();return;}if(m==='hide'){el.style.display='none';return;}if(m==='remove-parent-fallback'){var p=el.parentElement;el.remove();if(p)p.classList.add('is-fallback');return;}if(m==='fallback'||m==='fallback-parent'){if(el.dataset.fallback!=='1'&&el.dataset.fallbackSrc){el.dataset.fallback='1';el.src=el.dataset.fallbackSrc;}else if(m==='fallback-parent'&&el.parentElement){el.parentElement.style.display='none';}else{el.style.display='none';}}},true);document.addEventListener('load',function(e){var el=e.target;if(el&&el.tagName==='IMG'&&el.dataset&&el.dataset.imgLoadedClass){el.classList.add(el.dataset.imgLoadedClass);}},true);if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',markLoaded,{once:true});else markLoaded();document.addEventListener('change',function(e){var el=e.target;if(!el||!el.dataset)return;if(el.dataset.autoSubmit==='1'&&el.form){el.form.submit();return;}if(el.dataset.fileToTextarea&&el.form){var f=el.files&&el.files[0],ta=el.form.elements[el.dataset.fileToTextarea];if(f&&ta)f.text().then(function(s){ta.value=s;});}});document.addEventListener('click',function(e){var back=e.target&&e.target.closest&&e.target.closest('[data-history-back]');if(back){e.preventDefault();if(window.history.length>1){window.history.back();}else{var h=back.getAttribute('href');if(h)window.location.href=h;}return;}var tog=e.target&&e.target.closest&&e.target.closest('[data-toggle-parent-open]');if(tog&&!e.target.closest('input,button,a,label,select,textarea')){var p=tog.parentElement;if(p)p.dataset.open=p.dataset.open==='1'?'':'1';}});}()</script>`;
}

function renderWebFontLinks(ui = getUiCustomization()) {
  const families = [];
  const activeWebfont = FONT_FAMILY_WEBFONT[ui.fontFamily];
  if (activeWebfont) {
    families.push(activeWebfont);
  }
  if (DISPLAY_FONT_WEBFONT && !families.includes(DISPLAY_FONT_WEBFONT)) {
    families.push(DISPLAY_FONT_WEBFONT);
  }
  const coverWebfont = COVER_TITLE_FONTS[ui.coverTitleFont]?.webfont;
  if (coverWebfont && !families.includes(coverWebfont)) families.push(coverWebfont);
  const manuscriptWebfont = COVER_TITLE_FONTS[ui.manuscriptFont]?.webfont;
  if (manuscriptWebfont && !families.includes(manuscriptWebfont)) families.push(manuscriptWebfont);
  return families.map((f) => `<link href="/fonts/${f}.css?v=${STATIC_ASSET_VERSION}" rel="stylesheet">`).join('\n  ');
}

function renderUiFontFaceStyle(ui = getUiCustomization()) {
  if (ui.fontFamily !== 'custom' || !ui.customFontUrl || !ui.customFontFormat) return '';
  const name = String(ui.customFontName || 'Custom Font').replace(/["\\]/g, '').trim().slice(0, 64) || 'Custom Font';
  return `<style>@font-face{font-family:'${name}';src:url('${ui.customFontUrl}') format('${ui.customFontFormat}');font-display:swap;font-weight:400;font-style:normal;}</style>`;
}

function renderUiCustomizationStyle(ui = getUiCustomization()) {
  const vars = [...getThemeCssVars(), ...coverFallbackToCssVars(ui), ...manuscriptToCssVars(ui)];
  if (!vars.length) return '';
  return `<style>:root{${vars.join(';')}}</style>`;
}

function uiHtmlRootAttrs(ui = getUiCustomization()) {
  let attrs = '';
  if (ui.hasCustomThemeColors) attrs += ' data-ui-theme="1"';
  if (ui.usesPanelGlass) {
    attrs += ' data-ui-sliders="1"';
  }
  if (ui.hasBackground) attrs += ' data-ui-bg="1"';
  if (ui.hasHeader) {
    attrs += ' data-ui-header="1"';
    attrs += ` data-ui-header-fit="${ui.headerSize === 'cover' ? 'cover' : 'contain'}"`;
  }
  if (ui.showLogo === false) attrs += ' data-ui-logo="0"';
  if (ui.manuscriptWash === false) attrs += ' data-ui-manuscript="0"';
  if (ui.book3d === false) attrs += ' data-ui-book3d="0"';
  if (ui.pageTransitions === false) attrs += ' data-ui-transitions="0"';
  /* space-separated, so CSS can test each effect with [data-ui-decor~="…"] */
  if (ui.decor) attrs += ` data-ui-decor="${escapeHtml(String(ui.decor).split(',').join(' '))}"`;
  if (ui.coverDim === false) attrs += ' data-ui-cover-dim="0"';
  if (ui.hasCustomThemeShape) attrs += ' data-ui-shape="1"';
  if (ui.hasCustomThemeTypography) attrs += ' data-ui-typography="1"';
  const coverPair = coverFallbackPair(ui);
  attrs += ` data-cover-fallback="${escapeHtml(coverPair.dark)}" data-cover-fallback-light="${escapeHtml(coverPair.light)}"`;
  return attrs;
}

function renderThemeBootScript() {
  return `<script${cspNonceAttr()}>
    (() => {
      /* Login and the library share the same preference, including changes in other tabs. */
      const key = 'theme-preference';
      const root = document.documentElement;
      const light = window.matchMedia?.('(prefers-color-scheme: light)');
      const applyTheme = () => {
        const pref = root.dataset.themePreference;
        const theme = pref === 'system' ? (light?.matches ? 'light' : 'dark') : pref;
        if (root.dataset.theme !== theme) root.dataset.theme = theme;
      };
      const syncTheme = () => {
        let saved;
        try { saved = localStorage.getItem(key); } catch { /* storage disabled */ }
        root.dataset.themePreference = saved === 'light' || saved === 'dark' ? saved : 'system';
        applyTheme();
      };
      window.inpxSetTheme = (pref) => {
        if (!['light', 'dark', 'system'].includes(pref)) return;
        try {
          if (pref === 'system') localStorage.removeItem(key);
          else localStorage.setItem(key, pref);
        } catch { /* keep the choice for this page */ }
        root.dataset.themePreference = pref;
        applyTheme();
      };
      syncTheme();
      if (light?.addEventListener) light.addEventListener('change', applyTheme);
      else light?.addListener?.(applyTheme);
      window.addEventListener('storage', (event) => {
        if (event.key === key || event.key === null) syncTheme();
      });
      window.addEventListener('pageshow', (event) => { if (event.persisted) syncTheme(); });
      document.addEventListener('visibilitychange', () => { if (!document.hidden) applyTheme(); });
      /* Page transitions (CSS @view-transition, Chrome 126+): a cover flies from its card to the book page
         and back. Must be registered before the first render (pagereveal), hence here in <head>. Off with
         the admin switch (data-ui-transitions="0"), in E-Ink mode and with reduced motion (CSS). */
      const vtOff = () => document.documentElement.dataset.uiTransitions === '0' || document.documentElement.dataset.eink === '1';
      const pathOf = (url) => { try { return new URL(url, location.href).pathname; } catch { return ''; } };
      const coverFor = (path) => [...document.querySelectorAll('a.cover[href]')].find((a) => pathOf(a.href) === path);
      const clearNames = () => document.querySelectorAll('a.cover[style*="view-transition-name"]').forEach((a) => { a.style.viewTransitionName = ''; });
      window.addEventListener('pageswap', (e) => {
        if (!e.viewTransition) return;
        if (vtOff()) { e.viewTransition.skipTransition(); return; }
        clearNames();
        const to = pathOf(e.activation && e.activation.entry ? e.activation.entry.url : '');
        if (to.startsWith('/book/') && !location.pathname.startsWith('/book/')) {
          const a = coverFor(to);
          if (a) a.style.viewTransitionName = 'book-cover';
        }
      });
      window.addEventListener('pagereveal', (e) => {
        if (!e.viewTransition) return;
        if (vtOff()) { e.viewTransition.skipTransition(); return; }
        clearNames();
        const nav = window.navigation;
        const from = pathOf(nav && nav.activation && nav.activation.from ? nav.activation.from.url : '');
        if (from.startsWith('/book/') && !location.pathname.startsWith('/book/')) {
          const a = coverFor(from);
          if (a) {
            a.style.viewTransitionName = 'book-cover';
            e.viewTransition.finished.finally(() => { a.style.viewTransitionName = ''; });
          }
        }
      });
    })();
  </script>`;
}

/** Личные разделы («Моя библиотека»): пункты сайдбара и активность хаба в нижней навигации. */
const MY_LIBRARY_PATHS = [
  '/library/my', '/library/continue', '/library/want', '/library/following', '/library/rated', '/favorites', '/shelves',
  '/library/read', '/library/bookmarks', '/library/notes'
];

function renderBottomNav({ user = null, currentPath = '', isAdmin = false } = {}) {
  if (isAdmin) return '';
  const path = String(currentPath || '');
  const isAuthed = Boolean(user);
  const item = (href, label, active) =>
    `<a class="bottom-nav-item${active ? ' is-active' : ''}" href="${escapeHtml(href)}"><span>${escapeHtml(label)}</span></a>`;
  const homeActive = path === '/' || path === '';
  const catalogActive = path.startsWith('/catalog');
  const myActive = MY_LIBRARY_PATHS.some((p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}?`));
  const loginActive = path.startsWith('/login');
  return `
    <nav class="bottom-nav" aria-label="${escapeHtml(t('aria.sidebar'))}" data-bottom-nav>
      ${item('/', t('nav.bottomHome'), homeActive)}
      ${item('/catalog', t('nav.bottomCatalog'), catalogActive)}
      ${isAuthed
      ? item('/library/my', t('nav.bottomMyLibrary'), myActive) // the profile is the user chip in the top bar
      : item('/login', t('nav.bottomLogin'), loginActive)}
    </nav>`;
}

function renderLoginLogoBlock(ui = getUiCustomization()) {
  if (ui.showLogo === false || !ui.showLogoOnLogin) return '';
  const fallback = bundledLogoUrl();
  const src = ui.logoUrl || fallback;
  return `<div class="login-brand-logo"><img src="${escapeHtml(src)}" alt="" class="login-logo-img" data-img-error="fallback-parent" data-fallback-src="${escapeHtml(fallback)}"></div>`;
}

/** Sidebar QR: phone camera opens the Android app download page. */
function renderAppDownloadWidget() {
  const url = escapeHtml(APP_DOWNLOAD_URL);
  return `
    <div class="sidebar-app-download">
      <button type="button" class="sidebar-app-download-btn" data-app-download-open data-app-download-url="${url}" aria-label="${escapeHtml(t('profile.appDownload.label'))}: ${escapeHtml(t('profile.appDownload.sidebarAria'))}" title="${escapeHtml(t('profile.appDownload.title'))}">
        <span class="sidebar-app-download-qr" data-app-download-qr aria-hidden="true">${appDownloadQrSvg()}</span>
        <span class="sidebar-app-download-label">${escapeHtml(t('profile.appDownload.label'))}</span>
      </button>
    </div>`;
}

/**
 * Profile QR for one-time app sign-in (filled by public/app.js).
 */
export function renderAppPairWidget({ autoload = true } = {}) {
  return `
    <div class="app-pair-panel" data-app-pair-root data-app-pair-variant="panel" data-app-pair-autoload="${autoload ? 1 : 0}">
      <strong>${escapeHtml(t('profile.appPair.title'))}</strong>
      <p class="muted app-pair-hint">${escapeHtml(t('profile.appPair.hint'))}</p>
      <p class="app-pair-app-link"><a href="${escapeHtml(APP_DOWNLOAD_URL)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('profile.appPair.appLink'))}</a></p>
      <div class="app-pair-body">
        <div class="app-pair-qr-wrap" data-app-pair-qr aria-hidden="true"></div>
        <div class="app-pair-meta">
          <div class="app-pair-meta-row"><span class="muted">${escapeHtml(t('profile.appPair.serverUrl'))}</span> <code data-app-pair-url></code></div>
          <div class="app-pair-meta-row"><span class="muted">${escapeHtml(t('profile.appPair.username'))}</span> <code data-app-pair-user></code></div>
          <p class="muted app-pair-expires" data-app-pair-expires></p>
          <p class="app-pair-error" data-app-pair-error hidden></p>
          <div class="actions">
            <button type="button" class="button" data-app-pair-refresh>${escapeHtml(t('profile.appPair.refresh'))}</button>
          </div>
        </div>
      </div>
    </div>`;
}

function renderUserSidebar({
  query = '',
  field = 'all',
  stats,
  user = null,
  currentPath = '/',
  canAccessAdmin = false,
  csrfToken = '',
  ui = getUiCustomization()
}) {
  const qr = ui.showAppDownload === false ? '' : renderAppDownloadWidget();
  const project = ui.showProjectLogo ? `
    <a class="sidebar-app-download-btn" href="https://habsaec.github.io/inpx-library-server/${getLocale() === 'ru' ? 'ru/' : ''}" target="_blank" rel="noopener noreferrer" title="INPX Library Server · ${escapeHtml(t('common.newTab'))}">
      <img src="/project-logo.webp" width="57" height="70" alt="INPX Library Server">
      <span class="sidebar-app-download-label">${escapeHtml(t('nav.projectSite'))}</span>
    </a>` : '';
  const sidebarFooter = qr || project ? `<div class="sidebar-footer">${qr}${project}</div>` : '';
  return `
    <aside class="sidebar sidebar-user" aria-label="${escapeHtml(t('aria.sidebar'))}">
      <div class="sidebar-user-scroll">
        <div class="brand">
          <a href="/" class="brand-home-link" title="${escapeHtml(t('nav.home'))}">
            ${renderBrandLogoImg('brand-logo', ui)}
            <span class="brand-title">${escapeHtml(siteTitleForDisplay())}</span>
          </a>
        </div>
        ${renderSidebarNavigation(user, currentPath, stats)}
        ${renderChromeAccountTools({
    isAdmin: false,
    canAccessAdmin,
    isAuthenticated: Boolean(user),
    userLabel: user?.username || '',
    csrfToken,
    className: 'sidebar-tools'
  })}
      </div>
      ${sidebarFooter}
    </aside>
    <div class="sidebar-overlay" data-sidebar-overlay></div>`;
}

function renderAdminSidebar(currentPath = '/admin', { user = null, csrfToken = '', ui = getUiCustomization() } = {}) {
  const ver = getPackageVersion();
  const link = (href, label, exact = false) => {
    const active = exact ? currentPath === href : currentPath === href || currentPath.startsWith(`${href}/`);
    return `<a class="${active ? 'active' : ''}" href="${href}">${label}</a>`;
  };
  return `
    <aside class="sidebar sidebar-admin" aria-label="${escapeHtml(t('aria.sidebarAdmin'))}">
      <div class="sidebar-admin-scroll">
        <div class="brand">
          <a href="/" class="brand-home-link" title="${escapeHtml(t('nav.library'))}">
            ${renderBrandLogoImg('brand-logo', ui)}
            <span class="brand-title">${escapeHtml(siteTitleForDisplay())}</span>
          </a>
          <p class="admin-sidebar-badge">${escapeHtml(t('admin.badge'))}</p>
        </div>
        <div class="sidenav-links">
          ${link('/admin', t('admin.nav.dashboard'), true)}
          ${link('/admin/sources', t('admin.nav.sources'))}
          ${link('/admin/duplicates', t('admin.nav.duplicates'))}
          ${link('/admin/content', t('admin.nav.content'))}
          ${link('/admin/conversion', t('admin.nav.conversion'))}
          <div class="sidenav-group-label">${escapeHtml(t('admin.nav.groupAccess'))}</div>
          ${link('/admin/users', t('admin.nav.users'))}
          ${link('/admin/smtp', t('admin.nav.smtp'))}
          ${link('/admin/telegram', t('admin.nav.telegram'))}
          <div class="sidenav-group-label">${escapeHtml(t('admin.nav.groupSite'))}</div>
          ${link('/admin/appearance', t('admin.nav.appearance'))}
          <div class="sidenav-group-label">${escapeHtml(t('admin.nav.groupSystem'))}</div>
          ${link('/admin/events', t('admin.nav.events'))}
          ${link('/admin/update', t('admin.nav.backup'))}
          ${link('/admin/setup', `<svg class="sidenav-link-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 5l2 2 4-4M3 13l2 2 4-4M12 5h9M12 13h9M3 21h18"/></svg><span>${escapeHtml(t('admin.nav.setup'))}</span>`)}
          ${link('/admin/help', `<svg class="sidenav-link-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.4 9.5a2.7 2.7 0 0 1 5.2 1c0 1.8-2.6 2.2-2.6 3.7"/><circle cx="12" cy="17.2" r="0.8" fill="currentColor" stroke="none"/></svg><span>${escapeHtml(t('admin.nav.help'))}</span>`)}
        </div>
      </div>
      <div class="admin-sidebar-footer">
        ${renderChromeAccountTools({
    isAdmin: true,
    canAccessAdmin: true,
    isAuthenticated: Boolean(user),
    userLabel: user?.username || '',
    csrfToken,
    className: 'sidebar-tools'
  })}
        <a href="https://github.com/Habsaec/inpx-library-server/releases" target="_blank" rel="noopener" class="admin-sidebar-version" data-operations-field="appVersion" style="text-decoration:none;color:inherit">v${escapeHtml(ver)}</a>
      </div>
    </aside>
    <div class="sidebar-overlay" data-sidebar-overlay></div>`;
}

/* Started books → percent; app.js adds the bar to cards, list rows and the book page. */
function renderReadProgressJson(user, isAdmin) {
  if (!user?.username || isAdmin) return '';
  let map = {};
  try {
    map = getInProgressBookMap(user.username);
  } catch {
    return '';
  }
  return Object.keys(map).length
    ? `<script type="application/json" id="ui-read-progress">${JSON.stringify(map).replace(/</g, '\\u003c')}</script>`
    : '';
}

/**
 * Admin previewing a theme set (cookie, Admin → Appearance → Наборы → «Посмотреть»): a bar on top of
 * every page with «Активировать сейчас» (show it to everyone) and «Закрыть». Only the admin sees the set.
 */
function renderThemeSetPreviewBanner(user, csrfToken = '') {
  const set = currentThemeSetPreview();
  if (!set) return '';
  const token = csrfToken || csrfTokenForSession(user.username, user.sessionGen || 0);
  return `<div class="theme-set-preview-bar" role="status">
    <span class="theme-set-preview-bar-text">${escapeHtml(tp('admin.ui.sets.previewBanner', { name: set.name }))}</span>
    <span class="theme-set-preview-bar-actions">
      <form method="post" action="/admin/settings/ui/sets/${escapeHtml(set.id)}/activate" data-confirm="${escapeHtml(t('admin.ui.sets.confirmActivate'))}">
        ${csrfHiddenField(token)}
        <button type="submit" class="button button-primary">${escapeHtml(t('admin.ui.sets.activate'))}</button>
      </form>
      <a class="button" href="/admin/settings/ui/sets/preview-stop">${escapeHtml(t('admin.ui.sets.previewClose'))}</a>
    </span>
  </div>`;
}

function renderSiteHeaderBanner(ui) {
  const light = ui.headerVariants.light || ui.headerUrl;
  const dark = ui.headerVariants.dark || ui.headerUrl;
  if (light === dark) {
    const img = `<img src="${escapeHtml(light)}" alt="" loading="eager" decoding="async" fetchpriority="high">`;
    /* Bundled banner ships responsive WebP and an optimized PNG fallback; uploaded headers are WebP already. */
    const hasPicture = Boolean(ui.headerBundledSrcset && light === ui.headerUrl);
    const picture = hasPicture
      ? `<picture><source srcset="${escapeHtml(ui.headerBundledSrcset)}" sizes="(min-width: 1000px) 1240px, 100vw" type="image/webp">${img}</picture>`
      : img;
    return `<div class="site-header-banner${hasPicture ? ' site-header-banner--picture' : ''}" aria-hidden="true">${picture}</div>`;
  }
  const images = [[light, 'light'], [dark, 'dark']].filter(([url]) => url).map(([url, theme]) =>
    `<img src="${escapeHtml(url)}" data-header-theme="${theme}" alt="" loading="eager" decoding="async" fetchpriority="high">`).join('');
  return `<div class="site-header-banner" aria-hidden="true">${images}</div>`;
}

function renderSpeculationRulesScript(isAdmin) {
  if (isAdmin) return '';
  const rules = {
    prefetch: [
      {
        where: {
          and: [
            {
              or: [
                { href_matches: '/book/*' },
                { href_matches: '/facet/*' },
                { href_matches: '/catalog*' },
                { href_matches: '/authors*' },
                { href_matches: '/series*' },
                { href_matches: '/shelves/*' }
              ]
            },
            { not: { href_matches: '/logout*' } },
            { not: { href_matches: '/set-lang*' } },
            { not: { href_matches: '/download/*' } },
            { not: { href_matches: '/read/*' } },
            { not: { href_matches: '/admin/*' } },
            { not: { href_matches: '/api/*' } },
            { not: { selector_matches: '[rel~="nofollow"], [data-no-prefetch], [download]' } }
          ]
        },
        eagerness: 'moderate'
      }
    ]
  };
  return `<script type="speculationrules"${cspNonceAttr()}>${JSON.stringify(rules)}</script>`;
}

export function pageShell({ title, content, user, query = '', field = 'all', stats, flash = '', indexStatus, breadcrumbs = [], mode = 'user', currentPath = '', csrfToken = '', readBookIds = null }) {
  const isAdmin = mode === 'admin';
  const isAuthenticated = Boolean(user);
  const canAccessAdmin = user?.role === 'admin';
  const userLabel = user?.username || '';
  const htmlLang = getLocale() === 'en' ? 'en' : 'ru';
  const siteDisplay = siteTitleForDisplay();
  const pageUi = getUiCustomization();
  const topbarLogo = renderBrandLogoImg('topbar-brand-logo', pageUi);
  const adminHelpSection = isAdmin ? resolveHelpSectionForPath(currentPath) : null;
  const adminHelpTitle = adminHelpSection ? escapeHtml(t('admin.nav.helpButtonTitle') + ' ' + t('common.newTab')) : '';
  const adminHelpButton = adminHelpSection
    ? `<a class="topbar-help-btn" href="/admin/help?section=${encodeURIComponent(adminHelpSection)}" target="_blank" rel="noopener noreferrer" title="${adminHelpTitle}" aria-label="${adminHelpTitle}"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.4 9.5a2.7 2.7 0 0 1 5.2 1c0 1.8-2.6 2.2-2.6 3.7"/><circle cx="12" cy="17.2" r="0.8" fill="currentColor" stroke="none"/></svg></a>`
    : '';
  const bodyClasses = ['has-shell'];
  if (!isAdmin) bodyClasses.push('has-bottom-nav');
  if (/\b(?:catalog-page-intro|book-detail-shell)\b/.test(String(content || ''))) bodyClasses.push('has-compact-header');
  return `<!doctype html>
<html lang="${htmlLang}"${uiHtmlRootAttrs(pageUi)}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  ${csrfToken ? `<meta name="csrf-token" content="${escapeHtml(csrfToken)}">` : ''}
  <title>${title !== siteDisplay ? escapeHtml(siteDisplay) + ' \u2014 ' + escapeHtml(title) : escapeHtml(title)}</title>
  ${renderThemeBootScript()}
  ${renderInlineDomBootScript()}
  ${renderFaviconLinks(pageUi)}
  <link rel="manifest" href="${escapeHtml(bundledManifestUrl())}">
  <meta name="theme-color" content="#1a1a2e">
  ${renderWebFontLinks(pageUi)}
  ${renderUiFontFaceStyle(pageUi)}
  <link rel="stylesheet" href="/${CSS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}">
  ${isAdmin ? `<link rel="stylesheet" href="/${ADMIN_CSS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}">` : ''}
  ${renderUiCustomizationStyle(pageUi)}
  <style>
    .spinner{display:block;width:36px;height:36px;border:4px solid rgba(255,255,255,.15);border-top-color:var(--accent-hover,#a1671b);border-radius:50%;animation:spin .7s linear infinite;}
    html[data-theme="light"] .spinner{border-color:rgba(0,0,0,.12);border-top-color:var(--accent-hover,#a1671b);}
    @keyframes spin{to{transform:rotate(360deg);}}
    .nav-progress{position:fixed;top:0;left:0;height:3px;width:0;background:var(--accent-hover,#a1671b);z-index:99999;opacity:0;pointer-events:none;transition:opacity .15s;}
    .nav-progress.active{opacity:1;animation:nav-grow 12s cubic-bezier(.08,.4,.2,1) forwards;}
    @keyframes nav-grow{0%{width:0}15%{width:35%}40%{width:65%}65%{width:82%}100%{width:97%}}
  </style>
</head>
<body class="${bodyClasses.join(' ')}" data-download-allowed="${canDownloadInUi(user) ? '1' : '0'}" data-read-allowed="${canReadInUi(user) ? '1' : '0'}" data-samples-only="${guestSamplesOnly(user) ? '1' : '0'}" data-batch-zip-max="${BATCH_ZIP_MAX}">
<div class="ui-decor" aria-hidden="true"></div>
  <div class="nav-progress" id="nav-progress"></div>
  <script${cspNonceAttr()}>!function(){var b=document.getElementById('nav-progress');if(!b)return;function done(){b.classList.remove('active')}done();window.addEventListener('pageshow',done);window.addEventListener('popstate',done);document.addEventListener('click',function(e){var a=e.target.closest('a[href]');if(!a)return;var h=a.getAttribute('href');if(!h||h.charAt(0)==='#'||a.target==='_blank'||e.ctrlKey||e.metaKey||e.shiftKey)return;b.classList.add('active')});document.addEventListener('submit',function(){b.classList.add('active')})}()</script>
  <script src="${clientI18nScriptUrl()}" defer></script>
  ${readBookIds && readBookIds.size ? `<script type="application/json" id="ui-read-ids">${JSON.stringify([...readBookIds]).replace(/</g, '\\u003c')}</script>` : ''}
  ${renderReadProgressJson(user, isAdmin)}
  <a class="skip-to-content" href="#main-content">${escapeHtml(t('skipToContent'))}</a>
  <div class="shell${isAdmin ? ' shell--admin' : ''}">
    ${isAdmin
      ? renderAdminSidebar(currentPath, { user, csrfToken, ui: pageUi })
      : renderUserSidebar({ query, field, stats, user, currentPath, canAccessAdmin, csrfToken, ui: pageUi })}
    <div class="main-wrap">
      ${!isAdmin && pageUi.hasHeader ? renderSiteHeaderBanner(pageUi) : ''}
      <header class="topbar ${isAdmin ? 'topbar-admin' : ''}" data-topbar>
        <button class="sidebar-toggle" type="button" aria-label="${escapeHtml(t('sidebarOpen'))}" data-sidebar-toggle aria-expanded="false">☰</button>
        ${topbarLogo ? `<a href="${isAdmin ? '/admin' : '/'}" class="topbar-brand" title="${escapeHtml(isAdmin ? t('nav.library') : t('nav.home'))}" aria-label="${escapeHtml(isAdmin ? t('nav.library') : t('nav.home'))}">
          ${topbarLogo}
        </a>` : ''}
        ${isAdmin && title ? `<h1 class="topbar-page-title">${escapeHtml(title)}</h1>` : ''}
        ${!isAdmin ? `<div class="topbar-main">${renderTopbarSearch(query, field)}</div>` : ''}
        <div class="topbar-right">
          ${adminHelpButton}
          ${!isAdmin ? `<button type="button" class="topbar-search-toggle" data-topbar-search-toggle aria-label="${escapeHtml(t('topbar.searchToggle'))}" aria-expanded="false" aria-controls="global-search-input" title="${escapeHtml(t('topbar.searchToggle'))}">⌕</button>` : ''}
          ${isAuthenticated && userLabel ? `<a class="topbar-user-chip${String(currentPath || '').startsWith('/profile') ? ' is-active' : ''}" href="/profile"${String(currentPath || '').startsWith('/profile') ? ' aria-current="page"' : ''} title="${escapeHtml(userLabel)}" aria-label="${escapeHtml(`${Array.from(String(userLabel))[0]?.toUpperCase() || '?'} ${userLabel}`)}"><span class="topbar-user-initial" aria-hidden="true">${escapeHtml(Array.from(String(userLabel))[0]?.toUpperCase() || '?')}</span> <span class="topbar-user-name">${escapeHtml(userLabel)}</span></a>` : ''}
          ${renderChromeAccountTools({
        isAdmin,
        canAccessAdmin,
        isAuthenticated,
        userLabel,
        csrfToken,
        className: 'topbar-desktop-tools'
      })}
        </div>
      </header>
    ${isAdmin ? renderAdminIndexControls(indexStatus) : renderIndexStatus(indexStatus, stats)}
    ${flash ? renderAlert('success', flash) : ''}
    ${renderBreadcrumbs(breadcrumbs)}
    <div class="layout">
      <main id="main-content" class="panel${isAdmin ? ' panel--admin' : ''}">${canAccessAdmin ? renderThemeSetPreviewBanner(user, csrfToken) : ''}${content}</main>
    </div>
    </div>
  </div>
  ${!isAdmin ? renderBottomNav({ user, currentPath, isAdmin }) : ''}
  <button class="scroll-to-top" type="button" data-scroll-top aria-label="${escapeHtml(t('scrollTop'))}">↑</button>
  <script src="/book-ref.js?v=${STATIC_ASSET_VERSION}" defer></script>
  <script src="/${APP_ASSET_FILE}?v=${STATIC_ASSET_VERSION}" defer></script>
  ${isAdmin ? `<script src="/${ADMIN_JS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}" defer></script>` : ''}
  ${pageUi.decor || isAdmin ? `<script src="/${DECOR_ASSET_FILE}?v=${STATIC_ASSET_VERSION}" defer></script>` : ''}
  <script${cspNonceAttr()}>
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  </script>
  ${renderSpeculationRulesScript(isAdmin)}
</body>
</html>`;
}

export function renderMaintenance({ user, stats, csrfToken = '' }) {
  const content = `
    <div class="empty-state" style="min-height:50vh;display:flex;flex-direction:column;align-items:center;justify-content:center">
      <div class="spinner" style="margin-bottom:24px"></div>
      <strong style="font-size:20px">${escapeHtml(t('maintenance.title'))}</strong>
      <span class="muted" style="margin-top:8px;max-width:440px;text-align:center">${escapeHtml(t('maintenance.text'))}</span>
    </div>
    <script${cspNonceAttr()}>setTimeout(function(){location.reload()},10000)</script>`;
  return pageShell({
    title: t('maintenance.title'),
    content,
    user,
    stats,
    csrfToken,
    currentPath: '/'
  });
}

export function renderLoginScreen({
  title,
  subtitle,
  action,
  error = '',
  successMessage = '',
  extraHtml = '',
  beforeFormHtml = '',
  hideForm = false,
  submitLabel,
  passwordAutocomplete = 'current-password',
  captchaHtml = '',
  headExtra = '',
  hidePasswordField = false,
  hideUsernameField = false,
  usernameLabel,
  usernameName = 'username',
  usernameType = 'text',
  usernameAutocomplete = 'username',
  hiddenFieldsHtml = '',
  extraFieldsHtml = '',
  confirmPasswordField = false,
  passwordLabel
}) {
  const submit = submitLabel || t('login.submit');
  const userLabel = usernameLabel || t('login.username');
  const passLabel = passwordLabel || t('login.password');
  const htmlLang = getLocale() === 'en' ? 'en' : 'ru';
  const siteDisplay = siteTitleForDisplay();
  const pageUi = getUiCustomization();
  const userFieldId = usernameName === 'username' ? 'username' : 'login-field-user';
  const formFields = hideForm ? '' : `<div class="vertical-form">
        ${hideUsernameField ? '' : `<div>
          <label for="${userFieldId}">${escapeHtml(userLabel)}</label>
          <input id="${userFieldId}" name="${escapeHtml(usernameName)}" type="${escapeHtml(usernameType)}" autocomplete="${escapeHtml(usernameAutocomplete)}">
        </div>`}
        ${hidePasswordField ? '' : `<div>
          <label for="password">${escapeHtml(passLabel)}</label>
          ${renderPasswordInput('password', passwordAutocomplete)}
        </div>`}
        ${confirmPasswordField ? `<div>
          <label for="confirmPassword">${escapeHtml(t('passwordReset.confirmPassword'))}</label>
          ${renderPasswordInput('confirmPassword', 'new-password')}
        </div>` : ''}
        ${extraFieldsHtml}
        ${hiddenFieldsHtml}
        ${captchaHtml}
        <button type="submit" class="button-primary">${escapeHtml(submit)}</button>
      </div>`;
  return `<!doctype html>
<html lang="${htmlLang}"${uiHtmlRootAttrs(pageUi)}>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${escapeHtml(siteDisplay)} \u2014 ${escapeHtml(title)}</title>
  ${renderThemeBootScript()}
  ${renderInlineDomBootScript()}
  ${renderFaviconLinks(pageUi)}
  <link rel="manifest" href="${escapeHtml(bundledManifestUrl())}">
  <meta name="theme-color" content="#1a1a2e">
  ${renderWebFontLinks(pageUi)}
  ${renderUiFontFaceStyle(pageUi)}
  <link rel="stylesheet" href="/${CSS_ASSET_FILE}?v=${STATIC_ASSET_VERSION}">
  ${renderUiCustomizationStyle(pageUi)}
  <style>
    .spinner{display:block;width:36px;height:36px;border:4px solid rgba(255,255,255,.15);border-top-color:var(--accent-hover,#a1671b);border-radius:50%;animation:spin .7s linear infinite;}
    html[data-theme="light"] .spinner{border-color:rgba(0,0,0,.12);border-top-color:var(--accent-hover,#a1671b);}
    @keyframes spin{to{transform:rotate(360deg);}}
  </style>
  ${renderThemeColorSyncScript()}
  ${headExtra}
</head>
<body>
  <main class="login-shell">
    <${hideForm ? 'div' : 'form'} class="login-card"${hideForm ? '' : ` method="post" action="${action}"`}>
      ${renderLoginLogoBlock(pageUi)}
      <div class="brand" style="margin-bottom:20px;">
        <h1>${escapeHtml(title)}</h1>
        <p>${escapeHtml(subtitle)}</p>
      </div>
      ${error ? renderAlert('error', error) : ''}
      ${successMessage ? renderAlert('success', successMessage) : ''}
      ${beforeFormHtml}
      ${formFields}
      ${extraHtml}
      <div class="login-lang">
        ${renderLangToggle()}
      </div>
    </${hideForm ? 'div' : 'form'}>
  </main>
  ${formFields && (!hidePasswordField || confirmPasswordField) ? renderPasswordToggleScript() : ''}
  <script${cspNonceAttr()}>
    (function () {
      var root = document.documentElement;
      if (root.dataset.eink === '1' || root.dataset.uiManuscript === '0') return;
      var host = document.querySelector('.login-shell');
      if (!host || host.querySelector('.magic-manuscript')) return;
      var raw = getComputedStyle(root).getPropertyValue('--magic-manuscript').trim();
      var text = raw.length >= 2 && (raw.charAt(0) === '"' || raw.charAt(0) === "'") && raw.charAt(raw.length - 1) === raw.charAt(0) ? raw.slice(1, -1) : raw;
      text = text.replace(/\\\\([0-9a-fA-F]{1,6})\\s?/g, function (_, hex) { return String.fromCodePoint(parseInt(hex, 16)); });
      if (!text) return;
      var el = document.createElement('p');
      el.className = 'magic-manuscript';
      el.setAttribute('aria-hidden', 'true');
      el.dataset.passage = text;
      el.textContent = text;
      host.prepend(el);
      var paint = function () {
        if (!el.dataset.passage || el.clientHeight < 8) return;
        var style = getComputedStyle(el);
        var fontSize = parseFloat(style.fontSize) || 21;
        var lineHeight = parseFloat(style.lineHeight) || fontSize * 1.7;
        var cols = Math.max(1, parseInt(style.columnCount, 10) || 1);
        var lines = Math.ceil(el.clientHeight / lineHeight) + 2;
        var chars = Math.max(16, Math.floor((el.clientWidth / cols) / (fontSize * 0.42)));
        var copies = Math.min(16, Math.max(1, Math.ceil((lines * chars * cols) / text.length)));
        el.textContent = copies === 1 ? text : new Array(copies).fill(text).join(' ');
      };
      requestAnimationFrame(paint);
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(paint);
    })();
  </script>
</body>
</html>`;
}

function renderPasswordToggleScript() {
  return `<script${cspNonceAttr()}>document.querySelectorAll('[data-password-toggle]').forEach(function(b){b.addEventListener('click',function(){var i=document.getElementById(b.getAttribute('aria-controls'));var show=i.type==='password';i.type=show?'text':'password';b.setAttribute('aria-pressed',String(show));b.setAttribute('aria-label',show?b.dataset.labelHide:b.dataset.labelShow);});});</script>`;
}

function renderPasswordInput(name, autocomplete) {
  const show = escapeHtml(t('login.showPassword'));
  const hide = escapeHtml(t('login.hidePassword'));
  return `<div class="password-field">
            <input id="${name}" type="password" name="${name}" autocomplete="${autocomplete}">
            <button type="button" class="password-toggle" data-password-toggle aria-controls="${name}" aria-pressed="false" aria-label="${show}" data-label-show="${show}" data-label-hide="${hide}"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/><path class="password-toggle-slash" d="M4 4l16 16"/></svg></button>
          </div>`;
}

