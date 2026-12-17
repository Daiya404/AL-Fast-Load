# AniList Fast Load

> **Discontinued:** This standalone userscript is now **discontinued**.
>
> **AniList Fast Load** has been integrated directly into **[AL Additions](https://greasyfork.org/en/scripts/594705-al-additions)** ([GitHub](https://github.com/Daiya404/AL-Additions)), where all ongoing updates and maintenance live.
>
> Release **`0.4.0`** is the final update to the standalone script, bringing it up to parity with the Fast Load module in AL Additions (`v0.10.1`). To continue receiving fixes and improvements, uninstall this standalone script and install **[AL Additions](https://greasyfork.org/en/scripts/594705-al-additions)**, then enable **AniList Fast Load** in its settings.

**A standalone performance layer for AniList (archived / final release).**

AniList Fast Load focuses on the work a page does behind the scenes: GraphQL and Web Worker RPC request caching/deduplication, background list prefetching, navigation prefetching, media/row/observer optimizations, and helpers for AniList Tier Labels. It is intended to improve responsiveness without redesigning AniList's interface or changing the site's normal features.

[Migrate to AL Additions on Greasy Fork](https://greasyfork.org/en/scripts/594705-al-additions) · [AL Additions on GitHub](https://github.com/Daiya404/AL-Additions) · [Archive Issues](https://github.com/Daiya404/AL-Fast-Load/issues)

## Overview

| Area                                   | Behaviour                                                                                                                                                                                                             |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connection warm-up                     | Preconnects to AniList's GraphQL endpoint, media CDN, and Google Fonts origins.                                                                                                                                       |
| GraphQL layer                          | Intercepts both `graphql.anilist.co` and same-origin `/graphql`, normalizes `MediaListCollection`/`Viewer`/taxonomy cache keys, deduplicates matching in-flight requests, and caches taxonomy responses for 24 hours. |
| Web Worker RPC layer                   | Intercepts AniList's `*.worker.js` RPC `fetch` calls to cache complete responses, deduplicate against in-flight prefetches, and learn user ID ↔ username mappings.                                                    |
| Stale fallback                         | Can serve an eligible recent response if a refresh fails with a network or server-side (`429`/`5xx`) error.                                                                                                           |
| Navigation & list prefetch             | Prefetches eligible anime, manga, character, staff, studio, or user/list pages on hover/press and automatically warms your/current user anime and manga lists in the background.                                      |
| Tier Labels support                    | Optimizes selected score/label text reads, shares repeated selector probes within a task, protects the sidebar `.data` block, and hands missing or outdated list-score badges back to Tier Labels for rebuilding.     |
| Media scheduling _(off by default)_    | Applies lazy-loading defaults to supported images, iframes, and videos, including media inserted through HTML (`CFG.lazyMedia`).                                                                                      |
| Off-screen rows _(off by default)_     | Uses `content-visibility` and measured row sizes to reduce rendering work for supported list/activity content (`CFG.rowSkipping`).                                                                                    |
| Observer coalescing _(off by default)_ | Batches selected page-wide mutation-observer callbacks so repeated scans happen less often during DOM update bursts (`CFG.coalesceObservers`).                                                                        |
| Early request start _(off by default)_ | Learns a limited set of route queries and can start them at the beginning of a later page load (`CFG.earlyStart`).                                                                                                    |

The exact effect depends on the browser, device, network, AniList page, and other enabled scripts. This project does not promise a fixed speed increase.

## Migration & Install

### Recommended: Use AL Additions

Because this standalone script is discontinued:

1. Uninstall **AniList Fast Load** from Violentmonkey / Tampermonkey if you have it installed.
2. Install **[AL Additions](https://greasyfork.org/en/scripts/594705-al-additions)**.
3. Open AniList **Settings → AL Additions** and enable **AniList Fast Load** (and **AniList Tier Labels** if desired).

### Legacy Standalone Install (Archived)

If you still choose to run the final standalone release (`0.4.0`):

1. Install [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/).
2. Visit [AniList Fast Load on Greasy Fork](https://greasyfork.org/en/scripts/598442-anilist-fast-load).
3. Select **Install** and confirm in your userscript manager.
4. Open or reload [AniList](https://anilist.co/).

## Compatibility

- Matches `https://anilist.co/*` and `https://www.anilist.co/*`.
- Runs at `document-start` and is configured not to run in frames.
- Designed to work independently and alongside standalone AniList Tier Labels. If both standalone Fast Load and AL Additions are installed at the same time, AL Additions automatically pauses its built-in Fast Load module to prevent double-patching (uninstalling the standalone script is recommended).
- Off-screen row skipping (`CFG.rowSkipping`) depends on browser support for `content-visibility`; unsupported environments simply miss that optimization.

## Configuration

Feature switches and limits live in the `CFG` object near the top of `al-fast-load.user.js`. You can open the script in your userscript manager and change a setting from `true` to `false` (or vice versa) to toggle that feature.

In `0.4.0`, `lazyMedia`, `rowSkipping`, `coalesceObservers`, and `earlyStart` default to `false` to match AL Additions' defaults. Set any of them to `true` in `CFG` if you want them active. Setting `gqlTtl` to `0` disables the GraphQL & Web Worker RPC layer (including prefetching and early starts).

## Diagnostics

On an AniList page, open your browser's developer console and evaluate:

```js
window.__ALFL_STATS__;
```
