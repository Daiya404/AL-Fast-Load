# Changelog

> **Notice (Discontinued):** The standalone **AniList Fast Load** userscript is now **discontinued**. Fast Load has been integrated directly into **[AL Additions](https://greasyfork.org/en/scripts/594705-al-additions)** ([GitHub](https://github.com/Daiya404/AL-Additions)), where all future development and updates take place. Release `0.4.0` is the final standalone update.

## [0.4.0] - 2026-12-17

Final standalone release (now discontinued — integrated into [AL Additions](https://greasyfork.org/en/scripts/594705-al-additions), matching AL Additions `v0.10.1` / built-in Fast Load `0.4.3`):

- **Discontinuation notice**: Marks the standalone script as discontinued in its metadata description, header comments, README, and changelog, and adds a guard against double-running if AL Additions' built-in Fast Load (`__ALA_FAST_LOAD__`) is active.
- **Same-origin `/graphql` support**: Intercepts GraphQL POST requests to both `https://graphql.anilist.co` and `https://anilist.co/graphql`, including `Request` object bodies.
- **Web Worker RPC caching, deduplication & prefetching**: Intercepts AniList's `*.worker.js` RPC `fetch` calls, caches responses in an LRU `rpcCache` (up to 32 entries), deduplicates in-flight prefetches, extracts user/viewer metadata, skips caching incomplete multi-chunk `MediaListCollection` responses, and dispatches background list prefetches through learned worker templates (without persisting `blob:` worker URLs).
- **Canonical GraphQL cache keys & 24-hour taxonomy cache**: Tokenizes and normalizes GraphQL queries/variables so equivalent `MediaListCollection`, `Viewer`, and taxonomy (`GenreCollection` / `MediaTagCollection`) queries share cache entries across `userId` and `userName`, persists taxonomy responses for 24 hours (`alfl:taxonomy:v2:*`), and uses 5-minute TTLs for `MediaListCollection` and `Viewer` queries.
- **User ID ↔ username mapping**: Learns and persists user ID/name pairs (`alfl:userMap`, capped at 300 entries) from API responses and page state to share cached lists across ID- and name-based requests.
- **Background list auto-prefetch & list-link prefetching**: Automatically warms the current/viewer anime and manga lists after load and navigation (excluding `/compare`), prefetches `/animelist` and `/mangalist` links on hover/press via Worker RPC, and cross-learns anime/manga list route templates.
- **Expanded cache & route learning limits**: Increases GraphQL RAM cache budget to 64 MiB (24 MiB max entry), updates route learning storage to `alfl:routes:v4` (cleaning up legacy `alfl:routes:v1`, up to 6 requests / 8s window, 12 prefetches/min, 200ms hover dwell), and only resets cache freshness on tab visibility return after 10 minutes hidden.
- **Defaults & diagnostics alignment**: Sets `lazyMedia`, `rowSkipping`, `coalesceObservers`, and `earlyStart` to `false` by default in `CFG` (matching AL Additions while keeping their implementations available to toggle on, and keeping Tier Labels helpers enabled for standalone Tier Labels users), exposes cache bridges (`__ALFL_CLEAR__`, `__ALFL_GQL_STORE__`, `__ALFL_RPC_CACHE__`, `__ALFL_RPC_INFLIGHT__`, `__ALFL_USER_MAP__`, `__ALFL_ID_MAP__`), and adds optional console debug logging via `window.__ALFL_DEBUG__`.
- **DOM/observer hardening**: Prevents double-patching in `installLazyMedia`, debounces `rowSkipping` resize re-measurement, clears pending timers in `CoalescedMutationObserver.disconnect()` and `takeRecords()`, and listens to `hashchange` alongside `pushState`/`replaceState`/`popstate`.

## [0.3.1] - 2026-10-17

- Sets up automatic syncing of this repository to Greasy Fork, so pushes to `main` publish to the Greasy Fork listing.
- Adds `@homepageURL` and `@supportURL` pointing to the GitHub repository and its issue tracker.
- Adds `@downloadURL` and `@updateURL` pointing to the raw `al-fast-load.user.js` on the `main` branch.
- No functional changes to the script.

## [0.3.0] - 2026-10-17

- Current repository baseline, matching the supplied `AniList Fast Load` userscript v0.3.0.
- Adds connection warm-up for the GraphQL API, media CDN, and font origins.
- Adds lazy-media handling, off-screen row skipping, observer coalescing, faster text reads, and selector-probe memoization.
- Adds Tier Labels assistance for missing or outdated list-score badges and keeps the sidebar data block out of its repair scope.
- Adds safe GraphQL request deduplication, short-lived response caching, and eligible stale-response fallback.
- Adds route learning, early request starts, and limited navigation prefetching.
- Exposes runtime diagnostic counters through `window.__ALFL_STATS__`.

This changelog begins with the current project baseline. Older releases are not described here unless their source or release notes are added to the repository.
