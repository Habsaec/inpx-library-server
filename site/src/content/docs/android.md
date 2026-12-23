---
title: Android app
description: INPX Book Reader — an Android reader for your server.
---

[**INPX Book Reader**](https://github.com/Habsaec/inpx-book-reader) is an Android reader that works with this server: catalog, offline reading, read aloud, E-Ink mode and position sync shared with the web reader. Its interface is in English and Russian (follows the phone language, switchable in the app).

## Connecting

1. Install the APK from the [app releases](https://github.com/Habsaec/inpx-book-reader/releases/latest). The link and a QR code are also in the web interface sidebar («App»).
2. Open the app sign-in window in the web interface: the server shows a **one-time QR code** (valid for 10 minutes). Scan it in the app — no need to type the address, login or password.

## What syncs

Reading position, bookmarks, notes, Reading, Want to read, ratings, shelves and favorites live on the server and are shared by the web and the app. Positions sync without «jumps»: if a book is open on another device, the app asks which position to take.

You can keep several accounts and switch between them in **Profile → Switch**: downloaded books are shared, while each account's data is kept separately.

Select a word in the book and choose **Dictionary / Translation** or **Earlier mentions** in the web or Android reader. The dictionary uses Wiktionary / Free Dictionary through the server and caches the result. Definitions or translations follow the interface language when available, with an English fallback. Earlier mentions shows up to 40 nearest matches before the selection, with excerpts clipped at the same boundary. On Android this search works offline, while dictionary lookup needs a server connection.

You can also get the one-time pairing code in the [setup wizard](../getting-started/) in Guided mode. To continue reading [in a browser](../reading/), use the same account and edition.
