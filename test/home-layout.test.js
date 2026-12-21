import test from 'node:test';
import assert from 'node:assert/strict';
import { HOME_SECTION_IDS, WEB_HOME_SECTION_IDS, normalizeHomeLayout, moveHomeSection, orderShelves, reorderHomeSections, reorderShelfGroup } from '../src/home-layout.js';

test('normalizeHomeLayout: empty → default order, nothing hidden', () => {
  assert.deepEqual(normalizeHomeLayout(''), { order: HOME_SECTION_IDS, hidden: [], shelfOrder: [], collectionOrder: [] });
  assert.deepEqual(normalizeHomeLayout('not json'), { order: HOME_SECTION_IDS, hidden: [], shelfOrder: [], collectionOrder: [] });
});

test('normalizeHomeLayout: drops unknown ids and puts missing ones back in place', () => {
  const layout = normalizeHomeLayout({ order: ['shelves', 'bogus', 'novinki', 'novinki'], hidden: ['recommended', 'x'] });
  assert.deepEqual(layout.order, ['continue', 'recent', 'shelves', 'collections', 'novinki', 'recommended', 'following']);
  assert.deepEqual(layout.hidden, ['recommended']);
});

test('moveHomeSection: web moves skip the app-only block', () => {
  const layout = normalizeHomeLayout('');
  const moved = moveHomeSection(layout, 'novinki', 'up', WEB_HOME_SECTION_IDS);
  assert.deepEqual(moved.order, ['novinki', 'recent', 'continue', 'recommended', 'following', 'shelves', 'collections']);
  assert.equal(moveHomeSection(layout, 'continue', 'up', WEB_HOME_SECTION_IDS), layout);
  const down = moveHomeSection(layout, 'following', 'down');
  assert.deepEqual(down.order.slice(-3), ['shelves', 'following', 'collections']);
});

test('renderHome follows the layout: hidden blocks gone, banner after a moved shelf', async () => {
  const { renderHome } = await import('../src/templates/library.js');
  const { t } = await import('../src/i18n.js');
  const user = { username: 'layout_user', role: 'user' };
  const html = renderHome({
    user,
    stats: {},
    sections: { newest: [] },
    homeLayout: normalizeHomeLayout({ order: ['novinki', 'continue'], hidden: ['recommended'] })
  });
  const novinki = html.indexOf(`<h2>${t('home.shelfNew')}`);
  const shelf = html.indexOf('<section class="library-shelf"');
  const banner = html.indexOf('welcome-hero-banner');
  assert.ok(shelf > 0 && banner > 0 && shelf < banner, 'a shelf comes before the banner');
  assert.ok(novinki > shelf && novinki < banner, 'that shelf is «Новинки»');
  assert.equal(html.includes('data-home-recommendations'), false, 'hidden recommendations are not rendered');
  assert.match(html.slice(banner), /class="welcome-hero-content">[\s\S]*?href="\/catalog"/);
});

test('catalog keeps smart shelf creation inside filters, separate from the GET form', async () => {
  const { renderCatalog } = await import('../src/templates/library.js');
  const html = renderCatalog({
    user: { username: 'layout_user', role: 'user' }, stats: {}, items: [],
    total: 0, page: 1, pageSize: 24, query: 'Аэлита', field: 'books', sort: 'title'
  });
  const filters = html.indexOf('class="catalog-filter-panel"');
  const body = html.indexOf('class="catalog-filter-body"', filters);
  const save = html.indexOf('class="catalog-smart-save"', body);
  assert.ok(filters > 0 && html.indexOf('</form>', filters) < body);
  assert.ok(save > body && save < html.indexOf('</section>', body));
  assert.match(html.slice(save), /method="post" action="\/shelves\/smart"/);
});

test('profile settings render the home layout form', async () => {
  const { renderProfileSettings } = await import('../src/templates/library.js');
  const html = renderProfileSettings({ user: { username: 'layout_user' }, stats: {}, userStats: {}, section: 'view' });
  assert.ok(html.includes('action="/profile/home-layout"'));
  assert.ok(html.includes('name="move" value="novinki:up"'));
});

