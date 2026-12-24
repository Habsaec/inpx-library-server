import { apiBookPath, countLabel, escapeHtml, coverAlt, t } from '../shared.js';

export function renderReadGroups(groups, mode, renderBooks) {
  return groups.map(({ title, author, books }) => {
    const preview = books.slice(0, 3).map(book =>
      `<img loading="lazy" alt="${escapeHtml(coverAlt(book))}" src="${escapeHtml(apiBookPath(book.id, 'cover-thumb'))}">`).join('');
    let body;
    if (mode === 'author') {
      const series = new Map();
      for (const book of books) {
        const key = book.series?.trim().toLowerCase() || '';
        if (!series.has(key)) series.set(key, []);
        series.get(key).push(book);
      }
      body = [...series.values()].map(part =>
        `<h3>${escapeHtml(part[0].series || t('readGroup.single'))}</h3>${renderBooks(part)}`).join('');
    } else body = renderBooks(books);
    return `<details class="read-group">
      <summary><span class="read-stack">${preview}</span>
        <span class="read-name">${escapeHtml(title)}${author ? `<small>${escapeHtml(author)}</small>` : ''}</span>
        <span class="muted">${countLabel('book', books.length)}</span>
      </summary>${body}</details>`;
  }).join('');
}
