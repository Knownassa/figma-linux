# AGENTS.md — Context for AI coding agents

This file is the shared context for any AI agent working in this repository.
Read it before making changes. It describes what the project is, how it works,
the constraints you must respect, and the direction the project is heading.

---

## 1. What this project is (and is not)

This repository is a **build and repackaging toolchain**, not the Figma
application itself.

It downloads the official **Windows** Figma Desktop installer (`FigmaSetup.exe`),
extracts the real Electron `app.asar`, applies Linux-specific patches to Figma's
minified JavaScript and native modules, bundles it with a matching Electron
runtime, and produces one of:

- **AppImage**
- **.deb** (Debian/Ubuntu)
- **.rpm** (Fedora/RHEL)

The result is the *real* Electron desktop client — system tray, `figma://`
protocol, MCP server, local fonts — not a browser wrapper.

**Do not** try to obtain or edit Figma's original source. Only the shipped
binary (`app.asar`, native `.node` modules, `Figma.exe`) is available, and all
changes are made by patching or shimming that shipped output.

> Status note: the upstream README marks the project archived (Nov 7, 2026).
> This fork is being revived with new goals (see §11). Treat existing behavior
> as the baseline to improve, not as untouchable.

---

## 2. Mental model (the important part)

1. Figma ships a cross-platform **Electron** app inside a Windows installer.
2. The installer is a Squirrel/NuGet package. `7z` unpacks it to reach
   `lib/net45/resources/app.asar`.
3. `app.asar` contains minified `main.js`, `desktop_shell.js`, `shell.html`,
   `bindings_worker.js`, `package.json`, locales, and assets.
4. The build **patches those files textually** (sed + regex-driven Node
   scripts) because they are minified and variable names change per release.
5. Two JavaScript files are injected and loaded at runtime:
   - `scripts/frame-fix-wrapper.js` — monkey-patches Electron before Figma boots.
   - `scripts/figma-native-stub.js` — replaces Windows/macOS native addons.
6. The patched `app.asar` is repacked, copied next to a matching Electron
   binary, and packaged.

**Fragility warning:** most patches match exact minified patterns. A Figma
update can silently break them. Some patches fail hard (the build exits);
others only warn. When touching patch logic, preserve graceful failure,
idempotency ("already applied" checks), and version tolerance.

---

## 3. Repository map

```
build.sh                     Main orchestrator (all build phases)
Makefile                     build / build-deb / build-rpm / run / clean / url
figma-version-tool.sh        Compare RELEASES manifest vs actual installer
scripts/
  figma-version-common.sh    Shared version discovery + safe download helpers
  frame-fix-wrapper.js       Runtime Electron patch (frames, UA, menu, bounds)
  titlebar-preload.js        Frameless-window drag/resize helpers
  titlebar-layout.js         Desktop window-control layout + styling (system mode)
  figma-native-stub.js       JS stubs for native addons + localhost font helper
  font-enum/                 Pure-JS font scanner/parser (TTF/OTF/TTC)
  launcher-common.sh         Shared X11/Wayland/renderer launcher logic
  build-appimage.sh          AppImage packaging + AppRun + desktop integration
  build-deb-package.sh       Debian packaging (postinst/postrm)
  build-rpm-package.sh       RPM spec generation + packaging
  appimage-toolchain.sh      Pinned, SHA-256-verified appimagetool/runtime
  tests/                     Node test-runner tests for build/launcher scripts
  font-enum/tests/           Font parser/scanner/integration tests + fixtures
.github/workflows/           CI (font tests, installer/launcher tests, bots)
.claude/                     AI dev tooling (agents, skills, hooks, orchestration)
assets/figma-icon.svg        Project icon
```

Build output (never commit): `build/`, `*.AppImage`, `*.deb`, `*.rpm`,
`FigmaSetup*.exe`, `*.nupkg`, `node_modules/`, `*.AppDir/`.

---

## 4. Build pipeline (`build.sh`)

`main()` runs these phases in order:

| Phase | Functions | What happens |
| --- | --- | --- |
| Setup | `detect_architecture`, `detect_distro`, `check_system_requirements`, `parse_arguments`, `check_dependencies`, `setup_work_directory`, `setup_nodejs` | Detect env, auto-install deps, require Node 22.12+ (bootstraps a local copy if needed) |
| Download | `resolve_figma_version`, `download_figma_installer` | Read `RELEASES`, download `FigmaSetup.exe`, extract nupkg, derive version |
| Detect | `detect_electron_version`, `setup_electron_asar` | Grep `Figma.exe` for `Electron/x.y.z`, install that exact Electron + `@electron/asar` |
| Patch | `extract_app_asar`, `patch_app_asar`, `finalize_app_asar` | Extract asar, apply all Linux patches, repack |
| Stage | `stage_electron`, `process_icons`, `copy_locale_files` | Assemble the runtime tree |
| Package | `run_packaging` | Delegate to `scripts/build-{format}-package.sh` |
| Cleanup | `cleanup_build`, `print_next_steps` | Optionally remove `build/` |