test('shelves follow shelfOrder; unlisted ones keep their place after it', () => {
  const shelves = [{ id: 1, kind: 'shelf' }, { id: 2, kind: 'shelf' }, { id: 3, kind: 'smart' }, { id: 4, kind: 'smart' }];
  const ordered = orderShelves(shelves, ['smart:4', 'shelf:2', 'shelf:99']).map((s) => `${s.kind}:${s.id}`);
  assert.deepEqual(ordered, ['smart:4', 'shelf:2', 'shelf:1', 'smart:3']);
  assert.deepEqual(normalizeHomeLayout({ shelfOrder: ['smart:4', 'bad', 'smart:4', 'shelf:x'] }).shelfOrder, ['smart:4']);
});

test('drag-and-drop: home blocks keep the app-only slot, a shelves list reorders only its kind', () => {
  const layout = normalizeHomeLayout({ hidden: ['recent'], shelfOrder: ['smart:3'] });
  const moved = reorderHomeSections(layout, ['shelves', 'continue', 'novinki', 'recommended', 'following', 'collections'], WEB_HOME_SECTION_IDS);
  assert.deepEqual(moved.order, ['shelves', 'recent', 'continue', 'novinki', 'recommended', 'following', 'collections']);
  assert.deepEqual(moved.hidden, ['recent']);
  assert.equal(reorderHomeSections(layout, ['shelves', 'continue'], WEB_HOME_SECTION_IDS), layout);

  const all = ['shelf:1', 'smart:3', 'shelf:2', 'smart:4'];
  // Regular shelves swapped; smart ones keep their slots in the mixed order.
  assert.deepEqual(reorderShelfGroup(layout, all, ['shelf:2', 'shelf:1']).shelfOrder, ['shelf:2', 'smart:3', 'shelf:1', 'smart:4']);
  assert.deepEqual(reorderShelfGroup(layout, all, ['smart:4', 'smart:3']).shelfOrder, ['shelf:1', 'smart:4', 'shelf:2', 'smart:3']);
  // Not the whole list of one kind → unchanged.
  assert.equal(reorderShelfGroup(layout, all, ['shelf:2']), layout);
  assert.equal(reorderShelfGroup(layout, all, ['shelf:2', 'smart:3']), layout);
  assert.deepEqual(moveHomeSection(reorderShelfGroup(layout, all, ['shelf:2', 'shelf:1']), 'novinki', 'up').shelfOrder.slice(0, 1), ['shelf:2']);
});

test('shelves page: lists are drag-sortable, no separate home order block', async () => {
  const { renderShelves, renderProfileSettings } = await import('../src/templates/library.js');
  const html = renderShelves({
    user: { username: 'u' }, stats: {}, indexStatus: {},
    shelves: [{ id: 2, name: 'Second', bookCount: 0, previewBookIds: [] }, { id: 1, name: 'First', bookCount: 0, previewBookIds: [] }],
    smartShelves: [{ id: 3, name: 'Smart', query: 'genre=x', catalogUrl: '/catalog?genre=x', bookCount: 0, previewBookIds: [] }]
  });
  assert.ok(html.includes('data-sortable data-sort-url="/shelves/order"'));
  assert.ok(html.indexOf('data-sort-key="shelf:2"') < html.indexOf('data-sort-key="shelf:1"'));
  // One smart shelf: nothing to sort there.
  assert.equal((html.match(/data-sortable/g) || []).length, 1);
  assert.equal(html.includes('home-shelf-order'), false);
  const profile = renderProfileSettings({ user: { username: 'u' }, stats: {}, userStats: {}, section: 'view' });
  assert.ok(profile.includes('data-sort-url="/profile/home-layout"'));
  assert.ok(profile.includes('data-sort-key="novinki"'));
});

