/**
 * Server-only English content for the built-in Admin Help guide (/admin/help).
 * Intentionally NOT exported through src/locale-bundles.js so /i18n/:locale.js stays lean.
 */

import { collectionGuide } from './collection-guide.js';

const guide = collectionGuide.en;

export const ADMIN_HELP_CONTENT_EN = {
  groups: {
    start: 'Getting Started',
    core: 'Books & Catalog',
    access: 'People & Delivery',
    site: 'Appearance',
    system: 'Maintenance'
  },
  levels: {
    core: {
      label: 'Essentials',
      hint: 'Start here first — these settings add your books, control access, and keep data safe.'
    },
    optional: {
      label: 'Optional',
      hint: 'Handy extras you can turn on anytime: Kindle email, Telegram bot, duplicate cleanup, themes.'
    },
    advanced: {
      label: 'Advanced',
      hint: 'Fine-tuning for huge libraries, custom book layout, troubleshooting, or Single Sign-On.'
    }
  },
  sections: {
    overview: {
      title: 'Getting started',
      navTitle: 'Getting started',
      summary: 'A quick, plain-language guide to setting up your library. Most settings already work out of the box — just follow the three steps below.',
      leadNote: 'The setup wizard opens on the first administrator sign-in for a new library. Reopen it from the admin sidebar to restore a backup, choose Quick or Guided mode, or resume a saved step. Change passwords and create users in either mode. Guided mode also includes filters, delivery and reading apps. Save each section separately.',
      illustrationCaption: 'The admin panel layout: all sections are listed in the left sidebar, with the library overview on the right.',
      illustrationAlt: 'Screenshot of the INPX Library Server admin panel showing the left section navigation menu and the library status overview.',
      subsections: [
        {
          id: 'quickstart',
          tabLabel: '',
          title: '3 steps to get started',
          intro: 'Only three quick steps are needed for a complete personal or family library.',
          options: [
            {
              id: 'first-source',
              name: '1. Point the server to your books',
              level: 'core',
              description: 'Open "Book sources", add a folder of books, an INPX archive, or a Calibre library, and start indexing.',
              advice: 'Without at least one source, the catalog will stay empty.',
              keywords: 'start setup source inpx calibre folder indexing add books',
              targetSection: 'sources'
            },
            {
              id: 'first-users',
              name: '2. Decide who can sign in',
              level: 'core',
              description: 'Open "Users" to create accounts for family members or share an invite link.',
              advice: 'If you are the only reader, you can skip this step.',
              keywords: 'access users family guests registration invite',
              targetSection: 'users'
            },
            {
              id: 'first-backup',
              name: '3. Turn on daily backups',
              level: 'core',
              description: 'In "Backups & updates", enable automatic daily backups to protect accounts, shelves, bookmarks, and reading progress.',
              advice: 'Keep a downloaded copy on a separate drive in case the server drive fails.',
              keywords: 'backup portable schedule data safety',
              targetSection: 'update'
            }
          ],
          callouts: [
            {
              type: 'tip',
              text: 'Leave the other sections (Converter, Appearance, Mail, Telegram) for later — your library works completely without touching them.'
            }
          ]
        },
        {
          id: 'common-tasks',
          tabLabel: '',
          title: 'Common tasks',
          intro: 'Pick what you want to do right now and jump straight to the matching chapter.',
          options: [
            {
              id: 'task-add-books',
              name: 'How to add books',
              level: 'core',
              description: 'Connect a folder, an INPX archive, or a Calibre library and let the server pick up new files automatically.',
              keywords: 'add books folder inpx calibre source',
              targetSection: 'sources'
            },
            {
              id: 'task-family-access',
              name: 'How to share with family',
              level: 'core',
              description: 'Create separate accounts so everyone gets their own shelves, bookmarks, and reading history.',
              keywords: 'family friends users accounts access share',
              targetSection: 'users'
            },
            {
              id: 'task-send-ereader',
              name: 'How to send books to Kindle or PocketBook',
              level: 'optional',
              description: 'Connect your mailbox once and the "Send to e-reader" button will work on both the website and the Android app.',
              keywords: 'kindle pocketbook ereader mail smtp send',
              targetSection: 'smtp'
            },
            {
              id: 'task-hide-duplicates',
              name: 'How to hide duplicate books',
              level: 'optional',
              description: 'Find repeated copies of the same book and hide extras in one click — your files on disk stay untouched.',
              keywords: 'duplicates same books copies clean hide',
              targetSection: 'duplicates'
            },
            {
              id: 'task-backup-migrate',
              name: 'How to back up shelves and bookmarks before moving',
              level: 'core',
              description: 'Download a password-protected portable backup. Copy book files and archives separately. Check source paths on the new server and run indexing.',
              keywords: 'migrate move backup shelves bookmarks restore',
              targetSection: 'update'
            },
            {
              id: 'task-branding',
              name: 'How to change the library name and seasonal themes',
              level: 'optional',
              description: 'Give your library its own name, create theme sets, or schedule them to switch automatically by calendar dates.',
              keywords: 'name branding appearance theme schedule seasonal',
              targetSection: 'appearance'
            },
            {
              id: 'task-theme-editor',
              name: 'How to customize colors, background, logo, and effects',
              level: 'optional',
              description: 'Open the Theme Editor to pick a color palette, upload wallpaper, add a custom logo, or turn on seasonal decor.',
              keywords: 'theme editor colors palette wallpaper background logo banner effects',
              targetSection: 'theme-editor'
            }
          ],
          callouts: []
        },
        {
          id: 'ecosystem',
          tabLabel: '',
          title: 'Where you can read',
          intro: 'Use your server address to access the catalog. Reading apps can have their own appearance and settings.',
          options: [
            {
              id: 'web-and-lite',
              name: 'In a browser or on an E-Ink device',
              level: 'core',
              description: 'The main website works great on desktops and phones, while the lightweight /lite mode is built for E-Ink browsers.',
              advice: 'Works immediately with zero setup.',
              keywords: 'web browser lite e-ink reader'
            },
            {
              id: 'android-app',
              name: 'In the INPX Book Reader Android app',
              level: 'optional',
              description: 'Offline reading, quick QR code sign-in, and automatic sync for reading position, bookmarks, and shelves.',
              advice: 'The sidebar QR code downloads the app. Open “App sign-in” on the website and scan the one-time code in INPX Book Reader.',
              keywords: 'android apk app qr sync offline',
              targetSection: 'appearance'
            },
            {
              id: 'opds-koreader',
              name: 'In KOReader, FBReader, and other e-readers (OPDS)',
              level: 'optional',
              description: 'Connect your reader to /opds or /opds/v2 to browse the catalog; KOReader can also sync your reading position.',
              advice: 'Set the default catalog language for e-readers under "Content".',
              keywords: 'opds opds2 koreader fbreader kosync ereader',
              targetSection: 'content'
            },
            {
              id: 'mail-telegram',
              name: 'Via email and Telegram bot',
              level: 'optional',
              description: 'Send books straight to Kindle or PocketBook by email, or search and download books inside Telegram.',
              keywords: 'mail smtp kindle pocketbook telegram bot',
              targetSection: 'telegram'
            }
          ],
          callouts: []
        },
        {
          id: 'faq',
          tabLabel: '',
          title: 'Frequently asked questions',
          intro: 'If something goes wrong, start with these checks.',
          options: [
            {
              id: 'faq-empty',
              name: 'Why is the catalog empty?',
              level: 'core',
              description: 'Check that the source is enabled and indexing has finished. In Docker, verify the path inside the container. If books are indexed, check language and genre filters under Content and the languages in your profile.',
              keywords: 'faq empty catalog missing books docker',
              targetSection: 'sources'
            },
            {
              id: 'faq-archives',
              name: 'Why can I see an INPX book but not download it?',
              level: 'core',
              description: 'The .inpx file contains the catalog. Downloads also require the book archives. Check that the server can read the relevant ZIP or 7z file. In Docker, mount the folder containing the archives along with the index.',
              keywords: 'faq inpx archives not found download zip 7z',
              targetSection: 'sources'
            },
            {
              id: 'faq-metadata',
              name: 'How do I save book metadata and covers?',
              level: 'optional',
              description: 'Open the editor on the book page. “Save to catalog” updates the book page and search while leaving the source unchanged. Edits survive reindexing with the same book ID. “Download corrected copy” includes unsaved changes without updating the catalog or original.',
              advice: '“Save to file and catalog” starts a background job. The catalog updates after the file is replaced. The original is updated in the background. You can close the page. If the write fails, check the status on the book page. This requires write access and free space. You can update individual files in folder sources, ZIP, 7z and nested ZIP archives. For Calibre, download a corrected copy.',
              keywords: 'faq editor metadata cover save archive zip 7z backup bak'
            },
            {
              id: 'faq-edited-downloads',
              name: 'Will downloads include edits saved only to the catalog?',
              level: 'optional',
              description: 'Yes. The server applies saved metadata and covers to FB2 and EPUB downloads, including batch and Android downloads, conversions, and delivery by Telegram or email. This works even when automatic FB2 metadata replacement is off. Download the book again to update an existing copy.',
              advice: 'The 48 MB processing limit applies to the book itself, not the entire archive. Signed and encrypted EPUBs are unsupported.',
              keywords: 'faq download edits fb2 epub android telegram email conversion 48 mb'
            },
            {
              id: 'faq-formats',
              name: 'Why is EPUB or AZW3 missing from the download menu?',
              level: 'optional',
              description: 'Conversion requires an FB2 source. Check that the output format is enabled and fbc is installed. AZW3 requires fbc 2.0 or later.',
              keywords: 'faq download conversion fb2 epub azw3',
              targetSection: 'conversion'
            },
            {
              id: 'faq-logs',
              name: 'Where can I find out what went wrong?',
              level: 'core',
              description: 'In Events, select Errors and look for the time of the failure. If you can reproduce the problem, open Live logs in another tab and repeat the action.',
              keywords: 'faq error diagnostics logs',
              targetSection: 'events'
            }
          ],
          callouts: []
        }
      ]
    },

    dashboard: {
      title: 'Dashboard',
      navTitle: 'Dashboard',
      summary: 'At-a-glance health of your library: how many books are indexed, whether fast search is ready, and how much memory and disk space are free.',
      leadNote: 'If browsing feels snappy and search finds your books, you do not need to change anything here.',
      illustrationCaption: 'The Dashboard screen: catalog and search status, live server monitor, database memory, and quick maintenance controls.',
      illustrationAlt: 'Screenshot of the Dashboard admin screen showing catalog counts, system monitor charts, database memory settings, and maintenance actions.',
      subsections: [
        {
          id: 'status-monitor',
          tabLabel: '',
          title: 'Catalog status & server load',
          intro: 'These cards update automatically so you can quickly check that everything is running smoothly.',
          options: [
            {
              id: 'status-bar',
              name: 'Book counts and indexing status',
              level: 'core',
              description: 'Shows total books, authors, and series, the result of the last scan, and how long the server has been running.',
              advice: 'Check here after adding a source to confirm your books appeared.',
              keywords: 'status books authors series indexing uptime counters'
            },
            {
              id: 'fts-state',
              name: 'Catalog search status',
              level: 'core',
              description: 'Shows whether fast search is up to date. A warning badge means search is temporarily out of sync with the catalog.',
              advice: 'If books stop showing up after a power outage, click "Rebuild FTS" below.',
              keywords: 'fts5 fts search index dirty desynced rebuilding'
            },
            {
              id: 'system-monitor',
              name: 'System monitor',
              level: 'optional',
              description: 'Live charts for processor load, app memory, database breakdown (books, covers, activity), free disk space, and readers currently online.',
              advice: 'Helpful on a NAS or mini-PC to spot low disk space early.',
              keywords: 'monitor cpu ram rss memory disk database online charts'
            },
            {
              id: 'performance',
              name: 'Performance',
              level: 'advanced',
              description: 'Charts show load and memory for the current process over the last five minutes. Each chart has its own scale. SQL averages cover the lifetime of the process. Restarting clears the history.',
              keywords: 'performance latency memory queue charts SQL'
            }
          ],
          callouts: [
            {
              type: 'info',
              text: 'Whenever scanning is running, a progress bar with Pause and Stop buttons appears at the top of every admin page.'
            }
          ]
        },
        {
          id: 'db-memory',
          tabLabel: '',
          title: 'Database memory',
          intro: 'Controls how much RAM the server can use to keep browsing fast in large libraries.',
          options: [
            {
              id: 'apply-recommended',
              name: '"Apply recommended" and "Reset" buttons',
              level: 'optional',
              description: 'Automatically picks safe memory values based on your machine RAM and library size, or restores the defaults.',
              advice: 'If you are unsure what numbers to enter, just click "Apply recommended".',
              keywords: 'recommended reset auto perf_profile memory database'
            },
            {
              id: 'cache-mb',
              name: 'Database page cache',
              level: 'advanced',
              description: 'The server memory figure includes the main connection cache and reader caches. The table sets the main cache size.',
              advice: 'Keep around 64 MB on a low-RAM NAS or Raspberry Pi.',
              keywords: 'cacheMb sqlite page cache memory ram nas 500k SQLITE_CACHE_SIZE_MB'
            },
            {
              id: 'mmap-mb',
              name: 'Fast memory-mapped reads',
              level: 'advanced',
              description: 'Each connection can map part of the database. The chart sums resident pages across the mappings.',
              advice: 'Leave this at 0 on devices with up to 2 GB of RAM. Start with 64 MB on an 8 GB NAS.',
              keywords: 'mmapMb mmap memory sqlite large library performance SQLITE_MMAP_SIZE_MB'
            }
          ],
          callouts: [
            {
              type: 'tip',
              text: 'Readers apply changes after the current query. Explicit reader limits at startup take precedence. Each server process has its own caches.'
            }
          ]
        },
        {
          id: 'maintenance',
          tabLabel: '',
          title: 'Maintenance',
          intro: 'Occasional service actions for fixing search, refreshing covers, or restarting the server.',
          options: [
            {
              id: 'fts-rebuild',
              name: '"Rebuild FTS" button',
              level: 'advanced',
              description: 'Rebuilds the fast search index across all books without re-reading files from disk.',
              advice: 'Only needed if search misses books you know are in the catalog.',
              keywords: 'fts5 fts rebuild search index repair'
            },
            {
              id: 'cache-clear',
              name: 'Cache — "Clear" button',
              level: 'optional',
              description: 'Deletes cached book covers and descriptions stored in the database. Books, accounts, and reading progress stay untouched, and covers load fresh on demand.',
              advice: 'Useful after updating covers inside book files or to free up space in the database.',
              keywords: 'cache clear flush cache-clear covers annotations sqlite'
            },
            {
              id: 'server-restart',
              name: '"Restart" button',
              level: 'optional',
              description: 'Cleanly restarts the server process. The page reloads automatically a few seconds later.',
              keywords: 'restart reboot server process'
            }
          ],
          callouts: []
        }
      ]
    },

    sources: {
      title: 'Book sources',
      navTitle: 'Book sources',
      summary: 'Tell the server where your books live — regular folders, INPX archives, or Calibre libraries — and set up automatic updates and PDF/DJVU cover tools.',
      leadNote: 'Most people only visit this page during initial setup or when adding a new book collection.',
      subsections: [
        {
          id: 'sources',
          tabLabel: 'Sources',
          title: 'Adding and managing book sources',
          intro: 'Enter the path to a folder or archive — the server checks that it can read the path and detects the source type automatically.',
          screenshotId: 'sources',
          illustrationCaption: 'The Sources tab: connected folders and archives with update and edit buttons, plus the form for adding a new source.',
          illustrationAlt: 'Screenshot of the Sources tab showing configured book collections, row actions, and the Add source form.',
          options: [
            {
              id: 'source-inpx',
              name: 'INPX archive',
              level: 'core',
              description: 'Connects ready-made INPX library collections (.inpx index plus ZIP archives) without unpacking books onto disk.',
              keywords: 'inpx zip archive collection source'
            },
            {
              id: 'source-folder',
              name: 'Book folder',
              level: 'core',
              description: 'Scans a regular folder of FB2, EPUB, PDF, DJVU, MOBI, and other books, reading their titles, authors, and covers.',
              advice: 'Ideal for a personal directory where you simply drop newly downloaded books.',
              keywords: 'folder directory fb2 epub pdf djvu local files fbd sidecars'
            },
            {
              id: 'source-calibre',
              name: 'Calibre library',
              level: 'optional',
              description: 'Reads your existing Calibre library directly, preserving series, tags, ratings, and covers.',
              advice: 'If you manage books in Calibre, use this instead of a plain folder — it is far more accurate.',
              keywords: 'calibre metadata.db tags formats'
            },
            {
              id: 'source-metabib',
              name: 'Metabib collection',
              level: 'advanced',
              description: 'Connects external book collections that come with a Metabib metadata index.',
              advice: 'Only needed if you already have a Metabib archive.',
              keywords: 'metabib jsonl archive metadata source'
            },
            {
              id: 'docker-paths',
              name: 'Paths when running in Docker',
              level: 'core',
              description: 'With /volume1/books:/library:ro mounted, enter /library for the folder or /library/books.inpx for a file named books.inpx inside it. When editing a source, click “Check” to verify access.',
              keywords: 'docker volume path container mount library'
            },
            {
              id: 'source-inline-edit',
              name: 'Inline editing, path check, and pause toggle',
              level: 'core',
              description: 'Click "Edit" on any row to rename the source, update its folder or archive path, verify access with "Check", or adjust options without recreating it. Use the On/Off switch to temporarily hide a source without removing it.',
              advice: 'Handy when moving a folder to another drive or pausing one collection for a while.',
              keywords: 'edit inline check path enable disable pause source'
            },
            {
              id: 'source-delete',
              name: '"Update", "Full", and safe deletion',
              level: 'core',
              description: '“Update” checks for changes. “Full” rereads the entire source. Removing a source leaves files on disk. Progress and notes become available again when the server can match the books during reindexing.',
              advice: 'Use "Update" for routine additions and "Full" only after editing details inside existing files.',
              keywords: 'delete source reindex full incremental reattach safety'
            },
            {
              id: 'fast-scan',
              name: 'Fast scan (filenames only)',
              level: 'optional',
              description: 'For folders without INPX, skips opening files and takes the author and title straight from each filename.',
              advice: 'Much faster for huge folders on slow drives, though genres, series, and languages are skipped.',
              keywords: 'fastScan fast scan mtime nas smb filenames'
            },
            {
              id: 'folder-series',
              name: 'Series = folder (comics, manga)',
              level: 'optional',
              description: 'Uses the parent subfolder name as the series and reads the volume number from the filename.',
              advice: 'Great for comics, manga, or book cycles organized manually into subfolders.',
              keywords: 'folder_series subfolder series directory comics manga'
            },
            {
              id: 'calibre-tags',
              name: 'Calibre tags',
              level: 'optional',
              description: 'Choose how to treat tags from Calibre: show them as genres, use them for search only, or ignore them.',
              advice: 'Pick "search only" if your Calibre tags include personal notes like "to read".',
              keywords: 'calibre_tags tags genres keywords ignore'
            },
            {
              id: 'convert-calibre',
              name: 'Convert to Calibre',
              level: 'optional',
              description: 'Appears on a regular folder if a Calibre database is found inside, upgrading it to native Calibre mode while keeping reading progress.',
              keywords: 'convert calibre metadata.db upgrade source'
            }
          ],
          callouts: [
            {
              type: 'info',
              text: 'If a "Needs attention" report appears after a scan, open it to see unreadable files or books with missing titles.'
            }
          ]
        },
        {
          id: 'automation',
          tabLabel: 'Automation',
          title: 'Automatic folder updates and schedule',
          intro: 'Let the server notice newly added books on its own or check on a timer so you do not have to click "Update" manually.',
          screenshotId: 'sources-automation',
          illustrationCaption: 'The Automation tab: folder watching with a quiet period on the left, and the scan schedule with run history on the right.',
          illustrationAlt: 'Screenshot of the Automation tab showing folder watch settings, scan schedule options, and past run history.',
          options: [
            {
              id: 'folder-watch',
              name: 'Watch folder sources',
              level: 'optional',
              description: 'Automatically updates the catalog whenever you copy or change files in a watched folder or Calibre library.',
              advice: 'Handy if you drop new books in regularly. Not needed for static INPX archives.',
              keywords: 'folder watch auto scan watcher directory'
            },
            {
              id: 'quiet-window',
              name: 'Quiet period before indexing',
              level: 'optional',
              description: 'How many seconds to wait after the last file change so scanning does not start halfway through copying a large batch.',
              advice: 'Keep 30–60 seconds for local drives, or raise to 3–5 minutes when copying over a slow network.',
              keywords: 'quietSec quiet window debounce delay folder watch'
            },
            {
              id: 'scan-schedule',
              name: 'Scan schedule',
              level: 'optional',
              description: 'Checks your sources on a timer: every few hours, once a day at a set time, or on chosen weekdays.',
              advice: 'Best choice for network drives (SMB/NFS) where automatic folder watching may not fire.',
              keywords: 'schedule cron interval daily weekly smb nfs'
            },
            {
              id: 'scan-kind',
              name: 'Scheduled scan mode',
              level: 'optional',
              description: '"Update" quickly picks up new files; "Full" re-checks every book in the source.',
              advice: '"Update" is the right choice almost every time.',
              keywords: 'incremental full scan schedule'
            },
            {
              id: 'scan-schedule-history',
              name: 'Next run and scan history',
              level: 'optional',
              description: 'Displays when the next scheduled scan will run and keeps an expandable history log showing run times, added books, and any errors.',
              keywords: 'run history schedule_log next run report'
            }
          ],
          callouts: []
        },
        {
          id: 'tools',
          tabLabel: 'Tools',
          title: 'Covers for PDF and DJVU',
          intro: 'Optional helper tools that turn the first page of PDF and DJVU files into catalog covers.',
          screenshotId: 'sources-tools',
          illustrationCaption: 'The Tools tab: availability status for PDF and DJVU cover rendering tools and the install control.',
          illustrationAlt: 'Screenshot of the Tools tab showing PDF and DJVU cover extractor status badges and install action.',
          options: [
            {
              id: 'cover-tools-status',
              name: 'PDF and DJVU tool status',
              level: 'optional',
              description: 'Shows separately whether PDF cover generation and DJVU cover generation are ready on your server.',
              advice: 'Only needed if you have PDF or DJVU books. FB2 and EPUB covers work out of the box.',
              keywords: 'pdf djvu covers status poppler pdftoppm ddjvu tools'
            },
            {
              id: 'cover-tools-install',
              name: 'One-click or manual installation',
              level: 'optional',
              description: 'Lets you install missing tools with a single button right from the admin panel, or copy the terminal command if your system requires manual installation.',
              keywords: 'install pdf djvu poppler djvulibre command setup'
            }
          ],
          callouts: []
        }
      ]
    },

    duplicates: {
      title: 'Duplicates',
      navTitle: 'Duplicates',
      summary: 'Clean up your catalog if you ended up with multiple copies of the same book in different formats or from multiple sources.',
      leadNote: 'If you do not see repeated books in your catalog, you can skip this section. Files on disk are never deleted.',
      subsections: [
        {
          id: 'duplicates',
          tabLabel: 'Duplicates',
          title: 'Finding and hiding extra copies',
          intro: 'Scanning runs only when you ask for it, so it never slows down the server in the background.',
          screenshotId: 'duplicates',
          illustrationCaption: 'The Duplicates tab: filter bar, Auto-clean summary card, and expanded groups of matching editions with hide buttons.',
          illustrationAlt: 'Screenshot of the Duplicates tab showing the filter bar, Auto-clean button, and expanded duplicate book groups.',
          options: [
            {
              id: 'dup-scan',
              name: 'Scan for duplicates and filter results',
              level: 'optional',
              description: 'Finds books with the same author and title, shows when you last scanned, and lets you filter the groups. Each group displays format, file size, language, and source for every copy.',
              keywords: 'duplicates scan find groups editions filter'
            },
            {
              id: 'dup-auto-clean',
              name: 'Auto-clean duplicates',
              level: 'optional',
              description: 'Keeps the best copy in each group by format priority (EPUB → FB2 → MOBI → DJVU → PDF → DOC → TXT), then newer source, and hides the rest.',
              advice: 'Saves hours on large archives with thousands of repeated titles.',
              keywords: 'auto-clean automatic best copy duplicates format priority'
            },
            {
              id: 'dup-manual-suppress',
              name: 'Hide individual copies manually',
              level: 'optional',
              description: 'Expand any group and hide only the specific editions you do not want in the catalog.',
              advice: 'Handy when you want to pick a favorite translation yourself.',
              keywords: 'suppress hide manual copy edition'
            }
          ],
          callouts: [
            {
              type: 'tip',
              text: 'Your files and archives on disk are never deleted or modified — extra copies are simply hidden from the catalog.'
            }
          ]
        },
        {
          id: 'suppressed',
          tabLabel: 'Suppressed',
          title: 'Restoring hidden books',
          intro: 'Every hidden copy is listed here, grouped by author, so you can undo any cleanup at any time.',
          screenshotId: 'duplicates-suppressed',
          illustrationCaption: 'The Suppressed tab: hidden books grouped by author with reason tags and Restore buttons.',
          illustrationAlt: 'Screenshot of the Suppressed tab listing hidden editions grouped by author with reason badges and restore controls.',
          options: [
            {
              id: 'suppressed-reasons',
              name: 'Automatic vs. manual hiding',
              level: 'optional',
              description: 'Shows whether each book was hidden by Auto-clean or manually by an admin — useful if a reader cannot find a specific edition.',
              keywords: 'suppressed hidden auto_clean user reason author'
            },
            {
              id: 'suppressed-restore',
              name: 'Restore one book or Restore All',
              level: 'optional',
              description: 'Immediately brings a single edition or every hidden book back into the active catalog in one click.',
              keywords: 'restore unsuppress undo all suppressed'
            }
          ],
          callouts: [
            {
              type: 'tip',
              text: 'Restored books return to the catalog and search right away — no rescan is required.'
            }
          ]
        }
      ]
    },

    content: {
      title: 'Content',
      navTitle: 'Content',
      summary: 'Choose what readers see in the catalog: hide languages and genres nobody reads, pick the default language for e-readers, and manage curated collections.',
      leadNote: 'Especially useful for huge multilingual INPX archives where hiding unread languages makes browsing much cleaner.',
      subsections: [
        {
          id: 'catalog',
          tabLabel: 'Catalog',
          title: 'Language, filters, and external reviews',
          intro: 'These choices apply to everyone using the website, guest mode, and OPDS e-readers.',
          screenshotId: 'content',
          illustrationCaption: 'The Catalog tab: default guest language, review toggles, and collapsible language and genre filter lists.',
          illustrationAlt: 'Screenshot of the Catalog tab under Content showing default language, review switches, and language and genre filters.',
          options: [
            {
              id: 'default-ui-lang',
              name: 'Default language for guests',
              level: 'core',
              description: 'Sets the fallback language for new visitors and for e-readers like KOReader that do not send a language preference.',
              advice: 'Pick English or Russian explicitly if your e-reader opens the catalog in the wrong language.',
              keywords: 'default language ui opds koreader auto ru en'
            },
            {
              id: 'excluded-languages',
              name: 'Catalog languages',
              level: 'core',
              description: 'Expand the language list, filter by name, and uncheck languages nobody in your library reads to hide them from search and browse lists.',
              advice: 'Makes large multilingual collections dramatically cleaner to browse.',
              keywords: 'languages filter hide exclude excluded_languages'
            },
            {
              id: 'excluded-genres',
              name: 'Catalog genres',
              level: 'optional',
              description: 'Hide whole categories or individual genres — for example, technical manuals, kids books, or adult sections — using the searchable accordion.',
              keywords: 'genres filter hide exclude excluded_genres categories'
            },
            {
              id: 'external-services',
              name: 'FantLab and LitRes reviews',
              level: 'optional',
              description: 'Signed-in users see ratings, reviews and links for enabled providers on book pages. Guests cannot access the FantLab and LitRes tabs.',
              advice: 'Turn both off if you want a strictly offline library with no outbound requests.',
              keywords: 'fantlab litres external links reviews services'
            },
            {
              id: 'show-deleted-books',
              name: 'Show books marked as deleted in INPX',
              level: 'advanced',
              description: 'Displays entries flagged as deleted inside INPX archives — usually outdated duplicates or broken records.',
              advice: 'Keep this off unless you are hunting for a specific missing record.',
              keywords: 'show_deleted_books deleted active_books WHERE deleted inpx sqlite index slow'
            }
          ],
          callouts: [
            {
              type: 'warning',
              text: 'Turning on deleted INPX books makes large libraries (100k+ books) noticeably slower. Keep it disabled.'
            }
          ]
        },
        {
          id: 'collections',
          tabLabel: 'Collections',
          title: 'Curated book collections',
          intro: 'Built-in and custom themed reading lists (awards, classics, top picks) automatically matched against the books in your library.',
          screenshotId: 'content-collections',
          illustrationCaption: 'The Collections tab: table of built-in and custom collections with matched book counts, Rematch button, and JSON import panel.',
          illustrationAlt: 'Screenshot of the Collections tab showing themed reading lists, matched counts, rematch button, and JSON import form.',
          options: [
            {
              id: 'collections-toggle',
              name: 'Built-in and custom lists: enable, hide, or remove',
              level: 'optional',
              description: 'Shows how many books from each list exist in your library. Toggle any collection on or off, or delete custom lists you imported.',
              advice: 'Hide lists with only 1–2 matched books so readers do not see nearly empty collections.',
              keywords: 'collections built-in enable disable delete'
            },
            {
              id: 'collections-rematch',
              name: 'Rematch all collections',
              level: 'optional',
              description: 'Re-checks every collection against your current catalog to refresh matched book counts.',
              advice: 'Click after adding a big new book source or cleaning up duplicates.',
              keywords: 'rematch collections refresh match'
            },
            {
              id: 'collections-import',
              name: 'Import a custom collection from JSON',
              level: 'optional',
              description: guide.prepare,
              advice: JSON.stringify(guide.example),
              keywords: 'collections import json custom list file'
            },
            {
              id: 'collections-fields',
              name: 'How to fill in the book list',
              level: 'optional',
              description: guide.identity + ' ' + guide.books,
              advice: guide.optional,
              keywords: 'slug title author items description display_order year note'
            },
            {
              id: 'collections-check',
              name: 'How to check an uploaded collection',
              level: 'optional',
              description: guide.check,
              advice: guide.missing,
              keywords: 'collection missing author match'
            }
          ],
          callouts: []
        }
      ]
    },

    conversion: {
      title: 'Conversion',
      navTitle: 'Conversion',
      summary: 'Choose which download formats to offer, how files are named, and how the built-in converter prepares FB2 books for Kindle, Kobo, and other e-readers.',
      leadNote: 'If you read in the browser, the Android app, or download standard FB2 and EPUB files, the defaults already work great.',
      subsections: [
        {
          id: 'delivery',
          tabLabel: 'Download',
          title: 'Formats, file names, and FB2 compatibility',
          intro: 'These rules apply everywhere a book is delivered: website downloads, Android app, OPDS, Telegram bot, and email to e-reader.',
          screenshotId: 'conversion',
          illustrationCaption: 'The Download tab: allowed download formats, filename template with live example, and FB2 compatibility switches.',
          illustrationAlt: 'Screenshot of the Download tab showing download format chips, filename template preview, and FB2 compatibility options.',
          options: [
            {
              id: 'allowed-formats',
              name: 'Download formats',
              level: 'optional',
              description: 'Pick which formats (FB2, EPUB, KEPUB, AZW3, KFX, MOBI, PDF, etc.) appear in download menus.',
              advice: 'Turn off formats nobody uses to keep the download menu short and clear.',
              keywords: 'formats download epub kepub azw3 kfx fb2 mobi pdf disabled_download_formats'
            },
            {
              id: 'filename-template',
              name: 'File names',
              level: 'optional',
              description: 'Pick a ready-made naming style (such as "Author — Title") or write your own pattern with series and volume number — a live example updates as you type.',
              advice: 'If Kindle rejects attachments with non-Latin characters, keep the transliterated style.',
              keywords: 'filename template download_filename_template %Author% %Title% %Series% %SeriesNo%'
            },
            {
              id: 'fb2-webp-images',
              name: 'Images in FB2 for older e-readers',
              level: 'optional',
              description: 'Automatically converts modern WebP images inside FB2 files into standard PNG so older e-readers can display them.',
              advice: 'Turn on only if an older e-reader shows blank boxes instead of covers or illustrations.',
              keywords: 'webp images fb2 fb2_webp_images old reader pocketbook cover transcode'
            },
            {
              id: 'overwrite-fb2-info',
              name: 'Update book title and series inside FB2 files',
              level: 'optional',
              description: 'Writes the clean title, author, series, and genres from your catalog into the downloaded FB2 file without changing the original archive on disk.',
              advice: 'Manual edits are included in FB2 and EPUB downloads even when this setting is off.',
              keywords: 'overwrite_fb2_info title-info metadata fb2 header series'
            }
          ],
          callouts: []
        },
        {
          id: 'converter',
          tabLabel: 'Converter',
          title: 'Built-in book converter and live preview',
          intro: 'Converts FB2 books for Kindle, Kobo, EPUB, and PDF. All 10 setting groups sit on the left with a live preview pane right beside them.',
          screenshotId: 'conversion-converter',
          illustrationCaption: 'The Converter tab: fbc version and update strip at the top, collapsible layout setting groups on the left, and live book preview on the right.',
          illustrationAlt: 'Screenshot of the Converter tab showing the fbc update bar, layout option groups on the left, and live preview pane on the right.',
          options: [
            {
              id: 'fbc-binary',
              name: 'Converter version and updates (fbc)',
              level: 'optional',
              description: 'The top strip shows the installed converter version and lets you check GitHub for updates, install a newer release, or restore the built-in version in one click.',
              keywords: 'fbc fb2cng binary update github reset version'
            },
            {
              id: 'fbc-live-preview',
              name: 'Live Preview pane',
              level: 'optional',
              description: 'Pick the built-in sample or any FB2 book from your library on the right, choose a format, run the preview, and browse the resulting chapters before saving.',
              advice: 'Always test changes in the preview pane before saving them for the whole library.',
              keywords: 'preview live preview test book conversion chapters'
            },
            {
              id: 'fbc-text',
              name: 'Text and structure',
              level: 'optional',
              description: 'Controls popup footnotes, synopsis, table of contents, word hyphenation, drop caps, and whether books open at the cover or chapter 1.',
              keywords: 'text structure footnotes annotation toc hyphens dropcaps transliterate page_map open_from_cover'
            },
            {
              id: 'fbc-templates',
              name: 'Title and author templates',
              level: 'advanced',
              description: 'Customize how titles and author names are written inside converted books — for example, adding series and volume number to titles on Kindle.',
              keywords: 'templates metadata go template kindle series title creator'
            },
            {
              id: 'fbc-fix',
              name: 'Fixes for old FB2 files',
              level: 'optional',
              description: 'Cleans up punctuation in older FB2 files automatically — proper dashes, direct speech, and dialogue indents.',
              keywords: 'fix old fb2 dashes speech dialogue typography'
            },
            {
              id: 'fbc-images',
              name: 'Images and cover',
              level: 'advanced',
              description: 'Resize and compress illustrations for your e-reader screen, convert images to grayscale for E-Ink, or simplify formats for older devices.',
              advice: 'Grayscale mode shrinks book file sizes noticeably on black-and-white E-Ink readers.',
              keywords: 'images cover jpeg dpi screen grayscale svg resize'
            },
            {
              id: 'fbc-fonts',
              name: 'Fonts',
              level: 'advanced',
              description: 'Choose font families and sizes for body text, headings, and drop caps, or upload your own font files to embed inside books.',
              keywords: 'fonts ttf otf embed family dropcap'
            },
            {
              id: 'fbc-css',
              name: 'Custom styles (CSS)',
              level: 'advanced',
              description: 'Edit the full stylesheet directly if you know CSS and want complete control over book typography.',
              keywords: 'css custom stylesheet layout'
            },
            {
              id: 'fbc-vignettes',
              name: 'Vignettes',
              level: 'optional',
              description: 'Adds decorative dividers above chapters and at section ends — choose built-in ornaments or upload your own images.',
              keywords: 'vignettes ornaments dividers chapters'
            },
            {
              id: 'fbc-kindle',
              name: 'Kindle options',
              level: 'optional',
              description: 'Compression settings specifically for Amazon Kindle KFX and AZW3 files.',
              advice: 'Skip if you do not read on a Kindle.',
              keywords: 'kindle kfx azw3 azw8 compression amazon'
            },
            {
              id: 'fbc-pdf',
              name: 'PDF options',
              level: 'optional',
              description: 'Adds a subtle page frame to PDF files so readers do not crop page margins too aggressively.',
              advice: 'Only needed if you convert FB2 books to PDF.',
              keywords: 'pdf frame page margins'
            },
            {
              id: 'fbc-md',
              name: 'Markdown',
              level: 'advanced',
              description: 'Choose how images are handled when exporting books to Markdown (for example, for note-taking apps).',
              keywords: 'markdown md images obsidian export'
            }
          ],
          callouts: [
            {
              type: 'info',
              text: 'Before saving, the server automatically checks your settings so a typo cannot break book conversion.'
            }
          ]
        }
      ]
    },

    users: {
      title: 'Users',
      navTitle: 'Users',
      summary: 'Create accounts for family and friends, review each reader’s activity log and books, control email and Telegram bot permissions, and configure guest access, invites, or SSO.',
      leadNote: 'If you are the only person using a private server, you can skip this section.',
      subsections: [
        {
          id: 'users',
          tabLabel: 'Users → Account',
          title: 'People directory and account settings',
          intro: 'Click any person on the left to update their role, password, contact details, or delivery permissions.',
          screenshotId: 'users',
          illustrationCaption: 'The Users → Account view: search and filters at the top, account directory on the left, and the selected user’s account form on the right.',
          illustrationAlt: 'Screenshot of the Users tab with the Account subtab open: user directory on the left and account settings on the right.',
          options: [
            {
              id: 'users-search-add',
              name: 'Search, filters, and "New user" form',
              level: 'core',
              description: 'Filter accounts by username, role, or status (active or blocked), and open the collapsible form to create a new user with a username, password, and role.',
              advice: 'The fastest way to set up accounts for family members in a private home library.',
              keywords: 'add user create account role admin search filter'
            },
            {
              id: 'user-account-perms',
              name: 'Role, password, email, and delivery permissions',
              level: 'core',
              description: 'Change role or set a new password, edit account email, e-reader email, and Telegram ID, and individually toggle access to the Telegram bot and email delivery.',
              advice: 'Also the place to manually set a new password if someone forgets theirs.',
              keywords: 'account password email ereader telegram id permissions telegramBotAllowed ereaderEmailAllowed'
            },
            {
              id: 'user-danger-zone',
              name: 'Danger Zone: block or delete an account',
              level: 'core',
              description: 'Blocking pauses sign-in without losing shelves or progress. Deleting permanently removes the account along with its reading history, ratings, notes, and mobile app sessions.',
              advice: 'Use Block for temporary pauses; Delete only when the account is no longer needed.',
              keywords: 'block unblock delete user danger zone cascade tokens'
            }
          ],
          callouts: []
        },
        {
          id: 'users-activity',
          tabLabel: 'Users → Activity log',
          title: 'Reader activity log',
          intro: 'Shows a chronological log for the selected person: sign-ins, opened books, finished books, downloads, and email deliveries.',
          screenshotId: 'users-activity',
          illustrationCaption: 'The Activity log subtab: timestamped history of sign-ins, opened books, downloads, and e-reader deliveries for the selected user.',
          illustrationAlt: 'Screenshot of the Activity log subtab inside the user inspector showing recent sign-ins, reads, and downloads.',
          options: [
            {
              id: 'user-activity-events',
              name: 'Sign-in and book activity history',
              level: 'optional',
              description: 'Records each sign-in, opened book, finished or unmarked book, file download (with format), and email sent to an e-reader.',
              keywords: 'activity log audit login open download send read history'
            },
            {
              id: 'user-activity-times',
              name: 'Local timestamps and history depth',
              level: 'optional',
              description: 'Timestamps automatically display in your browser’s local time zone, keeping up to 500 recent entries per user with book title snapshots preserved.',
              keywords: 'local time timezone 500 entries user_activity_log history'
            }
          ],
          callouts: []
        },
        {
          id: 'users-books',
          tabLabel: 'Users → Books',
          title: 'Selected user’s books',
          intro: 'Three quick tabs show what the person is currently reading, has finished, or recently downloaded.',
          screenshotId: 'users-books',
          illustrationCaption: 'The Books subtab: segmented switcher for Reading now, Read books, and Downloaded books with counts and progress.',
          illustrationAlt: 'Screenshot of the Books subtab inside the user inspector displaying Reading now, Read, and Downloaded book tabs.',
          options: [
            {
              id: 'user-books-reading',
              name: 'Reading now',
              level: 'optional',
              description: 'Books currently in progress along with reading percentage and open count.',
              keywords: 'reading now progress books user'
            },
            {
              id: 'user-books-read',
              name: 'Read books',
              level: 'optional',
              description: 'Completed books along with the date each title was marked as finished.',
              keywords: 'read finished books date user'
            },
            {
              id: 'user-books-downloaded',
              name: 'Downloaded books',
              level: 'optional',
              description: 'Recently downloaded books showing the chosen file format and download date.',
              keywords: 'downloaded books format history user'
            }
          ],
          callouts: []
        },
        {
          id: 'users-access',
          tabLabel: 'Access & sign-up',
          title: 'Guest access, invites, and bot protection',
          intro: 'Decide what visitors without an account can do and how new readers can join.',
          screenshotId: 'users-access',
          illustrationCaption: 'The Access & sign-up tab: anonymous browsing switches, self-registration with a shareable invite link, and bot protection.',
          illustrationAlt: 'Screenshot of the Access & sign-up tab showing anonymous access switches, invite link controls, and reCAPTCHA.',
          options: [
            {
              id: 'anonymous-access',
              name: 'Anonymous access',
              level: 'optional',
              description: 'Choose whether guests can browse the catalog, read in the browser, download books, or use OPDS (reading requires catalog access). Turning on "Samples only" limits guest reading on the main site and /lite to a native format-preserving sample of the opening 10% of the book (up to 25,000 characters) for FB2, FBZ, EPUB, and TXT (including .zip), keeping original formatting, cover, referenced images, and referenced footnotes for FB2/EPUB (with TXT wrapped as FB2), while disabling all guest downloads — direct, batch, OPDS, and unlinked Telegram bot users.',
              advice: 'For a catalog-only library, turn off reading, downloads, and OPDS. The server asks search engines to skip indexing. Anyone with a link can still visit public pages. Guests loading many covers and annotations may receive HTTP 429. Behind a reverse proxy, set TRUST_PROXY to the trusted proxy address to avoid sharing a limit across guests. Without "Samples only", the browser receives the full book when reading even if the download button is hidden; with it enabled, full reading and every download require sign-in (and a linked account in Telegram).',
              keywords: 'anonymous guest catalog reading samples preview excerpt download opds telegram lan public anonymous_samples_only'
            },
            {
              id: 'self-register-invites',
              name: 'Self-registration and invite link',
              level: 'optional',
              description: 'Allow open sign-up or require a secret invite code. Generate a code in one click and copy a ready-to-share registration link for friends. You can also enable simplified passwords for regular users (at least 4 ASCII characters with no case or digit requirements); administrators always require strong passwords. If a local password is weak or its strength is unknown, set a new strong password before promoting the user. OIDC sign-in also defers promotion until this password is changed.',
              advice: 'Handy for inviting family and friends so they can choose their own passwords.',
              keywords: 'self registration invite token link register signup password simplified relaxed'
            },
            {
              id: 'recaptcha',
              name: 'Bot protection (reCAPTCHA)',
              level: 'advanced',
              description: 'Adds a "not a robot" check to sign-up forms if your library is open to the public internet.',
              keywords: 'recaptcha captcha bots spam public server'
            }
          ],
          callouts: []
        },
        {
          id: 'users-sso',
          tabLabel: 'SSO (OIDC)',
          title: 'Single Sign-On (SSO)',
          intro: 'Only needed if you already run an identity server like Authelia, Authentik, or Keycloak.',
          screenshotId: 'users-sso',
          illustrationCaption: 'The SSO (OIDC) tab: identity provider connection fields, username and admin group mapping, and sign-up policies.',
          illustrationAlt: 'Screenshot of the SSO (OIDC) tab showing provider configuration, role mapping, and login policies.',
          options: [
            {
              id: 'oidc-provider',
              name: 'Identity provider connection',
              level: 'advanced',
              description: 'Core sign-in details for your SSO server (provider address, client credentials, and callback address).',
              advice: 'Most home libraries can safely ignore this tab.',
              keywords: 'oidc sso issuer client id secret redirect authelia authentik keycloak'
            },
            {
              id: 'oidc-mapping',
              name: 'Username and admin group mapping',
              level: 'advanced',
              description: 'Choose which profile field supplies the username and which group automatically grants administrator access.',
              keywords: 'oidc claim scopes admin group mapping'
            },
            {
              id: 'oidc-policy',
              name: 'Sign-up restrictions',
              level: 'advanced',
              description: 'Optionally disable local registration while SSO is active or require a verified email address.',
              keywords: 'blockLocalRegister requireEmailVerified policy oidc sso'
            }
          ],
          callouts: [
            {
              type: 'tip',
              text: 'Local administrator password sign-in always stays available as a fallback, and Android app sessions continue working independently.'
            }
          ]
        }
      ]
    },

    smtp: {
      title: 'Mail',
      navTitle: 'Mail',
      summary: 'Connect an outgoing mailbox to send books directly to Kindle or PocketBook and let readers reset forgotten passwords by email.',
      leadNote: 'If you download books directly and reset passwords manually under "Users", you do not need to set up mail.',
      illustrationCaption: 'The Mail screen: outgoing mail server fields, Test connection button, and password recovery settings.',
      illustrationAlt: 'Screenshot of the Mail admin screen showing outgoing mail server fields, the Test connection button, and password recovery controls.',
      subsections: [
        {
          id: 'smtp-server',
          tabLabel: '',
          title: 'Mailbox connection',
          intro: 'Enter the outgoing mail details for the account the server should send from (Gmail, Fastmail, Yandex, or your own mail server).',
          options: [
            {
              id: 'smtp-connection',
              name: 'Mail server, port, and secure connection',
              level: 'optional',
              description: 'Your mail provider’s outgoing server address and port (typically 465 with secure connection or 587).',
              keywords: 'smtp host port 465 587 ssl tls starttls mail'
            },
            {
              id: 'smtp-auth-from',
              name: 'Username, password, and From address',
              level: 'optional',
              description: 'Mailbox login credentials and the sender address shown in outgoing emails. Your password is stored encrypted.',
              advice: 'Gmail and similar services require an App Password. For Send to Kindle, add the From address to Amazon’s Approved Personal Document E-mail List.',
              keywords: 'username app password from sender kindle approved list'
            },
            {
              id: 'smtp-test',
              name: '"Test connection" button',
              level: 'optional',
              description: 'Tests the mail server right away and shows a clear error message if the password or port is wrong.',
              advice: 'Always click it after saving to make sure delivery works.',
              keywords: 'test connection smtp check mail delivery'
            }
          ],
          callouts: [
            {
              type: 'tip',
              text: 'Once mail is configured, "Send to e-reader" works automatically on both the website and the Android app for anyone with permission enabled under "Users".'
            }
          ]
        },
        {
          id: 'password-reset',
          tabLabel: '',
          title: 'Password recovery',
          intro: 'Lets readers reset a forgotten password themselves using a one-time link sent to their email.',
          options: [
            {
              id: 'password-reset-toggle',
              name: 'Enable password recovery',
              level: 'optional',
              description: 'Shows the "Forgot password?" link on the sign-in screen. Readers need an email address saved in their profile.',
              keywords: 'password reset forgot recovery email'
            },
            {
              id: 'public-base-url',
              name: 'Public site URL',
              level: 'optional',
              description: 'The web address you use to open your library (for example, https://books.example.com) so links inside reset emails open properly.',
              advice: 'Be sure to fill this in if your library sits behind a domain or reverse proxy.',
              keywords: 'publicBaseUrl reverse proxy nginx caddy domain link'
            }
          ],
          callouts: []
        }
      ]
    },

    telegram: {
      title: 'Telegram bot',
      navTitle: 'Telegram bot',
      summary: 'Connect your own Telegram bot so readers can search and download books inside Telegram and receive new-book announcements.',
      leadNote: 'If you do not use Telegram for reading, simply leave the bot turned off.',
      subsections: [
        {
          id: 'connection',
          tabLabel: 'Connection & access',
          title: 'Connecting the bot and setting access',
          intro: 'Create a bot in @BotFather, paste the token here, and decide who is allowed to message it.',
          screenshotId: 'telegram',
          illustrationCaption: 'The Connection & access tab: running status indicator, bot token field, access mode selector, and allowed Telegram IDs.',
          illustrationAlt: 'Screenshot of the Connection & access tab under Telegram bot showing token setup and access controls.',
          options: [
            {
              id: 'tg-token-enable',
              name: '@BotFather token and "Verify token" button',
              level: 'optional',
              description: 'Shows whether the bot is currently running. Paste your @BotFather token, turn the bot on, and click "Verify token" to confirm the connection.',
              keywords: 'telegram bot botfather token enable verify token test'
            },
            {
              id: 'tg-access-mode',
              name: 'Who can use the bot',
              level: 'optional',
              description: 'Choose between Allowed IDs or linked accounts, Linked accounts only (respecting per-user switches in "Users"), or Open to everyone.',
              advice: 'Pick one of the first two for a private library; use Open only for a public catalog.',
              keywords: 'access mode whitelist_or_linked linked_only open privacy telegram'
            },
            {
              id: 'tg-allowed-ids',
              name: 'Allowed Telegram IDs',
              level: 'optional',
              description: 'Numeric Telegram user IDs that can use the bot right away without linking a website account first.',
              keywords: 'telegram id whitelist allowed users'
            },
            {
              id: 'tg-custom-api',
              name: 'Custom Bot API URL',
              level: 'advanced',
              description: 'Connects the bot to a self-hosted Telegram Bot API server instead of Telegram’s standard cloud.',
              advice: 'Only needed if you send book files larger than 50 MB or route through your own gateway.',
              keywords: 'custom bot api url 50mb limit local proxy telegram'
            }
          ],
          callouts: []
        },
        {
          id: 'templates',
          tabLabel: 'Texts & announcements',
          title: 'Bot profile, greeting, and new-book announcements',
          intro: 'Customize what people see in the bot profile, how it greets new chats, and how it announces fresh arrivals.',
          screenshotId: 'telegram-templates',
          illustrationCaption: 'The Texts & announcements tab: bot bio and /start greeting on the left, and new-book announcements with test send on the right.',
          illustrationAlt: 'Screenshot of the Texts & announcements tab showing profile descriptions, welcome message, and announcement template.',
          options: [
            {
              id: 'tg-profile-desc',
              name: 'Bot profile descriptions',
              level: 'optional',
              description: 'Full description (shown before someone clicks Start) and short bio — synced straight to your bot’s Telegram profile.',
              keywords: 'profile description bio about telegram bot'
            },
            {
              id: 'tg-welcome-buttons',
              name: '/start greeting and link buttons',
              level: 'optional',
              description: 'Custom welcome message when someone starts the bot plus clickable link buttons underneath (such as a shortcut to your web catalog).',
              keywords: 'welcome start greeting buttons links telegram inline'
            },
            {
              id: 'tg-announcements',
              name: 'New-book announcements and "Test announcement"',
              level: 'optional',
              description: 'Automatically notifies readers when new books arrive using your custom message template and buttons. Click "Test announcement" to preview it safely in your own chat.',
              keywords: 'announcements new books template test announcement telegram'
            }
          ],
          callouts: []
        }
      ]
    },

    appearance: {
      title: 'Appearance',
      navTitle: 'Appearance',
      summary: 'Manage theme sets and automatic calendar switching, and customize your library name and home page.',
      leadNote: 'If you like the built-in look and default name, you can leave everything here as is.',
      subsections: [
        {
          id: 'themes',
          tabLabel: 'Themes & schedule',
          title: 'Theme sets and automatic switching',
          intro: 'Keep several independent themes (such as Main, Winter, and Autumn), preview them privately before publishing, or switch them automatically.',
          screenshotId: 'appearance',
          illustrationCaption: 'The Themes & schedule tab: theme set cards with Preview and Activate controls, plus the automatic rotation and calendar schedule.',
          illustrationAlt: 'Screenshot of the Themes & schedule tab under Appearance showing theme cards and schedule settings.',
          options: [
            {
              id: 'theme-sets',
              name: 'Theme sets: create, "Preview", reorder, and "Activate"',
              level: 'optional',
              description: 'Create, duplicate, reorder, or delete theme sets. "Preview" shows a theme only to you as admin, while "Activate" publishes it for everyone.',
              advice: 'Always check your changes in Preview before activating a theme for all readers.',
              keywords: 'themes sets preview activate duplicate reorder'
            },
            {
              id: 'theme-open-editor',
              name: 'Customizing a look in the Theme Editor',
              level: 'optional',
              description: 'Click "Edit" on the Main look or any saved set to open the full four-tab Theme Editor for colors, backgrounds, fallback covers, logos, and visual effects.',
              keywords: 'theme editor edit colors background logo effects',
              targetSection: 'theme-editor'
            },
            {
              id: 'theme-schedule',
              name: 'Automatic rotation and calendar schedule',
              level: 'optional',
              description: 'Rotates themes on a repeating timer (with or without the Main look) or activates seasonal themes between chosen calendar dates. After a manual override, "Resume schedule" returns to automatic switching.',
              keywords: 'schedule rotate calendar seasonal dates auto switch includeBase'
            }
          ],
          callouts: [
            {
              type: 'info',
              text: 'Custom themes never affect /lite mode, keeping dedicated E-Ink readers fast and crisp.'
            }
          ]
        },
        {
          id: 'site',
          tabLabel: 'Site & home',
          title: 'Library name and home page',
          intro: 'Shared across all themes so switching themes never resets your site title.',
          screenshotId: 'appearance-site',
          illustrationCaption: 'The Site & home tab: library name, home page subtitle, newest books count, project logo and Android app QR code.',
          illustrationAlt: 'Screenshot of the Site & home tab showing site title, home subtitle, newest books count, project logo and Android QR code.',
          options: [
            {
              id: 'site-identity',
              name: 'Site name and home subtitle',
              level: 'core',
              description: 'Shown in the top header, browser tabs, outgoing emails, and on the home page.',
              keywords: 'site name siteName homeSubtitle branding title'
            },
            {
              id: 'home-newest-count',
              name: 'Number of books in "New" on the home page',
              level: 'optional',
              description: 'Controls how many recent additions appear in the home page newest shelf (from 1 to 200).',
              keywords: 'newest count home page homeNewestCount'
            },
            {
              id: 'show-project-logo',
              name: 'Project logo',
              level: 'optional',
              description: 'Adds a logo at the bottom of the sidebar linking to the INPX Library Server site with documentation and source code.',
              advice: 'Off by default. You can show the project logo and app QR code independently.',
              keywords: 'INPX Library Server GitHub'
            },
            {
              id: 'show-app-download',
              name: 'Android app QR download widget',
              level: 'optional',
              description: 'Shows the download link and QR code for the INPX Book Reader Android app in the sidebar.',
              advice: 'Hide this if none of your readers use Android.',
              keywords: 'android qr app download widget showAppDownload'
            }
          ],
          callouts: []
        }
      ]
    },

    'theme-editor': {
      title: 'Theme editor',
      navTitle: 'Theme editor',
      summary: 'Fine-tune every detail of a theme set: colors, frosted panels, wallpaper, fallback book cover, logo, header banner, and visual effects.',
      leadNote: 'Open this page by clicking "Edit" on any theme card under "Appearance". Saved theme sets show a collapsible "Set properties" panel at the top (name, calendar dates, duplicate, and reset to main look), and any edits bring up a live preview bar so readers see nothing until you click "Save".',
      subsections: [
        {
          id: 'theme-editor-style',
          tabLabel: 'Interface style',
          title: 'Colors, frosted panels, corners, and typography',
          intro: 'Shapes the overall feel of the site, from color palettes and readability checks to panel translucency and fonts.',
          screenshotId: 'appearance-theme-style',
          illustrationCaption: 'The Interface style tab: ready-made palettes, Dark and Light color cards with readability badges, glass sliders, corners, shadows, and fonts.',
          illustrationAlt: 'Screenshot of the Interface style tab in the Theme Editor showing color palettes, glass opacity controls, shapes, and typography.',
          options: [
            {
              id: 'te-color-palettes',
              name: 'Ready-made palettes and colors from background',
              level: 'optional',
              description: 'Pick a built-in color scheme in one click or enable automatic color matching from your uploaded background picture (with a refresh button to recalculate).',
              advice: 'Starting from a ready-made palette and tweaking just the accent color is the quickest way to get a cohesive look.',
              keywords: 'colors palette presets dynamic theme background match'
            },
            {
              id: 'te-dark-light-colors',
              name: 'Dark and light palettes with readability checks',
              level: 'optional',
              description: 'Adjust panel surface, text, muted text, links, and accent independently for dark and light modes. Any color can stay on Auto, and live contrast badges warn if text becomes hard to read.',
              keywords: 'dark light palette wcag contrast auto accent links'
            },
            {
              id: 'te-glass-panels',
              name: 'Panel opacity and blur',
              level: 'optional',
              description: 'Sliders control how much of your background image shows through cards and sidebars, and how softly the backdrop blurs behind them.',
              keywords: 'glass opacity blur frosted panels translucency'
            },
            {
              id: 'te-shape-shadows',
              name: 'Corner rounding and shadows',
              level: 'optional',
              description: 'Choose crisp, medium, or soft rounded corners (plus a fine scale slider) and card shadow depth with a live sample.',
              keywords: 'corner radius shadows shape roundness'
            },
            {
              id: 'te-typography-density',
              name: 'Fonts and UI density',
              level: 'optional',
              description: 'Pick an interface font or upload your own font file, adjust base text size and heading scale, and switch between compact, normal, or spacious density.',
              keywords: 'font woff2 ttf size headings density typography'
            }
          ],
          callouts: []
        },
        {
          id: 'theme-editor-background',
          tabLabel: 'Background & cover',
          title: 'Site wallpaper and fallback cover designer',
          intro: 'Add a full-page background photo and design a clean cover for books that do not include their own cover image.',
          screenshotId: 'appearance-theme-background',
          illustrationCaption: 'The Background & cover tab: wallpaper upload with blur and tint controls, plus the live fallback cover designer.',
          illustrationAlt: 'Screenshot of the Background & cover tab showing site wallpaper controls and the fallback book cover designer.',
          options: [
            {
              id: 'te-site-background',
              name: 'Site wallpaper, blur, and tint overlay',
              level: 'optional',
              description: 'Upload a background image, then tune its blur, overlay strength, framing size and position, and separate overlay tint colors for dark and light modes.',
              advice: 'A gentle blur and subtle tint keep text and book covers easy to read over busy photos.',
              keywords: 'background wallpaper blur overlay tint size position'
            },
            {
              id: 'te-fallback-cover',
              name: 'Fallback cover designer',
              level: 'optional',
              description: 'Upload a custom blank cover artwork and fine-tune the title font, text color, shadow, size, and horizontal/vertical offset while watching the live sample cover update.',
              keywords: 'fallback cover designer placeholder book title font offset'
            }
          ],
          callouts: []
        },
        {
          id: 'theme-editor-brand',
          tabLabel: 'Header & logo',
          title: 'Logo, browser icon, and header banner',
          intro: 'Add your library’s own logo and optional artwork for the top header.',
          screenshotId: 'appearance-theme-brand',
          illustrationCaption: 'The Header & logo tab: logo and favicon uploads on top, with light and dark header banner settings below.',
          illustrationAlt: 'Screenshot of the Header & logo tab showing logo, favicon, and light/dark header banner upload blocks.',
          options: [
            {
              id: 'te-logo-favicon',
              name: 'Logo and browser tab icon',
              level: 'optional',
              description: 'Upload your library logo, choose whether to display it in the top header and on the sign-in screen, and upload a custom icon for browser tabs.',
              keywords: 'logo favicon icon login header brand'
            },
            {
              id: 'te-header-banner',
              name: 'Light and dark header banners',
              level: 'optional',
              description: 'Enable a decorative header banner with separate images for light and dark themes, plus controls for banner height, focal position, and scaling.',
              advice: 'Upload separate light and dark images so header titles stay crisp in both modes.',
              keywords: 'header banner light dark height position size'
            }
          ],
          callouts: []
        },
        {
          id: 'theme-editor-effects',
          tabLabel: 'Effects & manuscript',
          title: '3D book covers, seasonal decor, and manuscript texture',
          intro: 'Subtle decorative touches that give your catalog character and pair nicely with seasonal themes.',
          screenshotId: 'appearance-theme-effects',
          illustrationCaption: 'The Effects & manuscript tab: switches for 3D covers, page transitions, cover dimming, seasonal decor, and the manuscript background pattern.',
          illustrationAlt: 'Screenshot of the Effects & manuscript tab showing 3D cover, seasonal decor, and manuscript texture controls.',
          options: [
            {
              id: 'te-book-effects',
              name: '3D book covers, smooth transitions, and dark-mode cover dimming',
              level: 'optional',
              description: 'Adds subtle 3D spine depth to book covers, enables smooth page transitions, and gently dims bright white covers in dark mode.',
              advice: 'Cover dimming is especially comfortable for night reading; turn off extra animations on older devices if desired.',
              keywords: 'effects 3d books book3d transitions coverDim dim dark mode'
            },
            {
              id: 'te-seasonal-decor',
              name: 'Seasonal decor: snow, leaves, and garland',
              level: 'optional',
              description: 'Individual toggles add gentle falling snow, drifting autumn leaves, or a festive top garland — great with scheduled seasonal themes.',
              keywords: 'seasonal decor snow leaves garland winter autumn holiday'
            },
            {
              id: 'te-manuscript-wash',
              name: 'Manuscript background texture',
              level: 'optional',
              description: 'Places a faint literary text pattern behind pages with adjustable font, ink strength, text size, and your own custom background excerpt.',
              keywords: 'manuscript wash texture pattern ink excerpt background'
            }
          ],
          callouts: [
            {
              type: 'info',
              text: 'All decorative effects respect reduced-motion preferences and never load in /lite mode on E-Ink readers.'
            }
          ]
        }
      ]
    },

    events: {
      title: 'Events',
      navTitle: 'Events',
      summary: 'Server history and troubleshooting tools for finding out what happened if something stops working.',
      leadNote: 'You rarely need this page day to day — open it when mail fails to send, a folder will not scan, or an error appears.',
      illustrationCaption: 'The Events screen: diagnostics and live logs bar at the top, with the filterable system events log below.',
      illustrationAlt: 'Screenshot of the Events admin screen showing the diagnostics strip, quick category filters, and system events log.',
      subsections: [
        {
          id: 'events-log',
          tabLabel: '',
          title: 'System events log',
          intro: 'Keeps a searchable history of errors, scans, sign-ins, and admin actions.',
          options: [
            {
              id: 'events-filters',
              name: 'Quick filters: "All", "Errors", "Operations", "Auth"',
              level: 'optional',
              description: 'Narrow the list immediately by category or severity without scrolling through everything.',
              advice: 'Start with "Errors" whenever something fails.',
              keywords: 'events log filters presets errors operations auth info warn error'
            },
            {
              id: 'events-retention',
              name: 'Keep recent entries or clear the log',
              level: 'optional',
              description: 'Trim older rows down to a smaller number or wipe the event log completely.',
              keywords: 'retain retention clear events log'
            }
          ],
          callouts: []
        },
        {
          id: 'diagnostics',
          tabLabel: '',
          title: 'Diagnostics and live logs',
          intro: 'Helpful for deeper troubleshooting or sharing details when asking for support.',
          options: [
            {
              id: 'diagnostics-download',
              name: '"Download diagnostics" button',
              level: 'advanced',
              description: 'The report includes the server and Node.js versions, library statistics, recent events and log entries. The server masks recognized passwords and tokens.',
              keywords: 'diagnostics report download bug support'
            },
            {
              id: 'debug-logging',
              name: 'Debug logging',
              level: 'advanced',
              description: 'Temporarily records extra technical detail about server operations.',
              advice: 'Turn on only while reproducing an issue, then switch it back off.',
              keywords: 'debug logging verbose troubleshooting'
            },
            {
              id: 'live-logs',
              name: 'Live logs',
              level: 'advanced',
              description: 'A separate page streaming server activity in real time, with pause, search filters, and log download.',
              advice: 'Great to keep open in another tab while setting up mail, Telegram, or a tricky folder source.',
              keywords: 'live-logs live logs sse console stream real-time errors',
              targetSection: 'live-logs'
            }
          ],
          callouts: []
        }
      ]
    },

    'live-logs': {
      title: 'Live logs',
      navTitle: 'Live logs',
      summary: 'A dedicated real-time console streaming every technical server message as it happens — handy while setting up mail, Telegram, or tracking down an error.',
      leadNote: 'You do not need this screen during everyday reading. It always opens in a dark console layout and streams new lines automatically without refreshing.',
      illustrationCaption: 'The Live logs console: sticky toolbar for filtering, pausing, and downloading logs at the top, with real-time server entries below.',
      illustrationAlt: 'Screenshot of the dark Live logs console showing filter controls, pause and download buttons, and live server log lines.',
      subsections: [
        {
          id: 'live-logs-controls',
          tabLabel: '',
          title: 'Filtering and stream controls',
          intro: 'Quickly narrow down what you are looking for, even while the server is busy scanning books.',
          options: [
            {
              id: 'll-when-to-use',
              name: 'When to open live logs',
              level: 'advanced',
              description: 'Keep this screen open in a second tab while testing outgoing mail, verifying a Telegram bot token, adding a folder source, or reproducing an error with Debug logging turned on.',
              advice: 'Use the back link in the top-left corner anytime to return to the main admin dashboard.',
              keywords: 'live-logs live logs troubleshooting debug mail telegram errors'
            },
            {
              id: 'll-filters',
              name: 'Filters by level, source, and message',
              level: 'advanced',
              description: 'Focus on errors or warnings, narrow entries by component name (such as mail, telegram, or scan), or type any keyword to match inside log messages.',
              keywords: 'filter level source message error warn info debug search'
            },
            {
              id: 'll-pause-clear-download',
              name: 'Pause autoscroll, Clear view, and Download log',
              level: 'advanced',
              description: '"Pause" freezes automatic scrolling so you can read fast-moving lines calmly; "Clear" wipes only the current browser screen without deleting server history; "Download log" saves the full log file.',
              keywords: 'pause autoscroll clear download log runtime-logs'
            }
          ],
          callouts: []
        },
        {
          id: 'live-logs-entries',
          tabLabel: '',
          title: 'Reading entries and error details',
          intro: 'Each line shows when an event occurred and which part of the server reported it.',
          options: [
            {
              id: 'll-line-structure',
              name: 'Connection status and line layout',
              level: 'advanced',
              description: 'The right side of the toolbar shows live stream status and line count, while each log entry displays its timestamp, severity badge, component tag, and message.',
              keywords: 'connection status stream sse line counter level component'
            },
            {
              id: 'll-details-expand',
              name: 'Expandable error details',
              level: 'advanced',
              description: 'Entries that include extra technical data (such as a mail server response or error metadata) display a collapsible block you can click to inspect full details.',
              keywords: 'details expand json context error stack'
            }
          ],
          callouts: [
            {
              type: 'tip',
              text: 'For support, choose “Download diagnostics” under “Events”. Before sharing, review the report and remove personal information, file paths and any remaining secrets.'
            }
          ]
        }
      ]
    },

    update: {
      title: 'Backups & updates',
      navTitle: 'Backups & updates',
      summary: 'Save users, shelves, bookmarks, notes, and settings into one portable file, and keep the server up to date.',
      leadNote: 'Turn on automatic daily backups right after setup, and always make a fresh copy before upgrading or moving to a new server.',
      subsections: [
        {
          id: 'backup',
          tabLabel: 'Backups',
          title: 'Portable backup, restore, and daily schedule',
          intro: 'One compact file saves all personal data without the book files themselves — shelves, bookmarks, and reading positions automatically find their books again even on a new machine.',
          screenshotId: 'update',
          illustrationCaption: 'The Backups tab: portable backup and restore cards, automatic daily schedule with stored copies, and the collapsed legacy format block.',
          illustrationAlt: 'Screenshot of the Backups tab showing portable backup and restore forms, daily schedule, and stored backups table.',
          options: [
            {
              id: 'portable-backup',
              name: 'Portable backup and encryption password',
              level: 'core',
              description: 'The backup includes accounts, reading progress, bookmarks, notes, shelves, settings and source definitions. It excludes book files and archives.',
              advice: 'A password encrypts the entire file. Without one, the backup is unencrypted and you will need to re-enter email, Telegram and SSO credentials.',
              keywords: 'portable backup aes-256-gcm password secrets smtp telegram oidc'
            },
            {
              id: 'portable-restore',
              name: 'Restore — "Check" and "Restore" buttons',
              level: 'core',
              description: 'Choose whether to import settings and sources. New users will be added. Existing accounts keep their passwords and roles by default.',
              advice: 'Enable “Replace existing accounts” only to restore passwords and roles from the backup. Click “Check” to review the report before clicking “Restore”. Repeating the import may duplicate bookmarks and notes.',
              keywords: 'restore dry-run check replaceUsers includeSettings includeSources'
            },
            {
              id: 'stored-backups',
              name: 'Copies on the server, daily schedule, and "Make now"',
              level: 'core',
              description: 'Automatically creates a backup once a day and keeps between 1 and 60 recent copies. Click "Make now" anytime to create an immediate copy, and download, restore, or delete any stored file from the table.',
              advice: 'Periodically copy a backup off the server to another drive or cloud storage in case the disk fails.',
              keywords: 'stored backups daily schedule rotation make now'
            },
            {
              id: 'legacy-json',
              name: 'Old format (users only)',
              level: 'advanced',
              description: 'Collapsed compatibility block for importing older user-only JSON files or exporting a read-only settings reference.',
              advice: 'For all normal backups and migrations, use Portable backup above.',
              keywords: 'legacy json export import users settings'
            }
          ],
          callouts: [
            {
              type: 'warning',
              text: 'Your backup password is never stored inside the file and cannot be recovered if lost — keep it in a password manager.'
            }
          ]
        },
        {
          id: 'updates',
          tabLabel: 'Updates',
          title: 'Updating the server',
          intro: 'How you update depends on whether the server runs directly on Windows/Linux or inside Docker.',
          screenshotId: 'update-updates',
          illustrationCaption: 'The Updates tab: GitHub release checker, manual ZIP upload card, and live update progress log.',
          illustrationAlt: 'Screenshot of the Updates tab showing GitHub update check controls and the manual ZIP upload form.',
          options: [
            {
              id: 'github-updates',
              name: 'One-click updates (Windows & Linux)',
              level: 'core',
              description: 'Checks GitHub for new releases and lets you download and install updates right from the browser with live progress, leaving your books and settings untouched.',
              keywords: 'update github release version check apply'
            },
            {
              id: 'docker-updates',
              name: 'Updating in Docker',
              level: 'core',
              description: 'In-app self-update is disabled inside Docker (a notice explains this on the page) — upgrade by pulling the latest container image and recreating the container. Data in your mounted folder is preserved.',
              keywords: 'docker compose pull image container update'
            },
            {
              id: 'manual-zip',
              name: 'Manual ZIP upload',
              level: 'advanced',
              description: 'Upload a pre-downloaded release archive manually if the server has no direct internet access to GitHub, with a live progress bar and install log.',
              keywords: 'manual update zip upload offline'
            }
          ],
          callouts: [
            {
              type: 'tip',
              text: 'Click "Make now" on the Backups tab before any major upgrade and wait for the file to appear in the list.'
            }
          ]
        }
      ]
    }
  }
};