### Key patching details (`patch_app_asar`, build.sh ~line 703)

- **Native frames** — rewrite `frame:!1` / `frame:false` → `frame:true`,
  `titleBarStyle:"hidden"` → `"default"`.
- **Windows app menu on Linux** — flip `process.platform==="win32"` gates to
  `!=="darwin"` so the dropdown/recents UI appears.
- **Duplicate tabs** — multi-part patch injecting `allowDuplicateTabs` into
  Figma's settings state, restore logic, `openFileTab` default, tray checkbox,
  Preferences item, and a "Show App" tray entry.
- **Native module redirect** — replace `require("./bindings.node")`,
  `desktop_rust.node`, `bindings_worker.js` requires with
  `figma-native-stub.js`.
- **Linux gates** — remove Figma 126.10+ early-returns that disable native
  bindings / return empty fonts on Linux.
- **`handleCommandLineArgs`** — scan all `argv` entries for `figma://` URLs /
  file paths (Linux puts flags before the app path). Figma 126.13+ already does
  this natively; the build detects that and skips the patch instead of failing.
  Older builds still get the regex rewrite, and a genuinely missing pattern
  aborts the build (auth redirects would break).
- **Tray** — add `setContextMenu()` for libappindicator (handles both the
  legacy `var V;(V=tray)==null||…` and 126.13+ `tray?.…` right-click shapes);
  fix notification window CSS/scroll; DevTools on `FIGMA_DEBUG=1`.
- **`package.json`** — `main` points to generated `frame-fix-entry.js`, which
  loads `frame-fix-wrapper.js` then the original entry (`originalMain`).

---

## 5. Runtime shims

### `scripts/frame-fix-wrapper.js`
Intercepts `Module.prototype.require('electron')` and returns a `Proxy`:

- `BrowserWindow` subclass: the default `cutefish` mode (plus `macos`, a
  same-look alias, and `system`) creates the main and detached windows frameless
  (detected by `titleBarStyle` in the original options) and keeps
  `autoHideMenuBar:true`; `native` forces `frame:true` and deletes custom
  titlebar options. The CutefishOS traffic-light/rounded-bar look (fixed left
  dots, ignoring host GTK layout) is the default on every desktop, even non-
  Cutefish OSes; `FIGMA_TITLEBAR` overrides it (`system|native`, plus the
  `macos` alias).
- Spoofs a **Windows User-Agent** on every web contents (constructors,
  `web-contents-created` for popups/inline views, and `app.userAgentFallback`)
  so the embedded web app and its child windows match the Windows client
  (enables desktop/local-font flows).
- Clamps restored window bounds that no longer land on any display (monitor
  unplugged/rearranged, or a compositor whose X screen is smaller than its
  desktop) into the best-overlapping work area, keeping the requested size.
  Only runs when fewer than 64×64 px of the window would be visible; logs
  `[Frame Fix] Window bounds … were outside every display`.
- Overrides `getContentBounds()` to use `getSize()` and bypasses stale Chromium
  layout caches after tiling/maximize; re-emits `resize`; calibrates frame
  overhead.
- Intercepts `Menu.setApplicationMenu` to keep the bar hidden.
- In all custom modes, injects the title-bar CSS into `shell.html` on
  `dom-ready`, registers `scripts/titlebar-preload.js` for the default session,
  and handles the preload's window move/resize/maximize IPC. `system` builds
  the stylesheet from `scripts/titlebar-layout.js`; default `cutefish` (and its
  `macos` alias) uses fixed left traffic lights (`style: 'dots'`,
  `DOT_METRICS`: red/yellow/green dots, glyph on hover) and does not run GTK
  layout discovery, so the app looks the same on every OS. The sheet is
  re-inserted when `nativeTheme` reports a theme change. All custom
  modes prepend `barBackgroundCss()` and `html,body{overflow:hidden!important}`
  so the expanded full-window shell view never shows a document scrollbar: the
  shell view is created with a transparent background
  (`setBackgroundColor("#00000000")`), so a frameless window needs an opaque
  `--color-bg-toolbar` strip (`body::before`, 38 px, `z-index:-1`, no pointer
  events) behind the tab bar.
