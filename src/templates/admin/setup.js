import { escapeHtml as e, csrfHiddenField, pageShell, renderAppPairWidget, t } from '../shared.js';
import { renderAddSourceForm, renderScanScheduleForm } from './sources.js';
import { renderBackupPanel } from './operations.js';

import { renderAdminContent } from './content.js';
import { renderSmtpForm, renderTelegramConnection } from './integrations.js';
import { renderCreateUserForm } from './users-events.js';
import { renderPasswordForm, renderEreaderForm, renderKosyncForm } from '../library/profile.js';

export function renderSetup(model) {
  const { step, pages, mode, user, csrfToken, sources, indexStatus, portable } = model;
  const tr = (ru, en) => model.locale === 'ru' ? ru : en;
  const titles = {
    welcome: tr('Настроим библиотеку', 'Set up your library'),
    restore: t('admin.portable.restoreTitle'),
    library: tr('Название и язык', 'Name and language'),
    sources: tr('Добавьте книги', 'Add books'),
    catalog: tr('Каталог и обновления', 'Catalog and scans'),
    access: tr('Кто может пользоваться библиотекой?', 'Who can use your library?'),
    extras: tr('Чтение и доставка', 'Reading and delivery'),
    backup: tr('Резервные копии', 'Backups'),
    summary: tr('Итоги настройки', 'Setup summary')
  };
  const help = { welcome: 'overview', library: 'appearance', restore: 'update', sources: 'sources',
    catalog: 'content', access: 'users', extras: 'overview', backup: 'update', summary: 'dashboard' };
  const link = (url, label) => `<a class="button" href="${url}" target="_blank" rel="noopener">${e(label)} ↗</a>`;
  const choice = (name, value, title, hint, checked = false) => `
    <label class="setup-choice">
      <input type="radio" name="${name}" value="${value}" ${checked ? 'checked' : ''} form="setup-move">
      <span><strong>${e(title)}</strong><small>${e(hint)}</small></span>
    </label>`;
  const row = (title, value) => `<div class="setup-row"><span>${e(title)}</span><strong>${e(value)}</strong></div>`;
  const converter = row(tr('Конвертер книг', 'Book converter'), model.converter ? tr('Доступен', 'Available') : tr('Не найден', 'Not found'));
  const scan = indexStatus.active ? tr('Идёт сканирование', 'Scanning') : indexStatus.error ? tr('Ошибка, проверьте события', 'Error, check Events')
    : sources.length && sources.every(s => s.lastIndexedAt) ? tr('Проиндексировано', 'Indexed') : tr('Ожидает запуска', 'Not started');
  const status = row(tr('Сервер', 'Server'), (model.inDocker ? 'Docker · ' : '') + 'Node.js ' + process.version)
    + row(tr('Администратор', 'Administrator'), user.username) + converter;
  const access = row(tr('Гостевой просмотр', 'Guest browsing'), model.anonymous ? tr('Включён', 'Enabled') : tr('Выключен', 'Disabled'))
    + row(tr('Регистрация', 'Registration'), model.registration ? (model.invite ? tr('По приглашению', 'By invitation') : tr('Открыта', 'Open')) : tr('Закрыта', 'Closed'));
  const pane = (id, label, html) => `<details class="admin-card setup-option" id="setup-${id}">
    <summary>${e(label)}</summary><div data-setup-inline>${html}</div></details>`;
  const invite = model.registration && model.invite && model.inviteUrl
    ? `<label>${tr('Ссылка для приглашения','Invitation link')}<input type="text" readonly value="${e(model.inviteUrl)}" data-setup-invite></label>` : '';
  const indexButton = !sources.length || (step === 'summary' && !indexStatus.error && sources.every(s => s.lastIndexedAt)) ? '' : `
    <div class="admin-actions-row"><button type="button" class="button" data-setup-index ${indexStatus.active ? 'disabled' : ''}>${tr('Запустить индексацию', 'Start indexing')}</button>
      <span role="status" data-setup-status>${e(scan)}</span></div>`;
  let body = '';
  switch (step) {
    case 'welcome':
      body = `<div class="setup-row"><span>${tr('Язык интерфейса', 'Interface language')}</span>
        <span><a href="/set-lang?lang=ru" lang="ru">Русский</a> · <a href="/set-lang?lang=en" lang="en">English</a></span></div>
        <fieldset><legend>${tr('С чего начать', 'Starting point')}</legend>
        ${choice('start', 'new', tr('Настроить библиотеку', 'Configure library'), tr('Уже добавленные книги и настройки сохранятся.', 'Keep your current books and settings.'), true)}
        ${choice('start', 'restore', tr('Восстановить из копии', 'Restore a backup'), tr('Перенесите данные читателей и настройки. Файлы книг подключаются отдельно.', 'Import reader data and settings. Connect book files separately.'))}</fieldset>
        <fieldset><legend>${tr('Режим настройки', 'Setup mode')}</legend>
        ${choice('mode', 'quick', tr('Быстрый', 'Quick'), tr('Название, книги, доступ и резервные копии.', 'Name, books, access and backups.'), mode !== 'full')}
        ${choice('mode', 'full', tr('Подробный', 'Guided'), tr('Также настроим расписание, фильтры каталога и доставку книг.', 'Also configure scan schedules, catalog filters and delivery.'), mode === 'full')}</fieldset>
        <details><summary>${tr('Состояние сервера', 'Server status')}</summary>${status}</details>`;
      break;
    case 'restore':
      body = `<p>${tr('Сначала проверьте копию. После восстановления проверьте пути к книгам. Если заменили свой аккаунт, войдите с паролем из копии.', 'Check the backup first. Verify source paths after restoring. If you replace your account, sign in with the restored password.')}</p>${renderBackupPanel(portable, csrfToken, step)}`;
      break;
    case 'library':
      body = `<div class="admin-field-group"><label for="setup-name">${tr('Название библиотеки', 'Library name')}</label>
        <input id="setup-name" name="name" form="setup-move" maxlength="120" placeholder="INPX Library Server" value="${e(model.name)}"></div>
        <div class="admin-form-grid">
          <div class="admin-field-group"><label for="setup-locale">${tr('Язык по умолчанию', 'Default language')}</label>
            <select id="setup-locale" name="locale" form="setup-move">${['auto', 'ru', 'en'].map((l,i) => `<option value="${l}" ${l===model.defaultLocale?'selected':''}>${[tr('Автоматически','Automatic'),'Русский','English'][i]}</option>`).join('')}</select></div>
          <div class="admin-field-group"><label for="setup-theme">${tr('Тема в этом браузере', 'Theme in this browser')}</label>
            <select id="setup-theme"><option value="system">${tr('Системная', 'System')}</option><option value="light">${tr('Светлая', 'Light')}</option><option value="dark">${tr('Тёмная', 'Dark')}</option></select></div>
        </div>${row(tr('Вы вошли как администратор', 'Signed in as administrator'), user.username)}
        <p>${tr('Если сервер сгенерировал вам пароль, смените его здесь.', 'If the server generated your password, change it here.')}</p>
        ${pane('password', tr('Пароль администратора','Administrator password'), renderPasswordForm(user.hasLocalPassword !== false, csrfToken))}
        ${link('/admin/appearance',tr('Расширенные настройки оформления','Advanced appearance settings'))}`;
      break;
    case 'sources': {
      const picker = `<details data-setup-picker><summary>${tr('Выбрать на сервере', 'Browse server')}</summary>
        <p data-folder-path role="status"></p><div class="admin-actions-row">
          <button type="button" class="button" data-folder-up>${tr('На уровень выше','Up')}</button>
          <button type="button" class="button" data-folder-use>${tr('Выбрать эту папку','Use this folder')}</button></div>
        <div data-folders></div><p data-folder-limit hidden>${tr('Показана часть списка. Введите полный путь вручную.', 'Partial list. Type the full path manually.')}</p></details>`;
      body = `<p>${tr('Укажите папку с книгами, каталог Calibre, файл INPX или Metabib. После добавления запустите индексацию. Можно продолжать настройку, пока она идёт.', 'Choose a book folder, a Calibre library, an INPX or Metabib file. After adding a source, start indexing. You can continue while it runs.')}</p>
        ${model.inDocker ? `<p>${tr('В Docker указывайте путь внутри контейнера, например /library. Если папки нет, проверьте подключение тома.', 'In Docker, use the container path such as /library. Check the volume mount if the folder is missing.')}</p>` : ''}
        ${sources.map(s => row(s.name, s.path)).join('')}${indexButton}
        ${renderAddSourceForm(picker)}`;
      break;
    }
    case 'catalog':
      body = `${indexButton}${model.filters?.languages.length || model.filters?.genres.length
        ? `<div data-setup-inline>${renderAdminContent({ ...model.filters, filtersOnly: true, csrfToken })}</div>`
        : `<p>${tr('Языки и жанры появятся после индексации книг.', 'Languages and genres will appear after indexing books.')}</p>
          <a class="button" href="/admin/setup">${tr('Обновить список','Refresh list')}</a>`}
        ${renderScanScheduleForm({ csrfToken, scanSchedule: model.schedule, setup: true })}`;
      break;
    case 'access':
      body = `${access}<fieldset><legend>${tr('Правила доступа', 'Access rules')}</legend>
        ${choice('access','keep',tr('Оставить как есть','Keep current rules'), tr('Сохранить действующие разрешения.', 'Preserve all permissions.'),true)}
        ${choice('access','private',tr('Для себя','Private'),tr('Только существующие аккаунты. Регистрация закрыта.', 'Existing accounts only. Registration closed.'))}
        ${choice('access','family',tr('Семья и друзья','Family and friends'),tr('Вход по паролю, регистрация по приглашению. Ссылка для приглашения появится в итогах настройки.','Sign-in required. Copy the invitation link from the setup summary.'))}
        ${choice('access','public',tr('Открытая библиотека','Public catalog'),tr('Без входа доступен только каталог. Регистрация закрыта.', 'Guests can browse the catalog only. Registration is closed.'))}
        </fieldset><p>${tr('В трёх новых режимах скачивание и OPDS требуют входа. Существующие аккаунты сохраняются.', 'All three presets require sign-in for downloads and OPDS. Existing accounts are kept.')}</p>${invite}
        ${pane('user', tr('Создать пользователя','Create a user'), renderCreateUserForm(csrfToken))}`;
      break;
    case 'extras':
      body = `<p>${tr('Настройте нужные сервисы. Сохраняйте изменения в каждом разделе отдельно.', 'Choose the services you need. Save changes in each section separately.')}</p>
        ${pane('app', 'Android', renderAppPairWidget({ autoload: false }))}
        ${pane('opds', 'OPDS', row('OPDS', model.base + '/opds') + row('OPDS 2', model.base + '/opds/v2'))}
        ${pane('kosync', 'KOReader', renderKosyncForm(user, model.base + '/kosync', model.kosyncHasPassword, csrfToken))}
        ${pane('smtp', tr('Почтовый сервер (SMTP)','Mail server (SMTP)'), renderSmtpForm(model.smtp, csrfToken))}
        ${pane('email', tr('Адрес читалки','E-reader address'), renderEreaderForm(user.ereaderEmailAllowed !== false, model.ereaderEmail, csrfToken))}
        ${pane('telegram', 'Telegram', `<form method="post" action="/admin/telegram">
          ${csrfHiddenField(csrfToken)}<input type="hidden" name="connectionOnly" value="1">
          ${renderTelegramConnection(model.tg, model.botRunning)}
          <div class="admin-actions-row">
            <button type="submit" class="button button-primary">${t('admin.save')}</button>
            <button type="submit" name="test" value="1" class="button">${t('admin.telegram.test')}</button>
          </div></form>`)}
        ${converter}${link('/admin/conversion',tr('Настройки конвертации','Conversion settings'))}`;
      break;
    case 'backup':
      body = `<p>${tr('При желании задайте пароль шифрования. Сохраните расписание и нажмите «Сделать сейчас». Храните копию на другом диске. Файлы книг копируйте отдельно.', 'Optionally set an encryption password. Save the schedule and click “Make now”. Keep a copy on a separate drive. Back up book files separately.')}</p>${renderBackupPanel(portable, csrfToken, step)}`;
      break;
    case 'summary':
      body = `${status}${row(tr('Источников включено','Enabled sources'),String(sources.length))}
        ${indexButton ? '' : row(tr('Индексация','Indexing'),scan)}${access}
        ${row(tr('Ежедневные копии','Daily backups'),portable.schedule.enabled ? tr('Включены','Enabled') : tr('Выключены','Disabled'))}
        ${row(tr('Копий на сервере','Stored backups'),String(portable.backups.length))}
        ${indexButton}${invite}`;
  }
  const position = pages.indexOf(step) + 1;
  const button = (action, label, primary = false) => `<button class="button${primary ? ' button-primary' : ''}" name="action" value="${action}">${label}</button>`;
  const content = `<section class="setup-panel" data-setup="${step}">
    <header class="setup-row"><span>${t('admin.nav.setup')} · ${position} / ${pages.length}</span>
      ${link('/admin/help?section='+help[step],t('admin.nav.help'))}</header>
    <progress max="${pages.length}" value="${position}" aria-label="${t('admin.nav.setup')}"></progress>
    <h1>${e(titles[step])}</h1>
    <div class="setup-body">${body}</div>
    <form method="post" action="/admin/setup" id="setup-move">
      ${csrfHiddenField(csrfToken)}<input type="hidden" name="step" value="${step}">
      <div class="admin-actions-row">
      ${step==='summary' ? `<input type="hidden" name="action" value="finish">
        <button name="target" value="home" class="button button-primary">${tr('Открыть библиотеку','Open library')}</button>
        <button name="target" value="admin" class="button">${tr('Открыть админку','Open admin panel')}</button>
        <button name="target" value="app" class="button">${tr('Подключить приложение','Connect app')}</button>`
      : button('next', ['library','access'].includes(step) ? tr('Сохранить и продолжить','Save and continue') : step === 'restore' ? tr('Продолжить','Continue') : tr('Далее','Next'),true)}
      ${step !== 'welcome' && step !== 'summary' ? button('back',tr('Назад','Back')) : ''}
      </div>
    </form>
    <form method="post" action="/admin/setup" class="admin-actions-row">
      ${csrfHiddenField(csrfToken)}<input type="hidden" name="step" value="${step}">
      ${step==='summary' ? button('back',tr('Назад','Back')) : button('pause',tr('Продолжить позже','Continue later'))}
      ${step!=='welcome' && step!=='restore' ? button('restart',tr('К началу','Start over')) : ''}
    </form>
  </section>`;
  return pageShell({ title: t('admin.nav.setup'), content, user, stats:model.stats, indexStatus,
    mode:'admin', currentPath:'/admin/setup', csrfToken });
}
