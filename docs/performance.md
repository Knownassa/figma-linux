# Performance notes

Measurements for Goal 1 (be faster than the previous version). Keep this file
updated when a change intentionally affects startup or steady-state cost.

## How to measure

```bash
# Font enumerator microbenchmark (Node 22.12+)
node scripts/font-enum/bench.js 10

# Tests
node --test scripts/font-enum/tests/*.test.js
node --test scripts/tests/*.test.js scripts/font-enum/tests/*.test.js
```

Run on the same machine and power profile when comparing. The benchmark prints
JSON so results can be stored and diffed.

### Caveats

- The first run after boot is dominated by the OS page cache and disk. The
  "warm" numbers below are the reliable comparison because Figma issues several
  font queries in a burst during startup and while serving font-file requests.
- Discovery is cached in memory (1 s TTL) and, for the default search path, on
  disk. It is invalidated when a watched font directory's mtime changes, so
  installs/removals are still detected. It is also trusted for at most 24 h
  (see `DEFAULT_DISCOVERY_MAX_AGE_MS`) to bound the rare case of a font
  appearing in a directory that previously contained none.
- Test machine: Linux x86_64, Node v22.23.1 and v24.22.3, ~400 installed font
  files. Node 24 is noticeably faster on the same code (e.g. warm `getFonts()`
  ~2 ms, reload ~4 ms), so ranges below cover both runs.

## Baseline (before optimization)

| Metric | Value (median) |
| --- | --- |
| `getFonts()` cold | 545 ms (first run, cold page cache) |
| `getFonts()` warm | 93.6 ms |
| `getFontFilesPayload()` warm | 80.6 ms |
| `getFontsModifiedAt()` warm | 31.3 ms |
| `findFontFiles()` (fc-list spawn) | ~31 ms |
| `statMTimes()` | ~6 ms |

Every `getFonts()` call re-ran `fc-list`/directory discovery and **re-parsed all
font files**.

## Current (after optimization)

| Metric | Value (median) | Change |
| --- | --- | --- |
| `getFonts()` cold (no cache file) | ~65–325 ms* | one-time parse + discovery |
| `getFonts()` reload (new process, warm cache file) | **8–20 ms (median ~11)** | **~10–20× vs cold; 0 files parsed, 0 scans** |
| `getFonts()` warm (same process) | 2–14 ms (typically ~2–5) | **~7–45× vs baseline** |
| `getFontFilesPayload()` warm | 2–10 ms | **~8–40× vs baseline** |
| `getFontsModifiedAt()` warm | **1–5 ms** | **~6–30× faster** |
| Extra files parsed on warm calls | 0 | no repeated parsing |
| Files parsed / scans on reload | 0 / 0 | parsed faces + file list reused |