test('one mixed shelves list: full order saved as is, smart shelves marked', async () => {
  const layout = normalizeHomeLayout('');
  const all = ['shelf:1', 'shelf:2', 'smart:3'];
  assert.deepEqual(reorderShelfGroup(layout, all, ['smart:3', 'shelf:2', 'shelf:1']).shelfOrder, ['smart:3', 'shelf:2', 'shelf:1']);
  assert.equal(reorderShelfGroup(layout, all, ['smart:3', 'shelf:2']), layout);

  const { renderShelves } = await import('../src/templates/library.js');
  const html = renderShelves({
    user: { username: 'u' }, stats: {}, indexStatus: {},
    shelves: [{ id: 1, name: 'Regular one', bookCount: 0, previewBookIds: [] }],
    smartShelves: [{ id: 3, name: 'Smart one', query: 'genre=x', catalogUrl: '/catalog?genre=x', bookCount: 2, previewBookIds: [] }],
    shelfOrder: ['smart:3', 'shelf:1']
  });
  assert.equal((html.match(/data-sortable/g) || []).length, 1, 'one list');
  assert.ok(html.indexOf('data-sort-key="smart:3"') < html.indexOf('data-sort-key="shelf:1"'), 'smart shelf first, as ordered');
  assert.ok(html.includes('shelf-smart-mark'), 'smart shelf has the search icon');
  assert.equal((html.match(/shelf-smart-mark/g) || []).length, 1, 'only on the smart shelf');
});

test('collectionOrder: normalized, kept when a client does not send it, orders collections', async () => {
  const { orderCollections, reorderCollectionList, setUserHomeLayout, getUserHomeLayout } = await import('../src/home-layout.js');
  const { initDb, db, createUser } = await import('../src/db.js');
  assert.deepEqual(normalizeHomeLayout({ collectionOrder: ['b-list', 'Bad Slug', 'b-list', 'A-List'] }).collectionOrder, ['b-list', 'a-list']);
  const list = [{ slug: 'a' }, { slug: 'b' }, { slug: 'c' }];
  assert.deepEqual(orderCollections(list, ['c', 'x']).map((c) => c.slug), ['c', 'a', 'b']);
  const layout = normalizeHomeLayout('');
  assert.deepEqual(reorderCollectionList(layout, ['a', 'b', 'c'], ['c', 'a', 'b']).collectionOrder, ['c', 'a', 'b']);
  assert.equal(reorderCollectionList(layout, ['a', 'b', 'c'], ['c', 'a']), layout, 'not a permutation');

  initDb();
  const user = 'collection_order_user';
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(user)) createUser({ username: user, password: 'Order12345!' });
  setUserHomeLayout(user, { collectionOrder: ['c', 'a'] });
  // Android 1.10 saves its layout without collectionOrder: the stored order stays.
  setUserHomeLayout(user, { order: ['novinki'], hidden: [], shelfOrder: [] });
  assert.deepEqual(getUserHomeLayout(user).collectionOrder, ['c', 'a']);
  setUserHomeLayout(user, { collectionOrder: [] });
  assert.deepEqual(getUserHomeLayout(user).collectionOrder, []);
});

test('shelfOrder: omitted by old clients does not wipe shelf or collection order', async () => {
  const { setUserHomeLayout, getUserHomeLayout } = await import('../src/home-layout.js');
  const { initDb, db, createUser } = await import('../src/db.js');
  initDb();
  const user = 'shelf_order_preserve_user';
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(user)) createUser({ username: user, password: 'Order12345!' });
  setUserHomeLayout(user, {
    order: ['novinki', 'shelves'], hidden: ['recommended'],
    shelfOrder: ['smart:2', 'shelf:1'], collectionOrder: ['classics']
  });
  // Old app payload predating shelfOrder: both entity orders must stay.
  setUserHomeLayout(user, { order: ['novinki'], hidden: [] });
  assert.deepEqual(getUserHomeLayout(user).shelfOrder, ['smart:2', 'shelf:1']);
  assert.deepEqual(getUserHomeLayout(user).collectionOrder, ['classics']);
  setUserHomeLayout(user, '');
  assert.deepEqual(getUserHomeLayout(user).order, HOME_SECTION_IDS);
  assert.deepEqual(getUserHomeLayout(user).hidden, []);
  assert.deepEqual(getUserHomeLayout(user).shelfOrder, [], 'reset clears the stored home layout');
  assert.deepEqual(getUserHomeLayout(user).collectionOrder, []);
});

