// The import form and the admin guide use the same examples and instructions.
export const collectionGuide = {
  ru: {
    heading: 'Как создать подборку для всех посетителей',
    exampleLabel: 'Пример JSON для копирования',
    example: {
      slug: 'my-classics',
      title: 'Русская классика',
      description: 'С чего начать знакомство с классикой',
      items: [
        { author: 'Пушкин Александр', title: 'Капитанская дочка' },
        { author: 'Гоголь Николай', title: 'Мёртвые души' }
      ]
    },
    prepare: 'Скопируйте пример в поле «JSON подборки» и замените данные своими. Можно также выбрать готовый файл .json в кодировке UTF-8 размером до 1 МБ.',
    identity: 'В поле slug задайте уникальный адрес подборки длиной до 64 символов. Используйте латинские буквы, цифры и дефисы. Начните с буквы или цифры. Для новой подборки меняйте slug. Повторная загрузка с тем же slug заменит вашу подборку целиком. Встроенные подборки заменить нельзя.',
    books: 'Верхнее поле title задаёт название подборки. В списке items укажите от 1 до 1000 книг в нужном порядке. Для каждой книги заполните title (название) и по возможности author (автор) как в каталоге. Чтобы добавить книгу, скопируйте запись целиком вместе с фигурными скобками. Ставьте запятые между записями, после последней запятая не нужна.',
    optional: 'Можно добавить описание подборки (description), источник (source), ссылку на него (url) и порядок показа (display_order, меньшие числа идут первыми). У книги можно указать год (year) и примечание (note). Год не влияет на поиск издания.',
    check: 'Нажмите «Загрузить». Сервер найдёт книги в каталоге в фоновом режиме. Обновите страницу и проверьте столбец «Найдено». Если несколько записей ведут к одной книге, она показывается и учитывается один раз, на месте первого совпадения. Откройте подборку по названию и убедитесь, что она включена для посетителей.',
    missing: 'Если книга не нашлась, сверьте название и фамилию автора с каталогом. Исправьте JSON и загрузите весь список с прежним slug. Если книги появились в библиотеке позже, нажмите «Пересопоставить с каталогом».'
  },
  en: {
    heading: 'How to create a collection for all visitors',
    exampleLabel: 'Sample JSON to copy',
    example: {
      slug: 'my-classics',
      title: 'English classics',
      description: 'A starting point for new readers',
      items: [
        { author: 'Jane Austen', title: 'Pride and Prejudice' },
        { author: 'Charles Dickens', title: 'Great Expectations' }
      ]
    },
    prepare: 'Copy the example into the “Collection JSON” field and replace the sample data. You can also choose a UTF-8 .json file up to 1 MB.',
    identity: 'Choose a unique slug for the collection address. Use up to 64 Latin letters, digits and hyphens, starting with a letter or digit. Change the slug for each new collection. Reusing a slug replaces your entire previous collection. You cannot replace built-in collections.',
    books: 'The top-level title names the collection. List 1 to 1,000 books in items in the order you want. Give each book a title and, when possible, an author as shown in the catalog. Copy a book entry to add another. Separate entries with commas and omit the comma after the last one.',
    optional: 'Optional collection fields include description, source, url for the source link and display_order for sorting (lower numbers first). Books can include a year and a note. The year does not affect edition matching.',
    check: 'Click “Upload”. The server matches books in the background. Refresh the page and check the match count. If several entries match the same book, it appears and counts once, at its first position. Click the collection name to review the list and make sure it is enabled for visitors.',
    missing: 'If a book is missing, check its title and author’s surname against the catalog. Correct the JSON and upload the full list with the same slug. If you added the books to the library later, run the catalog rematch.'
  }
};