\* Cold figures are not directly comparable to the 545 ms baseline because the
baseline run hit a cold page cache, and cold timing varies with disk I/O.
Incremental caching does not reduce the cost of the very first parse; the
persistent cache removes it on later launches, and the in-memory cache removes
it on repeated calls. The remaining reload cost is the per-file stat pass
(~5 ms) plus JSON serialization; `fc-list` (~30 ms) is skipped — see
[Warm-start fixes](#warm-start-fixes-2026-12-12) for the 24 h expiry bug that
used to re-enable the scan.

## Changes

- `scripts/font-enum/index.js`
  - `refreshCache()` replaces the full re-scan: files whose mtime is unchanged
    reuse cached faces; deleted files are dropped; only new/changed files are
    parsed.
  - Short (1 s) discovery TTL for the default system search path, so bursts of
    `getFonts()`/`getFontFilesPayload()` calls do not re-spawn `fc-list`.
    Explicit `directories`/`useFcList` scans stay exact (no TTL), and
    `getModifiedFonts()` force-refreshes discovery for immediate change
    reporting. `getFontsModifiedAt()` uses the cached list; per-file stats and
    watched directory mtimes still detect edits and installs.
  - `_internal.getParsedFileCount()` / `getDiscoveryCount()` expose parse and
    scan counts for tests/benchmarks.
- `scripts/font-enum/scanner.js`
  - `statFontFiles()` returns `{ mtimeMs, size }` per path; `statMTimes()` is
    now a thin wrapper so existing callers are unchanged.
- `scripts/font-enum/cache-store.js` (new)
  - Versioned, owner-only (`0600`), atomic (temp + rename) JSON cache keyed by
    path + mtime + size. Corrupt/invalid/future-version files are ignored and
    rebuilt. No native dependency, so it cannot break Electron's ABI.
  - Also stores a **discovery record**: the font file list, the scan scope, and
    the mtimes of the directories that contributed files. A later process reuses
    the list (skipping `fc-list`) only while every watched directory still has
    the same mtime and the record is under 24 h old. Directory changes refresh
    the mtimes and are persisted, so a non-font directory touch cannot cause a
    rescan loop.
- `scripts/font-enum/index.js`
  - `refreshCache()` and `getModifiedFonts()` consult the persistent cache for
    files not already in memory, so a new process reuses parsed faces after a
    stat (whichever API runs first).
  - `discoverPaths()` reuses the persisted list for the default search path (and
    for explicit-directory scans that pass a `cacheFile`), scoped by the
    directories being scanned.
  - `getFontsModifiedAt()` now uses cached discovery too; directory mtimes still
    invalidate it when fonts are added/removed.
  - `FIGMA_FONT_CACHE_FILE` / `FIGMA_FONT_CACHE_DISABLED=1` control the cache.
- `scripts/figma-native-stub.js`
  - `/figma/font-file` now refreshes the cache only when the requested path is
    not already known, instead of forcing a scan on every font-file request.
- `scripts/font-enum/tests/cache.test.js`, `tests/cache-store.test.js`
  - Regression tests: cache reuse, single-file re-parse on modification,
    deletion handling, new-file pickup, payload reuse, cross-restart reload,
    invalidation, disabled mode, corrupt-cache recovery, cache pruning,
    discovery reuse, discovery invalidation on add/remove, mtime refresh, and
    per-directory scope isolation.
- `scripts/font-enum/bench.js`
  - Reproducible benchmark, including a simulated new-process reload and
    discovery/parse counters.

## Warm-start fixes (2026-12-12)

### The persisted discovery record never refreshed `savedAt`

`isDiscoveryFresh()` only trusts a discovery record for 24 h, after which the
launch must rebuild the file list with `fc-list` (it is the self-healing path
for fonts installed into directories that contributed no fonts when the list
was saved). `persistScan()` reused the rebuilt record because
`discoveryEqual()` deliberately ignores `savedAt`, so nothing was written and
the stored timestamp stayed old. The practical effect: from the second day on,
**every launch** spawned `fc-list` again and never recovered.

The rebuilt record now always gets a fresh `savedAt` (and is saved when only
the timestamp changed). Measured on the test machine (397 font files, identical
idle conditions, fresh process per call):

| Call | Before (expired record, steady state) | After | 
| --- | --- | --- |
| `getFonts()` | 35–40 ms, 1 `fc-list` scan | **8–20 ms (median ~11), 0 scans** |
| `getFontsModifiedAt()` | 29–32 ms | **~8 ms** |
| `getFontFilesPayload()` | ~35 ms | **~10–25 ms** |

One rescan and one cache write still happen the first time after the record has
expired (expected). Package-level check, installed 126.13.5, fresh profile:
first font query (cold cache) **442 ms**, next launch (warm cache) **27 ms**.

Regression test: `cache.test.js` “an aged persistent discovery record is
refreshed once, not rescanned every launch”.

### `register_url_scheme()` spawned `xdg-mime` on every launch

The deb/rpm launcher calls `register_url_scheme()` before Electron starts.
`xdg-mime default …` starts a full interpreter and measured **~81 ms** here,
even when `~/.config/mimeapps.list` already had the exact association.

It now reads the small `mimeapps.list`, checks the first entry under
`[Default Applications]`, and calls `xdg-mime` only when the handler is missing
or points elsewhere: **81 ms → 5 ms** on the pre-Electron path. If another app
owns the association it is still restored, exactly as before.

Regression tests: `launcher.test.js` (already-ours skip, semicolon lists,
different owner, `[Added Associations]` only, missing file).

## Worker prewarm (cold start)

`scripts/font-enum/prewarm.js` starts the normal scan in a worker thread so the
persistent cache can be populated in the background. It is best-effort: a
missing worker, an asar loading quirk, or a parse error falls back silently to
the synchronous path.

`FIGMA_FONT_PREWARM=auto` (default) only starts a worker when the cache file is
missing/empty. A warm cache already makes the first `getFonts()` ~10 ms, so
there is no reason to pay for a thread. Use `1` to force it or `off` to disable
it (also disabled by `FIGMA_FONT_CACHE_DISABLED=1`, since there is no cache to
warm).

Node validation (397 fonts, worker in a separate process, cache then read by a
second process):

| Step | Result |
| --- | --- |
| Worker scan + cache write | 145–420 ms (includes worker startup) |
| Later `getFonts()` from the prewarmed cache | **11–32 ms, 0 parses, 0 scans** |
| Main-thread cold parse (no prewarm) | ~65–325 ms, 397 parses |

The worker is slower than a main-thread parse in isolation because of thread
startup, so it only pays off when Figma's first font query happens after the
worker has finished. It is therefore scheduled after the UI has loaded (see
below); on warm caches `auto` still skips it entirely.

### Packaged AppImage validation

Measured on the built AppImage (Figma 126.13.5, Electron 45.7.0, 397 installed
fonts, X11/XWayland). Each run cleared the font cache (cold), used its own
process group, and an isolated `XDG_CONFIG_HOME`; `XDG_CACHE_HOME` stayed shared
so only the font cache varied. Leftover Electron children distort the next
launch (an early attempt showed a 3.1 s `app-ready` purely from this), and a
system-installed Figma holds the shared single-instance lock unless the config
directory is isolated.

The first scheduling attempt started the worker as soon as `app.whenReady()`
resolved. Ten interleaved pairs, cold cache, medians:

| Mode | `app-ready` | first content load | first `getFonts()` |
| --- | --- | --- | --- |
| `FIGMA_FONT_PREWARM=off` | 511 ms | 1217 ms | 131 ms |
| worker at `app-ready` | 624 ms | **1506 ms** | **16 ms** |

That is a bad trade: the worker saved ~115 ms on the font query but cost
**~290 ms of time-to-first-content**, because it parsed fonts while the
renderers were still booting. An earlier 5-pair run reported "no startup
penalty", but it only compared `app-ready`, which is emitted before most of the
contention; the content-load markers make the cost visible.

The worker is now started by the `did-finish-load` of the first web contents
(4 s fallback timeout), i.e. after the UI has loaded — see
`scheduleFontPrewarm()` in `figma-native-stub.js`. Ten interleaved pairs under
the same method:

| Mode | `app-ready` | first content load | first `getFonts()` |
| --- | --- | --- | --- |
| `FIGMA_FONT_PREWARM=off` | 591 ms | 1474 ms | 133 ms |
| `auto` (post-load worker) | 525 ms | 1433 ms | 143 ms |

Startup is now indistinguishable from `off`, and the font query is back to the
synchronous ~100–140 ms. A launch trace shows why the worker no longer wins the
race: content loads at 1936 ms, the worker finishes at 2155 ms, and Figma's
first `getFonts()` lands at the same moment.

Post-load prewarm still helps when the app is slow to ask for fonts (the worker
then fills the cache first); it never delays startup.

#### Duplicate scan on cold launches

In `auto` mode the cache is empty at `did-finish-load`, so the worker starts —
and then Figma's own first font request parses the same fonts on the main
thread. Six cold launches all showed both: `getFonts` took 74–227 ms (a real
parse, not a cache hit) while the worker logged 265–359 ms. That is a wasted
background scan competing with the renderer exactly when the user starts
working.

The worker now waits 1.5 s after the first content load in `auto` mode
(`prewarmDelayMs()` in `figma-native-stub.js`); `startFontPrewarm()` re-checks
the cache file and skips when Figma's scan has already written it. Forced
(`1`) and `off` modes keep their immediate behaviour. The same six-run check
after the change: **6/6 skipped the worker**, with no worker scan, while
`getFonts` still parsed in 74–114 ms (that scan is unavoidable and writes the
cache for the next launch).

The trade-off is deliberate: the worker is for the *next* launch's cache, so a
1.5 s delay costs nothing user-visible, while removing a redundant full scan
from the first launch. In practice `auto` will skip on almost every launch,
because Figma always asks for fonts shortly after load; the worker now only
matters for `FIGMA_FONT_PREWARM=1` or a UI that never requests fonts.

The cold-start font cost is therefore still on the main thread. The next lever
is a `fc-list --format` metadata fast path (see "Next candidates"), not a
startup worker.

The AppImage run adds module loading from `app.asar` (~10 ms over plain Node),
which is why a cache-hit `getFonts()` is ~10–20 ms rather than ~5 ms.

## Startup timing markers

Set `FIGMA_TIMING=1` (or `FIGMA_DEBUG=1`) to write correlated markers to
`~/.cache/figma-desktop-linux/launcher.log`:

```bash
FIGMA_TIMING=1 make run
```

Markers: `launcher-start` (epoch ms), `wrapper-loaded`, `electron-required`,
`app-ready`, `main-window-created`, `browser-window-created`,
`contents-dom-ready(<kind>)`, `contents-did-finish-load(<kind>)`,
`paint(first-paint)(<kind>)`, `paint(first-contentful-paint)(<kind>)`,
`nav(<kind>)` (navigation timing), plus
`fonts.getFonts` / `fonts.getFontFilesPayload` durations and `font-prewarm`.
Compare epoch-ms values across markers to get end-to-end time-to-interactive.

The content markers come from `app.on('web-contents-created')`, not from the
`BrowserWindow`'s own `webContents`: Figma hosts the UI in `WebContentsView`
instances, so the window's `webContents` may never load a page and its
`dom-ready` / `did-finish-load` events never fire.

The paint markers are read from the renderer with
`performance.getEntriesByType('paint')`. `performance.timeOrigin` shares the
wall clock with `Date.now()`, so each paint is logged as epoch ms and can be
compared directly with the launcher markers. Chromium only records paint
entries once the page has actually painted, which can be well after
`did-finish-load` (hidden windows), so the wrapper polls at load +0/300/900/
1800/3000 ms and logs the first non-empty result.

### Baseline (8 launches, warm font cache)

Measured on the packaged AppImage (Figma 126.13.5, Electron 45.7.0, X11), all
values in ms after `launcher-start`:

| Marker | Median |
| --- | --- |
| `app-ready` | 302 |
| `main-window-created` | 339 |
| first `contents-dom-ready` | 658 |
| first `contents-did-finish-load` | 808 |
| **first paint / FCP** | **925** |

First paint and first contentful paint coincide: the window paints Figma's
loading screen. The breakdown is therefore roughly:

- **0–90 ms** — AppImage runtime, launcher, Electron process start.
- **90–302 ms** — Figma's `main.js` (1.75 MB minified) parse + top-level work,
  including our injected stub (~15–30 ms).
- **302–339 ms** — window creation.
- **339–925 ms** — renderer start plus Figma's local shell, which paints the
  loading screen.

First paint is **not** the editor UI. Navigation timing (`nav(<kind>)`) shows
two navigations per window:

| Navigation | TTFB | DOMContentLoaded | first paint |
| --- | --- | --- | --- |
| local shell (`shell.html`) | ~0 ms | ~503 ms | ~725 ms |
| remote app (`www.figma.com`) | **~581 ms** | ~1996 ms | **~2077 ms** |

The remote request starts only after the loading screen (~940 ms), because
Figma's renderer bootstraps the web app after the shell loads. From there the
editor UI costs ~580 ms of TTFB (DNS + TCP + TLS + Figma's server) and ~475 ms
of renderer JS before `DOMContentLoaded`, then paint. So the segment this repo
could theoretically touch is the local shell (already fast) and the ~475 ms of
remote JS, which is Figma's own bundle served from their CDN.

The spread across runs is large (local first paint 708–1102 ms; remote first
paint ~1.7–2.3 s) and is dominated by network and machine load, so compare
medians over several launches rather than single runs.

## Display backend detection (2026-12-13)

Some compositors expose an XWayland screen smaller than the desktop they
composite. Measured on the dev machine (Cutefish): X root `1920x1080`,
`_NET_DESKTOP_GEOMETRY` `3840,1080`, `_NET_WORKAREA` `1920,32,1920,979`. Windows
on the larger region render but never receive pointer input (the cursor stays on
the root "X"), and Xwayland rejects `xrandr --fb 3840x1080`, so the app cannot
widen the screen itself.

`detect_display_backend` now compares the two values with two short
subprocesses (`xdpyinfo`, `xprop`) and selects native Wayland when the screen
does not cover the desktop. Cost, 5 runs on the same machine:

| Probe                        | Median |
| ---------------------------- | ------ |
| `xdpyinfo` + `xprop` (pair)  | ~5 ms  |

It runs only on Wayland sessions, before Electron starts, and is a subset of the
`FIGMA_RENDERER=auto` GLX probe it replaces in that path. `FIGMA_USE_X11=1`
still forces XWayland. The wrapper's bounds clamp remains as a second line of
defence for restorable positions that no longer land on a display.

## Cold-scan syscall reduction (2026-12-20)

The first-launch font scan parsed every font with ~18 positional reads per file
(signature, table directory header/records, name header/records, one read per
name string, separate OS/2 weight/stretch reads). `scripts/font-enum/` now:

- opens each font once (the TTC sniffer no longer closes and reopens
  single-face files), and imports `ttf-parser` once instead of per file;
- reads the SFNT header plus the first 64 table records in one pread, falling
  back to a second read only for larger directories;
- reads the whole `name` table (capped at 4 MB, streaming fallback above that)
  and decodes the selected records from memory;
- reads OS/2 weight and stretch with one 4-byte pread.

Same machine, same 393 installed font files, `node scripts/font-enum/bench.js 5`:

| Metric | Before | After |
| --- | --- | --- |
| `getFonts()` cold (no cache file) | 404 ms | **96 ms** (~4.2× faster) |
| `getFonts()` warm (same process) | ~4.6 ms | ~5 ms (unchanged, stat-bound) |
| `getFonts()` reload (warm cache) | ~7–13 ms | ~7–13 ms (unchanged) |
| Files parsed on cold scan | 393 | 393 (same results) |

Launcher startup also avoids two avoidable spawns: the Wayland XWayland screen
check and the GLX check now share one cached `xdpyinfo` output (one probe per
launch instead of two), and `register_url_scheme` parses `mimeapps.list` with
shell builtins instead of spawning `awk`. The native stub no longer issues a
startup HTTP fetch to the external font agent: it is contacted lazily from
`getFonts()` and skipped entirely when the built-in helper owns the port
(avoiding self-requests every 60 s).

## macOS-style rounded corners on native Wayland (2026-12-20)

The launcher switches to native Wayland when XWayland's screen is smaller than
the desktop (Cutefish: 1920x1080 root vs 3840x1080 desktop). `setShape()` is
X11-only, so those windows had square corners despite the X11/XWayland screenshot
in the README. On native Wayland the custom-chrome window is now created
transparent (`#00000000`) and clipped with Electron 45's
`win.contentView.setBorderRadius(12)` (0 while maximized/fullscreen). Verified
on Cutefish Wayland: the whole window, including WebContentsView content, is
clipped to the same rounded outline; Electron keeps hit-testing the cut-out.
The traffic-light glyphs now also reveal together on group hover, matching
macOS. Figma's `nativeTheme` listener calls `win.setBackgroundColor(...)`; on
native Wayland that is pinned to `#00000000` so a theme switch cannot turn the
transparent surface opaque and fill the rounded corners. The Windows
User-Agent is now also applied through `app.userAgentFallback` and
`web-contents-created`, covering popups, previews and inline web app views
that are not built through the patched constructors.

## Negative results (do not repeat)

- **Preconnect/warm-up for `www.figma.com`.** The remote shell spends ~580 ms
  before the first byte, so warming DNS/TCP/TLS early looked promising. A small
  `net.request` to `www.figma.com/favicon.ico` issued at `app-ready` was ABBA
  tested over 8 pairs. It made things slightly worse: remote TTFB median
  581 → 634 ms and remote first paint 2077 → 2215 ms. The warm-up request
  itself took ~1.1 s (server latency, not just handshake), so it finished after
  the navigation had already started and only competed with it. The code was
  removed. TTFB here is server/CDN latency, not a local connection setup that
  can be hidden.
- **Chromium background/feature flags.** Disabling background networking,
  component update, domain reliability, client-side phishing detection, and
  features (`MediaRouter`, `OptimizationHints`, `AutofillServerCommunication`,
  `Translate`, `GlobalMediaControls`) looked ~10% faster in one order and
  slower in the reverse order. With ABBA ordering and 8 pairs (warm cache,
  medians): `app-ready` 507 → 527 ms, first content load 1211 → 1261 ms — i.e.
  no reliable win. These flags are not enabled. Startup variance is dominated
  by network work and system load; measure with medians and alternate order.
- **Spawning prewarm during `main.js` evaluation.** Cost 60–280 ms of
  `app-ready`; see the prewarm section above. It is now deferred to after the
  first content load.
- **Starting prewarm at `app-ready`.** Saved ~115 ms on the first `getFonts()`
  but cost ~290 ms of time-to-first-content (10 interleaved pairs, cold cache).
  Prewarm is now post-load and no longer helps the cold-start query; do not
  move it back into the startup window without measuring content load, since
  `app-ready` alone hides the contention.
- **V8 compile cache (`module.enableCompileCache`).** The API works in
  Electron 45's embedded Node and is genuinely fast on plain files: a 2.3 MB
  module dropped from ~200 ms to ~18 ms on a warm cache. But it never applies
  to Figma's bundle: modules loaded from inside `app.asar` produce **zero cache
  entries** (verified with `ELECTRON_RUN_AS_NODE` loading `app.asar` and with
  the packaged app), and Figma's `main.js` only ever lives in the asar.
  Enabling it anyway measured **slower** in an 8-pair ABBA run (median
  `app-ready` 330 → 425 ms) and wrote no usable cache, because the AppImage is
  normally killed rather than exiting cleanly. Reverted; the env vars
  (`FIGMA_COMPILE_CACHE_*`) were removed. The parse itself is worth ~87–150 ms
  (1.75 MB `main.js`), so unpacking `main.js` out of the asar is the only way
  to claim it — and that changes `__dirname` and the asset paths, so it is a
  packaging project, not a wrapper tweak.

## Next candidates (not yet done)

- Reduce the editor-UI time-to-paint (~2.1 s). Navigation timing shows it is
  ~580 ms of server/CDN TTFB plus ~475 ms of Figma's remote JS; both are served
  by Figma, and a preconnect warm-up made it worse (see Negative results). Only
  pursue this with evidence of a local (renderer/main-process) contribution.
- Defer remaining non-essential main-process work (built-in agent bind) until
  after first paint if profiling shows it matters; the external-agent fetch is
  already lazy (2026-12-20).
- Cold-start font scan is now ~96 ms for 393 files (see 2026-12-20); the
  remaining floor is discovery (~30 ms), parsing, and writing the cache file.
  A single `fc-list --format` query could remove most of the parse, but
  fontconfig's weight/width/slant scales differ from the OS/2 values Figma
  expects, so it needs a validated mapping.
- Close the discovery gap for fonts installed into a directory that had no
  fonts when the list was saved (today bounded by the 24 h max age). Options:
  watch the default font roots/subdirectories, or accept the bound.