test('a maximal valid home layout round-trips instead of being cut at 2000 characters', async () => {
  const { setUserHomeLayout, getUserHomeLayout } = await import('../src/home-layout.js');
  const { initDb, db, createUser } = await import('../src/db.js');
  initDb();
  const user = 'large_home_layout_user';
  if (!db.prepare('SELECT 1 FROM users WHERE username = ?').get(user)) createUser({ username: user, password: 'Layout12345!' });
  const shelfOrder = Array.from({ length: 100 }, (_, i) => `shelf:${i + 1}`);
  const collectionOrder = Array.from({ length: 100 }, (_, i) => `c${String(i).padStart(3, '0')}${'x'.repeat(55)}`);
  setUserHomeLayout(user, { order: ['novinki'], hidden: ['recommended'], shelfOrder, collectionOrder });

  const raw = db.prepare('SELECT home_layout AS raw FROM users WHERE username = ?').get(user).raw;
  assert.ok(raw.length > 2000, 'the valid layout JSON is longer than the old truncation limit');
  const restored = getUserHomeLayout(user);
  assert.deepEqual(restored.shelfOrder, shelfOrder, 'all 100 shelf keys survive the round trip');
  assert.deepEqual(restored.collectionOrder, collectionOrder, 'all 100 collection slugs survive the round trip');
  assert.deepEqual(restored.hidden, ['recommended']);
});

test('reorderVisibleCollections keeps disabled collection slugs in their stored slots', async () => {
  const { reorderVisibleCollections } = await import('../src/home-layout.js');
  const layout = normalizeHomeLayout({ collectionOrder: ['c', 'a', 'b'] });
  const reordered = reorderVisibleCollections(layout, ['a', 'b'], ['b', 'a']);
  assert.deepEqual(reordered.collectionOrder, ['c', 'b', 'a']);
  assert.equal(reorderVisibleCollections(layout, ['a', 'b'], ['b']), layout, 'not a visible permutation');
});

test('language toggle renders a single RU/EN button and catalog filter bar has no wrapper background', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { runWithLocaleLang } = await import('../src/i18n.js');
  const { renderHome } = await import('../src/templates/library.js');
  const { renderLoginScreen } = await import('../src/templates/shared.js');
  const { renderLiteLogin } = await import('../src/templates/lite.js');

  const homeRu = runWithLocaleLang('ru', () => renderHome({
    user: { username: 'layout_user', role: 'user' }, stats: {}, sections: { newest: [] }
  }));
  assert.equal(homeRu.includes('topbar-lang'), false, 'no split .topbar-lang wrapper in RU');
  assert.match(homeRu, /<a href="\/set-lang\?lang=en" class="lang-toggle" hreflang="en"[^>]*>RU<\/a>/);
  assert.equal(homeRu.includes('/set-lang?lang=ru'), false, 'RU view toggles only to EN');

  const homeEn = runWithLocaleLang('en', () => renderHome({
    user: { username: 'layout_user', role: 'user' }, stats: {}, sections: { newest: [] }
  }));
  assert.equal(homeEn.includes('topbar-lang'), false, 'no split .topbar-lang wrapper in EN');
  assert.match(homeEn, /<a href="\/set-lang\?lang=ru" class="lang-toggle" hreflang="ru"[^>]*>EN<\/a>/);
  assert.equal(homeEn.includes('/set-lang?lang=en'), false, 'EN view toggles only to RU');

  const authRu = runWithLocaleLang('ru', () => renderLoginScreen({ title: 'Login', subtitle: 'Sub' }));
  assert.equal(authRu.includes('topbar-lang'), false, 'auth page has no split .topbar-lang');
  assert.match(authRu, /<div class="login-lang">\s*<a href="\/set-lang\?lang=en" class="lang-toggle" hreflang="en"[^>]*>RU<\/a>\s*<\/div>/);

  const liteRu = runWithLocaleLang('ru', () => renderLiteLogin({}));
  assert.equal(liteRu.includes('lite-lang-sep'), false, 'lite login has no split RU / EN separator');
  assert.match(liteRu, /<a class="lite-lang-link" href="\/set-lang\?lang=en" hreflang="en"[^>]*>RU<\/a>/);

  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const css = fs.readFileSync(path.join(root, 'public', 'styles.css'), 'utf8');
  const filterBarBlocks = css.match(/\.catalog-filter-bar\s*\{[^}]*\}/g) || [];
  assert.ok(filterBarBlocks.length > 0, '.catalog-filter-bar rule exists in public/styles.css');
  for (const block of filterBarBlocks) {
    assert.doesNotMatch(block, /background\s*:/i, '.catalog-filter-bar must not wrap the filter button in a background box');
  }
});
