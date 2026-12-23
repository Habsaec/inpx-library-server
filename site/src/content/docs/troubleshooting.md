---
title: Troubleshooting
description: Common problems and how to fix them.
---

- **The server doesn't respond.** `curl -sS http://127.0.0.1:3000/health` should return `"ok":true`.
- **The catalog is empty.** Check [sources and indexing](../admin-guide/sources/), the path inside the container, [catalog filters](../admin-guide/content/) and your profile languages. If the books only appear in the catalog, check [how new arrivals are selected](../reading/).
- **«Archives not found» after an INPX import.** The `.zip` / `.7z` archives must sit next to the `.inpx`; check the mount.
- **No EPUB / AZW3 / KFX under Download.** Conversion requires an FB2 source. Check the enabled formats and fbc version under [Conversion](../admin-guide/conversion/). AZW3 requires fbc 2.0 or later.
- **`better-sqlite3` / `NODE_MODULE_VERSION` error.** Run `install.cmd` / `install.sh` again.
- **Forgot the admin password.** `reset-admin.cmd` (Windows) or `./reset-admin.sh`. For the example Docker container, run `docker exec -it -w /app inpx-library node scripts/reset-admin.js admin`. Change the password in your profile immediately after signing in.
- **The server «freezes».** Look for `[perf] event loop stalled` in `data/runtime.log`; response times per route are at `/health/perf` (signed in as an admin).
- **Need details on errors, scans, or background jobs?** Check [Events](../admin-guide/events/) for server history, or watch [Live logs](../admin-guide/live-logs/) in the admin panel.
