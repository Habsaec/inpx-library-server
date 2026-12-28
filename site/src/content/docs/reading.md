---
title: Reading in a browser
description: Find books, browse new arrivals, organize shelves and continue reading on another device.
---

Open the library address in your browser. Sign in to keep your shelves, bookmarks and reading position. On a new server, [add books first](../getting-started/).

## Find and open a book

1. Search the catalog by title, author or series. Narrow the results by language, genre or format.
2. Open the book page. If multiple editions are available, choose one and select **Read**.
3. If the browser cannot open the format, download the file or open it in a compatible app. See [Conversion](../admin-guide/conversion/) for format settings.

You can also find a collection by any title listed under **Included works**. Select **and … more** to expand the list.

As an administrator, select the pencil on the book page, use **Add work** for each title and save. Select **×** to remove a row. The list leaves the collection title unchanged.

To change the catalog cover, select **Set cover** or **Replace cover**. Choose a JPEG, PNG or WebP up to 5 MB and 24 megapixels, check the preview and choose an action below. Uploads require server image processing. **Restore original cover** followed by **Save to catalog** removes the uploaded copy and shows the current source cover.

- **Save to catalog** updates the book page and search. Regular FB2 and EPUB downloads include saved fields and covers, including for archived books, even when automatic FB2 metadata replacement is off. Edits survive reindexing with the same book ID. The source stays unchanged.
- **Download corrected copy** creates a separate FB2 or EPUB with the current form values and cover. Both the catalog and the original stay unchanged.
- **Save to file and catalog** asks for confirmation before replacing a standalone file in a folder source or a book in a ZIP or 7z archive, including a nested ZIP. The server keeps a `.bak` copy of the entire original file or archive alongside it and shows its name on the book page. To restore it, give the backup the original name and reindex. Catalog edits persist separately.

Writing requires write access to the file and its directory and space for the new version and a full backup. In Docker, check that the library mount allows writes. For Calibre files, use the download option. File operations support books up to 48 MB and exclude signed or encrypted EPUBs. Included titles use custom fields that some readers may ignore.

Add each author and series on a separate row. Enter the number next to its series. The first series determines sorting. To add a genre, type part of its name or code and select a suggestion. Select an existing genre to remove it. **Cancel** restores all fields.

To continue on your phone, connect the [Android app](../android/) to the same server, sign in with the same account and open the same edition.

## How new arrivals are selected

The server uses the date each book first entered the catalog. The window starts 30 days before the latest addition. Editions of the same work are grouped. By default the home page shows 12 books sampled from the 200 newest works matching your profile languages. Open the full section to see the other arrivals.

If the same book keeps appearing, search the catalog for a new title. If it is missing, check [sources and indexing](../admin-guide/sources/). If it is present, check your profile languages and [catalog filters](../admin-guide/content/). Administrators can adjust the number of books under [Appearance](../admin-guide/appearance/) → **Site & home → Home “New” tile count**.

## Personal, shared and smart shelves

- Open **My shelves**, create a shelf and add a book from its book page. Personal and shared shelves show 24 books per page. Select the total page count to jump to a specific page.
- A shelf shared by its owner appears under **Shared shelves** for other readers. Only the owner can change its contents.
- To collect books automatically, apply filters in the catalog and select **Save as smart shelf**. Matching new titles appear after indexing.

For third-party readers, see [OPDS and KOReader](../opds/).