- Rounded corners + CutefishOS shell shadow on every Linux desktop (X11,
  XWayland, Wayland): custom-chrome windows are transparent with `hasShadow:
  false` and `setBackgroundColor` pinned to `#00000000` (Figma resets it on
  theme updates). The root content view is inset by `WINDOW_SHADOW_MARGIN`
  (`min(16, max(8, round(R*1.33)))`, default 16 for R=12) and restored if
  Electron resets it on resize; the unused BrowserWindow webContents paints a
  CSS drop shadow sized to fit inside that margin. Electron 45's
  `View.setBorderRadius()` mask stays anchored to the window origin and does
  NOT clip a child WebContentsView once the content view is inset, so rounding
  is done per WebContentsView in Chromium: the wrapper tags views added to
  `contentView` (wrapping `addChildView`/`removeChildView`/`setBounds`), keeps
  each view's background transparent while remembering Figma's requested
  colour, and injects
  `html{width:100%!important;height:100%!important;overflow:hidden!important;
  background:linear-gradient(transparent,transparent)!important;
  clip-path:inset(0 round …)!important}` on load/navigation. The width/height
  pinning is essential: Figma's shell/app pages can leave html at height 0, and
  clip-path clips to the element box, so clipping a 0-height html hid the whole
  page and left the window transparent in windowed mode. Only corners the
  view touches (against the content rect) are rounded, so the outer silhouette
  is rounded while interior seams (shell strip above the app view, split tabs)
  stay square. The gradient prevents html/body background propagation to the
  unclipped canvas while preserving the page's own body background. The sheet
  is reinserted after navigation and removed/updated for maximize/fullscreen
  (`round` false → radius 0, margin 0) and restore.

### `scripts/titlebar-layout.js`
Pure helpers for the title-bar modes, required by the wrapper and copied
next to it in `app.asar` by `build.sh`:

- `parseDecorationLayout` — GTK `gtk-decoration-layout` semantics: the first
  entry is the leftmost button on either side, `menu`/`appmenu`/`icon`/
  `spacer` are ignored, duplicates dropped, no colon means all-left.
  `layoutFromFiles` reads `gtk-{2,3,4}.0` settings first (no subprocess);
  `resolveControlsAsync` asks `gsettings` in the background only when the files
  do not set the key (GNOME keeps it in dconf).
- `buildControlCss` — `style: 'glyph'` builds desktop-style controls
  (transparent at rest, 16 px glyphs recoloured via `svg *` because Figma
  hard-codes `fill="#000"`, hover circle, red close hover), while
  `style: 'dots'` builds the default CutefishOS traffic lights
  (`DOT_COLORS`: red/yellow/green, glyph on hover). Both dim when unfocused,
  hide in fullscreen, and pad the tab list only on the sides that carry buttons.
- `dragSegments` — the gaps between controls, returned as `[start, end]` pixel
  offsets. The preload turns each gap into a drag strip; covering the whole
  caption zone would swallow the controls' clicks, because the strips are
  appended to `<html>` and stack above the shell DOM.

### `scripts/titlebar-preload.js`
Registered session-wide but inert unless the main process confirms the window is
a frameless app window (synchronous IPC query, which also reports whether the
window is native Wayland):

- Adds 5 px-inset resize handles (edges + bottom corners) because Chromium
  swallows the outermost pixels of a frameless window; resizing is applied with
  `win.setBounds`.
- Adds drag strips only in the gaps around the window controls (the 76 px
  CutefishOS traffic-light zone in the default cutefish/macos modes, or the
  desktop's own control slots in system mode), so the buttons themselves keep
  receiving clicks. Window move via
  `win.setPosition`, double-click toggles maximize.
- Native Wayland: `setPosition`/`setBounds` only apply size, so the strip
  becomes a `-webkit-app-region: drag` region (Chromium calls
  `xdg_toplevel.move`) and only the `e`, `s` and `se` handles are installed —
  the edges that grow correctly when the origin is fixed.
- No effect on native-frame windows, the tray window, or the loading screen.

### `scripts/figma-native-stub.js`
- `bindings.node` stubs: dark mode via `nativeTheme`, GPU stats, eyedropper
  no-ops, dictionaries, file registration, etc.
- `desktop_rust` API: `getFonts`, `getFontsModifiedAt`, `getModifiedFonts`.
- Starts a built-in font agent at `127.0.0.1:44950` compatible with
  `neetly/figma-agent-linux` (`/figma/version`, `/figma/font-files`,
  `/figma/font-file`; preview returns 404).
- If the port is in use (`EADDRINUSE`), it defers to the existing agent.

### `scripts/font-enum/`
- `scanner.js` — `fc-list` first, manual XDG/user/system walk fallback;
  `statFontFiles()` returns mtime + size for cache keys.
- `ttf-parser.js` / `ttc-parser.js` — parse SFNT name/OS2/head/post tables.
- `cache-store.js` — versioned, atomic, owner-only JSON cache of parsed faces
  keyed by path + mtime + size, plus a discovery record (file list + watched
  directory mtimes) so a later process can skip `fc-list`.
- `index.js` — in-memory + persistent caches and JSON contracts (`getFonts`,
  `getFontFilesPayload`, …). Discovery is reused while watched directory
  mtimes are unchanged and the record is under 24 h old.
- `prewarm.js` / `prewarm-worker.js` — best-effort worker-thread scan that
  populates the cache off the main thread (`FIGMA_FONT_PREWARM`, default
  `auto` = only when the cache is cold). Any failure falls back silently to the
  synchronous path.

### `scripts/launcher-common.sh`
- Display: XWayland by default on Wayland; native Wayland if
  `FIGMA_USE_WAYLAND=1` or no `DISPLAY`; `FIGMA_USE_X11=1` forces X11.
- Auto-switch: `detect_display_backend` compares the X screen (`xdpyinfo`) with
  `_NET_DESKTOP_GEOMETRY` (`xprop`). If the screen is smaller than the desktop
  (Cutefish: 1920×1080 root, 3840×1080 desktop), X11 windows outside the screen
  render but get no input, so it uses native Wayland unless `FIGMA_USE_X11=1`.
  Costs ~5–7 ms (two short subprocesses) and only runs on Wayland sessions.
- Renderer: `FIGMA_RENDERER=auto|hardware|software`; auto selects SwiftShader
  when an X11 display has no GLX.
- Always adds `--no-sandbox` (required — Figma's preload calls
  `process.getSystemMemoryInfo()` / `getHeapStatistics()`, blocked in a
  sandboxed renderer) and `--disable-features=CustomTitlebar`.
- `register_url_scheme` sets the `figma://` handler via `xdg-mime`, but reads
  `$XDG_CONFIG_HOME/mimeapps.list` first and skips the ~80 ms `xdg-mime` spawn
  when the default is already `figma-desktop.desktop`.

---

## 6. Environment variables (public contract — keep stable)

| Variable | Effect |
| --- | --- |
| `FIGMA_DEBUG=1` | Verbose logs to stdout, opens DevTools for tray window |
| `FIGMA_USE_WAYLAND=1` | Force native Wayland |
| `FIGMA_USE_X11=1` | Force X11/XWayland even if Wayland opt-in |
| `FIGMA_RENDERER=auto\|hardware\|software` | Graphics mode selection |
| `FIGMA_TITLEBAR=cutefish\|macos\|system\|native` | Window chrome: `cutefish` (default) = CutefishOS-style rounded title bar with red/yellow/green traffic-light dots on the left, used on every desktop even non-Cutefish OSes and fixed regardless of host GTK layout; `macos` = alias for the same fixed dots; `system` = frameless desktop-style glyph buttons matching GTK layout and theme; `native` = window-manager decorations and hidden Figma caption buttons |
| `FIGMA_WINDOW_RADIUS` | Outer window corner radius in px for custom-chrome modes (default `12`, `0` disables). Applied on every Linux desktop via a transparent window, an inset contentView, and per-WebContentsView CSS `clip-path` rounding, so the result is independent of compositor support for shapes/shadows |
| `FIGMA_WINDOW_SHADOW=0` | Disable the in-window CSS drop shadow/transparent margin for custom-chrome windows (default enabled when `FIGMA_WINDOW_RADIUS > 0`) |
| `FIGMA_ELECTRON_VERSION` | Override detected Electron version |
| `FIGMA_ASAR_VERSION` | Override `@electron/asar` version (default 4.2.0) |
| `FIGMA_FONT_CACHE_FILE` | Override persistent font-metadata cache path |
| `FIGMA_FONT_CACHE_DISABLED=1` | Disable the persistent font-metadata cache |
| `FIGMA_FONT_PREWARM` | `auto` (default: cold caches only, after first content load + 1.5 s grace), `1`/`off` (force/disable worker prewarm) |
| `FIGMA_TIMING=1` | Write `[timing]` startup markers to `launcher.log` (also enabled by `FIGMA_DEBUG=1`) |
| `FIGMA_WEBGPU=auto\|vulkan\|off` | WebGPU for Figma shaders. `auto` (default) adds `--enable-unsafe-webgpu` (software adapter on native Wayland); `vulkan` also adds `--enable-features=Vulkan` (hardware adapter on X11/XWayland only); `off` keeps Chromium defaults |
| `FIGMA_GPU_FLAGS` | Extra Chromium/Electron switches appended to the launch line (troubleshooting, e.g. `--use-gl=angle --use-angle=gl`) |
| `FIGMA_GPU_PROBE=1` | Run the hidden-window WebGL probe on every launch (otherwise only when a GPU problem is signalled) |
| `FIGMA_FONT_AGENT_URL` | External font agent endpoint |
| `FIGMA_FONT_AGENT_DISABLED=1` | Disable external agent lookup |
| `FIGMA_BUILTIN_FONT_AGENT_DISABLED=1` | Disable built-in localhost helper |
| `APPIMAGE_EXTRACT_AND_RUN=1` | Run AppImage without FUSE mounting |

Logs: `~/.cache/figma-desktop-linux/launcher.log`. Graphics diagnostics are
prefixed `[diag]`: GPU feature status and devices after the first window, GPU/
renderer process crashes, renderer console errors mentioning WebGL/GL, and a
one-off WebGL probe when a problem is signalled, a WebGPU adapter probe, load
milestones (`loaded t=…ms`), `UNRESPONSIVE`/`responsive again` events with a
per-process CPU/memory snapshot, and `main process stalled N ms` (500 ms timer
drift > 1 s). The per-menu-call
`Intercepting setApplicationMenu` lines now need `FIGMA_DEBUG=1`.

---

## 7. Commands

```bash
# Build
make build                 # AppImage (default)
make build-deb             # .deb
make build-rpm             # .rpm
./build.sh --build appimage --clean no
./build.sh --exe /path/to/FigmaSetup.exe   # reuse local installer
./build.sh --clean no      # keep intermediate build/ for debugging

# Run / debug
make run
make run-debug             # FIGMA_DEBUG=1
FIGMA_TIMING=1 make run    # [timing] startup markers in launcher.log
FIGMA_RENDERER=software ./figma-desktop-*.AppImage

# Version diagnostics
make url
./figma-version-tool.sh
./figma-version-tool.sh --json --exe /path/to/FigmaSetup.exe
```

---

## 8. Testing & verification

Run the relevant suites after changes:

```bash
# Font implementation
node --test scripts/font-enum/tests/*.test.js

# Build / launcher / toolchain / packaging
node --test scripts/tests/*.test.js scripts/font-enum/tests/*.test.js

# Shell syntax
for f in build.sh figma-version-tool.sh scripts/*.sh scripts/tests/*.sh; do bash -n "$f" || exit 1; done

# Shell lint
shellcheck -x figma-version-tool.sh scripts/figma-version-common.sh scripts/launcher-common.sh

# AppImage toolchain + runtime smoke (downloads pinned tools)
bash scripts/tests/appimage-smoke.sh

# Font scan performance benchmark (Goal 1)
node scripts/font-enum/bench.js 10
```

When changing patch logic, build with `--clean no`, inspect the printed patch
messages ("patched", "already present", "Warning: … pattern not found"), and
launch with `FIGMA_DEBUG=1` before claiming success. Some tests require
`7z`, `dpkg-deb`, `rpmbuild`, `imagemagick`, and `shellcheck`; they self-skip
when tools are missing.

---

## 9. Constraints and known failure modes

- **Proprietary code**: never redistribute or attempt to deobfuscate Figma
  source beyond what patching requires. The repo provides tooling only.
- **Minified patch targets**: regex/sed patterns are release-sensitive. Prefer
  patterns that tolerate renamed identifiers and add "already applied" guards.
- **Electron version must match Figma's** or preload scripts / auth break
  (`Unable to load preload script`).
- **x86_64 only**: the Windows installer is x64. The AppImage toolchain can
  build arm64, but Figma itself cannot.
- **No auto-updates**: Squirrel updater is Windows-only; rebuild to update.
- **No eyedropper**: needs native screen capture, which is stubbed.
- **`--no-sandbox` is intentional**; removing it breaks OAuth/IPC.
- **Hard-fail patches**: `handleCommandLineArgs` exits the build if its pattern
  is missing; most others warn. Keep this behavior explicit.
- **Multi-monitor XWayland (Cutefish)**: the compositor can expose a 1920×1080
  X screen while compositing a 3840×1080 desktop. Windows moved to the other
  monitor still render but receive no pointer input (root "X" cursor). Measured
  on the dev machine (eDP-1 primary at +0+0, HDMI-A-1 at −1920+0,
  `_NET_DESKTOP_GEOMETRY` `3840,1080`, Figma saved `x:1920`). The launcher now
  switches to native Wayland when the X screen is smaller than the desktop, and
  the wrapper's bounds clamp keeps restored positions reachable. Do not "fix"
  this by moving windows with `XMoveWindow` — the WM rejects it — and note that
  `xrandr --fb` is rejected by Xwayland (screen size is compositor-owned).
- **AppImage component id** is `io.github.nickvdp.figma-desktop-linux` (may
  differ from upstream owner naming) — changing it affects desktop file /
  update identity.

---

## 10. Future goals and technical direction

These are the project's goals. Treat the levers below as **hypotheses to
measure**, not guaranteed fixes. Establish a baseline first, then change one
variable at a time and record before/after numbers.

### Goal 1 — Be faster than the previous app version

Objective: reduce cold-start time, time-to-interactive, and first-file-open
latency versus the archived baseline.

Current state / candidates:
- Font enumeration is now incremental and persisted: unchanged files are not
  re-parsed, the file list is not re-discovered while watched directories are
  unchanged, and `/figma/font-file` only rescans for unknown paths.
- Remaining lever: defer the first scan (or warm it in a worker) so a truly
  cold launch does not pay the ~100–325 ms first parse on the startup path.
  *(Partially done: worker prewarm runs after the first content load; it no
  longer slows startup but cannot win the cold-start race. Next: `fc-list`
  metadata fast path.)*
- Defer non-essential startup work (font agent, background external-agent
  fetch) until after first paint.
- Electron/V8: evaluate `--js-flags`, code caching, and trimming unused
  locales/resources.
- Avoid redundant work in the wrapper (e.g. repeated menu-hide events, debug
  logging gated behind `FIGMA_DEBUG`).
- Measure with timestamps in `launcher.log`, Chromium tracing, and
  `performance.now()` markers; compare against a saved baseline build.
  *(Done: load and real paint markers, see Progress.)*

Files: `scripts/font-enum/index.js`, `scripts/figma-native-stub.js`,
`scripts/launcher-common.sh`, `scripts/frame-fix-wrapper.js`.

Success metric: measurable reduction in cold start and first-file-open time on
the same hardware, no regression in functionality.

**Progress:** incremental parse caching, a 1 s in-memory discovery TTL, and a
versioned persistent cache (`scripts/font-enum/cache-store.js`) holding both
parsed faces and the discovery list are implemented. Warm `getFonts()` dropped
from ~94 ms to ~5 ms and payloads from ~81 ms to ~6 ms; a new-process reload
drops from ~145 ms to **~4–16 ms with zero re-parses and zero `fc-list`
scans** (see `docs/performance.md`). `getFontsModifiedAt()` dropped from ~31 ms
to ~1–5 ms. `/figma/font-file` now rescans only when the requested path is
unknown. `FIGMA_TIMING=1` writes correlated `[timing]` markers to
`launcher.log` for end-to-end measurement. A best-effort worker prewarm
(`scripts/font-enum/prewarm.js`) exists, but measurements showed it must not
run during startup: starting it at `app-ready` saved ~115 ms on the first
`getFonts()` while costing **~290 ms of time-to-first-content** (10 interleaved
pairs, cold cache), so it now starts only after the first content has loaded
(4 s fallback) plus a 1.5 s grace period in `auto` mode, which lets Figma's own
font request fill the cache first (6/6 cold launches had been running both the
synchronous scan and the worker). Startup is indistinguishable from
`FIGMA_FONT_PREWARM=off`, and
the cold-start font query stays on the main thread at ~100–140 ms until a
faster metadata source lands.

Warm-start fixes (2026-12-12): the persisted discovery record was only rewritten
when its content changed, so once it aged past the 24 h trust window `fc-list`
ran on **every** launch forever and the timestamp never refreshed. It is now
re-saved with a fresh `savedAt`: warm `getFonts()` 35–40 ms → **8–20 ms (median
~11), 0 scans**, `getFontsModifiedAt()` ~30 ms → **~8 ms**; in the packaged app
the warm font query is **27 ms vs 442 ms** on a fresh cache. Separately,
`register_url_scheme()` spawned `xdg-mime` (~81 ms) before Electron on every
launch; it now checks `mimeapps.list` first and only calls `xdg-mime` when the
handler is missing or different (**5 ms**). See `docs/performance.md`.

The wrapper emits `contents-dom-ready` /
`contents-did-finish-load` for every web contents (Figma hosts its UI in
`WebContentsView`s, so the window's own `webContents` never loads) and reads
real paint timings from the renderer with `performance.getEntriesByType('paint')`
(epoch-corrected, polled until the page paints) and navigation timing for the
same contents. Baseline over 8 warm launches, median ms after `launcher-start`:
`app-ready` 302, main window 339, dom-ready 658, load 808, **first paint = FCP
925**. That first paint is Figma's loading screen, not the editor: the local
shell is fast (TTFB ~0, paint ~725 ms), then the remote app's request starts
~940 ms, takes **~580 ms to first byte**, and the editor UI paints at **~2.1 s**
(~475 ms of remote JS after the response). A preconnect/warm-up for
`www.figma.com` was measured and rejected (TTFB 581 → 634 ms, remote paint
2077 → 2215 ms; see `docs/performance.md`). Still open: the `fc-list` metadata
path to cut the cold-cache font parse (the redundant post-24 h rescan is
fixed), and any renderer-side win that does not depend on Figma's server.

### Goal 2 — Match the real Figma app's appearance

Objective: make the Linux build look and behave like the official desktop
client (Windows/macOS), not a compromised approximation.

Current state / candidates:
- **Done: one CutefishOS-style title bar on every desktop
  (`FIGMA_TITLEBAR=cutefish`, default; `macos` alias)**. The main and detached
  windows are created frameless on a transparent surface with an inset content
  view and per-WebContentsView CSS `clip-path` rounding plus a CSS drop shadow
  (`FIGMA_WINDOW_RADIUS`, default 12, 0 disables; `FIGMA_WINDOW_SHADOW=0`
  disables the shadow margin), so the rounded outline and shell shadow work on
  X11, XWayland and Wayland without relying on compositor shapes/shadows. They
  are created frameless; the pre-existing caption button IDs
  (`#__CLOSE_CAPTION_BUTTON__`, `#__MINIMIZE_CAPTION_BUTTON__`,
  `#__MAXIMIZE_CAPTION_BUTTON__`) are restyled at runtime inside Figma's own
  38 px tab bar, and the menu chevron is hidden. By default the controls are
  12 px red/yellow/green traffic-light dots on the left (glyph on hover,
  dimmed when unfocused, hidden in fullscreen) with Figma's rounded tabs,
  regardless of the OS/desktop or its GTK layout, so the app always looks the
  same (CutefishOS-style) everywhere. Only the gaps between controls become drag
  strips, so the buttons stay clickable. Structural/ID selectors only (no
  hashed class names).
  `FIGMA_TITLEBAR=system` gives desktop-style glyph controls (24 px hit targets,
  order/side from GTK `gtk-decoration-layout`, 16 px glyphs recoloured through
  `svg *` because Figma hard-codes `fill="#000"`, hover circle, red close on
  hover) with async `gsettings` fallback. The sheet is re-inserted when the
  theme changes.
- The tab-list dropdown is right-aligned (`placement:"bottom-end"`, patched in
  `build.sh`) and the shell page hides document overflow, so the popover stays
  inside the window and no horizontal scrollbar appears at the bottom when it
  opens.
- `FIGMA_TITLEBAR=native` keeps the old native-frame layout as a fallback.
- Verified on X11 (nested server): default dots render and drag from gaps,
  close button closes, tab-list dropdown stays inside the window with no
  bottom scrollbar, system mode renders desktop glyph controls on left/right.
  Rendered harness captures match Adwaita's window controls in `system` mode.
- The launcher still passes `--disable-features=CustomTitlebar` (Figma's own
  custom titlebar stays disabled; we reuse its caption buttons).
- Open: verify Wayland-native decorations, check duplicate-tab/new-window
  parity.
- Tray notification window uses fragile class-name CSS/JS hacks
  (`desktop_dropdown_container--*`, `scroll_container--*`). Make styling
  robust and version-tolerant; prefer structural selectors over hashed names.
- Dark-mode parity via `nativeTheme`; verify light/dark and system theme.
- HiDPI/scale factor, font rendering, icons, and menu dropdown/recents parity
  with Windows.
- Wayland: `WaylandWindowDecorations`, server-side vs client-side decorations.

Files: `scripts/frame-fix-wrapper.js`, `scripts/titlebar-preload.js`,
`scripts/titlebar-layout.js`,
`build.sh` (frame/menu/shell patches), `scripts/launcher-common.sh`,
`shell.html` injection in `patch_app_asar`.

Success metric: side-by-side visual parity with the official client; no CSS
hack regressions across Figma versions.

### Goal 3 — Optimize background/resource usage for a Linux app

Objective: reduce idle CPU, memory, background network, and process count
without hurting functionality.

Current state / candidates:
- Font agent polling: external-agent fetch on a 60s TTL plus full scans on
  demand. **Lever:** event-driven refresh, back off when idle, stop when no
  Figma window is active.
- Chromium background behavior: evaluate flags such as disabling background
  networking, tuning `backgroundThrottling`, and reducing unnecessary
  renderer/utility processes. *(Tested 2026-12-10: disabling background
  networking/component update/domain reliability/phishing detection plus
  MediaRouter/OptimizationHints/Translate/GlobalMediaControls showed no
  reliable startup win in 8 ABBA-ordered pairs; not enabled. Measure medians,
  not single runs — network/scheduler noise dominates.)*
- Tray notification window lifecycle and the 10s MutationObserver cleanup.
- Trim bundled Electron resources, unused locales, spellcheck dictionaries.
- Avoid duplicate copies of Electron/resources in packaging where possible.

Files: `scripts/figma-native-stub.js`, `scripts/font-enum/*`,
`scripts/launcher-common.sh`, packaging scripts.

Success metric: lower idle CPU %, lower RSS, fewer wakeups/background requests
at steady state, measured over a fixed idle window.

### Goal 4 — Better GPU optimization, like the original app

Objective: use hardware acceleration as effectively as the official client on
Linux, with correct fallbacks.

Current state / candidates:
- `select_renderer` only detects "GLX present/absent" and otherwise keeps
  Electron defaults. **Lever:** richer detection (real GPU vs llvmpipe/
  SwiftShader, Mesa/NVIDIA/AMD), then choose appropriate flags.
- Evaluate `--enable-gpu-rasterization`, `--enable-zero-copy`,
  `--ignore-gpu-blocklist`, `--use-gl=angle`/`egl`, VA-API decode features,
  and Wayland explicit sync — only where validated.
- Ensure SwiftShader is a fallback, not the default; avoid it when a working
  GPU exists.
- Verify with `chrome://gpu` and WebGL/WebGPU smoke tests; compare frame times
  and compositor behavior on X11 and Wayland.

Files: `scripts/launcher-common.sh` (`select_renderer`,
`build_electron_args`), packaging launchers.

Success metric: hardware acceleration enabled on supported GPUs, correct
software fallback, improved rendering performance without crashes/artifacts.

---

## 11. Working agreement for AI agents

1. **Read before editing**: `build.sh` (especially `patch_app_asar`),
   `scripts/frame-fix-wrapper.js`, `scripts/figma-native-stub.js`,
   `scripts/launcher-common.sh`.
2. **Preserve idempotency and graceful failure** in patches. Add clear
   warnings and "already applied" checks; never make optional patches fatal.
3. **One change, one hypothesis.** Benchmark before/after for perf/GPU/resource
   goals; record the method and numbers.
4. **Keep the env-var contract stable** (§6). New knobs should be additive and
   documented here.
5. **Don't commit artifacts** listed in `.gitignore` (build outputs, installers,
   node_modules).
6. **Test proportionally**: shell changes → `bash -n` + `shellcheck`; JS
   changes → `node --test`; patch changes → real build with `--clean no` +
   runtime smoke.
7. **Document fragile regexes** inline with the Figma version they target and
   what breaks if they stop matching.
8. **Proprietary boundary**: tooling only; do not attempt to source Figma's
   private code.
9. When a goal conflicts with the `--no-sandbox` or Electron-version-matching
   constraints, treat those constraints as hard requirements unless proven
   otherwise with tests.

---

## 12. Definition of done checklist

- [ ] `bash -n` passes for all shell scripts.
- [ ] `shellcheck` passes for version/launcher scripts.
- [ ] Relevant `node --test` suites pass.
- [ ] A real build succeeds (`./build.sh --build appimage --clean no`).
- [ ] Patch log shows expected "patched"/"already present" messages.
- [ ] App launches with `FIGMA_DEBUG=1`; `launcher.log` has no fatal errors.
- [ ] For perf/resource/GPU goals: baseline vs new measurements recorded.
- [ ] No build artifacts or installers staged for commit.
- [ ] Any new env vars or behavior documented in this file.
