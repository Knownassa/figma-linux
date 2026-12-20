<h1 align="center">
  <img src="assets/figma-icon.svg" alt="Figma" width="42" valign="middle" />
  Figma Desktop for Linux
</h1>

<p align="center">
  <strong>The real Figma Desktop client on Linux — not a browser wrapper.</strong><br />
  Native Electron shell, system tray, <code>figma://</code> links, MCP server, local fonts,
  and the CutefishOS-style single title bar on every desktop.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Platform-Linux%20x86__64-0b7285?style=flat-square&logo=linux&logoColor=white" alt="Platform: Linux x86_64" />
  <img src="https://img.shields.io/badge/Display-X11%20%7C%20Wayland-2b8a3e?style=flat-square" alt="Display: X11 and Wayland" />
  <img src="https://img.shields.io/badge/Package-AppImage%20%7C%20deb%20%7C%20rpm-6741d9?style=flat-square" alt="Packages: AppImage, deb, rpm" />
  <img src="https://img.shields.io/badge/Fork%20of-IliyaBrook%2Ffigma--linux-495057?style=flat-square&logo=github&logoColor=white" alt="Fork of IliyaBrook/figma-linux" />
</p>

<p align="center">
  <a href="#installation"><b>Installation</b></a> ·
  <a href="#features"><b>Features</b></a> ·
  <a href="#configuration"><b>Configuration</b></a> ·
  <a href="#how-it-works"><b>How it works</b></a> ·
  <a href="#troubleshooting"><b>Troubleshooting</b></a>
</p>

<p align="center">
  <img src="assets/screenshot.png" alt="Figma Desktop for Linux showing the CutefishOS-style rounded title bar with red, yellow and green traffic-light dots" width="100%" />
</p>

---

## Overview

This project downloads the **official Windows Figma Desktop installer**, extracts the real Electron `app.asar`, applies Linux-specific patches to Figma's shipped JavaScript and native modules, bundles a matching Electron runtime, and packages the result as an **AppImage**, **.deb**, or **.rpm**.

You get the actual Figma desktop app — system tray, `figma://` protocol handling, MCP server, local fonts, native `.fig` file opening, and desktop integration — running natively on Linux.

> **Status:** This is a maintained fork of [IliyaBrook/figma-linux](https://github.com/IliyaBrook/figma-linux), archived in November 2026. The build toolchain, patches, and packaging are preserved here with additional fixes, tests, and performance work.

---

## Highlights

### What's different in this fork

| Highlight | Details |
| --- | --- |
| **CutefishOS-style title bar everywhere** | One 38 px title bar with rounded tabs and red/yellow/green traffic-light dots on the left, on every Linux desktop regardless of host OS or GTK layout. The window is frameless, with working drag gaps and edge/corner resizing. |
| **Faster warm starts** | Font discovery is persisted and reused instead of re-running `fc-list` on every launch, and `xdg-mime` is skipped when the `figma://` handler is already registered. See [Performance](#performance). |
| **Window-bounds safety net** | Windows restored outside every connected display — after unplugging a monitor, changing layouts, or on compositors with a smaller XWayland screen — are clamped back into a reachable work area. |
| **Built-in local fonts** | No separate font agent needed. AppImage, deb, and rpm builds scan system and user fonts and serve them through a localhost helper compatible with [neetly/figma-agent-linux](https://github.com/neetly/figma-agent-linux). |
| **Tested and measured** | 130 automated tests across the build, launcher, title bar, and font pipeline, plus recorded before/after numbers in [docs/performance.md](docs/performance.md). |

### Why this exists

Most "Figma for Linux" projects are browser windows pretending to be desktop apps. This one ships the real desktop client:

| Feature | This project | Browser wrappers |
| --- | :---: | :---: |
| Full desktop Electron client | Yes | No |
| System tray icon | Yes | No |
| `figma://` URL protocol handler | Yes | No |
| MCP server (`127.0.0.1:3845/mcp`) | Yes | No |
| Native `.fig` file opening | Yes | No |
| Dark mode detection | Yes | Varies |
| Figma i18n locales (7 languages) | Yes | No |
| Desktop notifications | Yes | Browser-level |
| Automatic desktop integration | Yes | Manual |
| Allow duplicate tabs (same file in multiple tabs) | Yes | No |
| Built-in local font helper | Yes | No |
| CutefishOS-style title bar on every desktop | Yes | No |

---

## Installation

### Download a prebuilt release

Grab the package for your distro from the [Releases page](https://github.com/Knownassa/figma-linux/releases/latest), then verify it against `SHA256SUMS`:

| Distro | Package | Install |
| --- | --- | --- |
| Debian, Ubuntu, Mint, Pop!_OS, Cutefish | `figma-desktop_*_amd64.deb` | `sudo apt install ./figma-desktop_*_amd64.deb` |
| Fedora, RHEL, Rocky, Alma, openSUSE | `figma-desktop-*.x86_64.rpm` | `sudo dnf install ./figma-desktop-*.x86_64.rpm` <br /> openSUSE: `sudo zypper install ./figma-desktop-*.x86_64.rpm` |
| Arch, Manjaro, NixOS, anything else | `figma-desktop-*-amd64.AppImage` | `chmod +x figma-desktop-*-amd64.AppImage` <br /> `./figma-desktop-*-amd64.AppImage` |

```bash
sha256sum -c SHA256SUMS --ignore-missing
```

All packages are **x86_64 only** (Figma's Windows installer is x64-only). Release packages are built by the [release workflow](.github/workflows/release.yml) from the official Figma installer with this repository's patches. Figma itself remains Figma, Inc.'s software. Maintainers can publish a new release from the Actions tab (**build release packages** → *Run workflow*); set the optional `tag` input (for example `126.13.5-2`) to publish a fork revision when Figma's version number itself has not changed.

### Build and install from source

```bash
git clone https://github.com/Knownassa/figma-linux.git
cd figma-linux
./build.sh --build deb        # or: --build rpm / --build appimage
```

```bash
# Debian / Ubuntu
sudo apt install ./figma-desktop_*.deb

# Fedora / RHEL
sudo dnf install ./figma-desktop-*.rpm

# Or run the AppImage directly
chmod +x figma-desktop-*.AppImage
./figma-desktop-*.AppImage
```

On first AppImage launch the app automatically:

- Creates a `.desktop` entry in `~/.local/share/applications/`
- Registers itself as the `figma://` URL handler
- Copies the Figma icon to your icon theme

After that, Figma appears in your application menu like any other app.

### Prerequisites

| Dependency | Purpose |
| --- | --- |
| **Node.js 22.12+** | Build scripts (the script can bootstrap a local copy if needed) |
| **7z** | Extracting the Windows installer (`p7zip-full` on Debian/Ubuntu, `7zip` on Fedora) |
| **ImageMagick** | Icon conversion |
| **wget** | Downloading the installer |

AppImage packaging uses SHA-256-verified appimagetool `1.9.1` and Type-2 runtime `20251108`. Building uses extract-and-run and does not require FUSE. Normal AppImage launch uses the bundled static FUSE support and a system `fusermount3` (or compatible `fusermount`) helper, without requiring `libfuse.so.2`. On hosts where FUSE mounting is unavailable, run with `APPIMAGE_EXTRACT_AND_RUN=1 ./figma-desktop-<version>-<arch>.AppImage`.

> The build script auto-detects missing dependencies and installs them via `apt` (Debian/Ubuntu) or `dnf` (Fedora/RHEL).

### Build options

```bash
./build.sh --build deb                     # Build a .deb package
./build.sh --build rpm                     # Build an .rpm package
./build.sh --build appimage                # Build an AppImage (explicit)
./build.sh --exe /path/to/FigmaSetup.exe   # Reuse a downloaded installer
./build.sh --clean no                      # Keep build/ for debugging
```

### Makefile shortcuts

| Command | Action |
| --- | --- |
| `make build` | Build an AppImage (default) |
| `make build-deb` | Build a `.deb` |
| `make build-rpm` | Build an `.rpm` |
| `make run` | Run the built AppImage |
| `make run-debug` | Run with `FIGMA_DEBUG=1` (logs to stdout) |
| `make clean` | Remove all build artifacts |
| `make url` | Check Figma `RELEASES` and installer URLs |

`make build` downloads the current Windows installer and uses the version of the full nupkg inside that exact download for the Linux package. `RELEASES` may lag behind the installer; this produces a warning and does not select an older build. The build log records `manifest_version`, `installer_version`, `selected_version`, and the installer's SHA-256. Failed downloads stop the build.

`make url` downloads the complete installer to a temporary directory to inspect its version. To inspect an existing installer without accessing the network:

```bash
./figma-version-tool.sh --exe /path/to/FigmaSetup.exe
./figma-version-tool.sh --json --exe /path/to/FigmaSetup.exe
./build.sh --exe build/FigmaSetup.exe --build appimage --clean no
```

The last command preserves the local installer before clearing the previous build directory.

---

## Features

### Window chrome

The window keeps a **single 38 px title bar**: the app window is frameless and Figma's own caption buttons are restyled inside its tab bar, so there is no extra native title row.

By default the app always uses the **CutefishOS look** on every Linux desktop — even on GNOME, KDE, Xfce, or another OS:

- Red, yellow, and green traffic-light dots on the left (glyphs on hover)
- Figma's rounded tabs and a single title bar
- Dimmed when unfocused, hidden in fullscreen
- Host desktop GTK layout ignored, so the app looks identical everywhere
- Only the gaps between the dots are used for dragging, so the dots stay clickable
- Rounded outer window corners on every desktop (X11/XWayland `setShape`, native Wayland `View.setBorderRadius` on a transparent surface, 12 px)
- Edge and corner resizing restored by `scripts/titlebar-preload.js`

The tab-bar menu chevron is hidden; the application menu is still installed and is shown by desktops that provide a global application menu (e.g. Cutefish's panel), while Figma's own in-app menu and keyboard shortcuts keep working.

Prefer a different chrome style?

```bash
FIGMA_TITLEBAR=system ./figma-desktop-*.AppImage # Desktop-style glyph buttons placed per GTK layout
FIGMA_TITLEBAR=native ./figma-desktop-*.AppImage # Window-manager frames + in-window menu chevron
```

- `FIGMA_TITLEBAR=system` derives button order and side from GTK's `gtk-decoration-layout` and uses desktop-style glyph buttons (transparent at rest, hover circle, red close on hover, dimmed when unfocused, hidden in fullscreen).
- `FIGMA_TITLEBAR=macos` is an alias for the default CutefishOS dots.
- `FIGMA_TITLEBAR=native` restores the window-manager decorations.

On startup the app also checks the window rectangle Figma saved in `~/.config/Figma/settings.json`. If it no longer lands on a connected display, the window is moved into the nearest work area while keeping its size, so it never opens off-screen after a monitor change.

In native Wayland mode the compositor owns window placement, so the drag gaps become `-webkit-app-region: drag` areas (Chromium asks the compositor to move the window) and the resize handles cover the right, bottom, and bottom-right edges — the sides that grow correctly when only the size can change.

### Local fonts

The app includes a built-in font helper, so AppImage, deb, and rpm builds expose installed system and user fonts without a separate `figma-agent-linux` install. On launch, the patched native stub starts a localhost helper compatible with [neetly/figma-agent-linux](https://github.com/neetly/figma-agent-linux) at `127.0.0.1:44950` and serves the same data through Figma's desktop font APIs.

This covers the normal font picker and the **Installed by you** flow. If you already run an external helper on that port, this app leaves it alone. You can point the desktop stub at another endpoint with `FIGMA_FONT_AGENT_URL`, disable external agent lookup with `FIGMA_FONT_AGENT_DISABLED=1`, or disable the built-in localhost helper with `FIGMA_BUILTIN_FONT_AGENT_DISABLED=1`.

Font metadata is cached in `~/.cache/figma-desktop-linux/fonts-cache.json`. The first launch parses every font; later launches reuse the cache while file mtimes are unchanged. Delete the file to force a full rescan, or set `FIGMA_FONT_CACHE_DISABLED=1` to skip the cache entirely.

### Allow duplicate tabs

In the official Figma client, clicking a file that's already open simply switches to the existing tab — there's no way to open the same file in two tabs side by side. This build adds an **Allow Duplicate Tabs** toggle in the system tray menu.

1. Right-click the Figma icon in the system tray.
2. Check **Allow Duplicate Tabs**.
3. Click any file from Home, Starred, Recents, or anywhere else — it opens in a new tab even if it is already open.

Uncheck the toggle to restore the default behavior. This is useful when you need to view different pages or sections of the same file simultaneously.

### MCP server

When Figma Desktop is running, it exposes an MCP (Model Context Protocol) server at:

```text
http://127.0.0.1:3845/mcp
```

This is the same MCP endpoint available in the Windows and macOS clients. Connect any MCP-compatible tool (Claude Code, Cursor, VS Code extensions, etc.) to interact with the running Figma instance — inspect documents, export assets, run code generation, and more.

---

## Display and graphics

The launcher handles both X11 and Wayland:

| Environment | Behavior |
| --- | --- |
| **X11** | Works out of the box |
| **Wayland** (default) | Uses XWayland, unless its X screen is smaller than the desktop |
| **Wayland** (native) | Opt-in, automatic when `DISPLAY` is absent, or when XWayland cannot cover every monitor |

```bash
# Force native Wayland mode
FIGMA_USE_WAYLAND=1 ./figma-desktop-*.AppImage

# Force XWayland when both are available
FIGMA_USE_X11=1 ./figma-desktop-*.AppImage
```

Some compositors (Cutefish is one) expose an XWayland screen that is smaller than the desktop they composite — for example a 1920×1080 X screen while the desktop spans 3840×1080. Windows moved outside that screen keep rendering but never receive pointer input, and the pointer falls back to the root "X" cursor. The launcher compares the X screen size with `_NET_DESKTOP_GEOMETRY` at startup and, when the screen does not cover the desktop, runs Figma natively on Wayland instead. Every monitor then accepts input. `FIGMA_USE_X11=1` overrides this and keeps XWayland.

### Renderer selection

The shared launcher selects the graphics mode at startup for AppImage, deb, and rpm. With `FIGMA_RENDERER=auto` (the default), an X11/XWayland display confirmed to lack GLX uses SwiftShader as a software OpenGL ES driver, keeping WebGL available for design files. Other sessions keep Electron's graphics defaults.

The X11 check uses optional `xdpyinfo` and `timeout`, with a three-second limit; if the tools or display information are unavailable, the launcher keeps Electron's defaults. On systems without these tools, select software mode explicitly if needed.

```bash
FIGMA_RENDERER=software ./figma-desktop-*.AppImage  # Software OpenGL ES
FIGMA_RENDERER=hardware ./figma-desktop-*.AppImage  # Electron graphics defaults
```

Software rendering uses the CPU and can be slower on large designs. GLX presence does not guarantee a working GPU driver; `FIGMA_RENDERER=software` also provides a manual fallback for driver problems.

### WebGPU

**"Shaders require WebGPU support"**: Chromium exposes no WebGPU adapter on Linux by default. The launcher enables `--enable-unsafe-webgpu` (a software adapter on native Wayland, where Vulkan cannot run). For a hardware adapter use X11:

```bash
FIGMA_USE_X11=1 FIGMA_WEBGPU=vulkan figma-desktop
```

Check the `[diag] webgpu probe` line in the log.

---

## Configuration

All environment variables are additive and optional.

### Window and display

| Variable | Effect |
| --- | --- |
| `FIGMA_TITLEBAR=cutefish\|macos\|system\|native` | Window chrome. `cutefish` (default) = CutefishOS-style traffic-light dots on the left, fixed on every OS; `macos` = alias; `system` = desktop glyph buttons per GTK layout; `native` = window-manager decorations. |
| `FIGMA_WINDOW_RADIUS` | Rounded outer window corner radius in px for custom chrome (default `12`; `0` disables). Applied via `setShape` on X11/XWayland and `contentView.setBorderRadius` on native Wayland. |
| `FIGMA_USE_WAYLAND=1` | Force native Wayland. |
| `FIGMA_USE_X11=1` | Force X11/XWayland even when native Wayland is available. |
| `FIGMA_RENDERER=auto\|hardware\|software` | Graphics mode selection. |

### Graphics

| Variable | Effect |
| --- | --- |
| `FIGMA_WEBGPU=auto\|vulkan\|off` | WebGPU for Figma shaders. `auto` (default) adds `--enable-unsafe-webgpu`; `vulkan` also adds `--enable-features=Vulkan` (X11/XWayland only); `off` keeps Chromium defaults. |
| `FIGMA_GPU_FLAGS` | Extra Chromium/Electron switches appended to the launch line, e.g. `--use-gl=angle --use-angle=gl`. |
| `FIGMA_GPU_PROBE=1` | Run the hidden-window WebGL probe on every launch (otherwise only when a GPU problem is signalled). |

### Fonts and performance

| Variable | Effect |
| --- | --- |
| `FIGMA_FONT_CACHE_FILE` | Override the persistent font-metadata cache path. |
| `FIGMA_FONT_CACHE_DISABLED=1` | Disable the persistent font-metadata cache. |
| `FIGMA_FONT_PREWARM` | `auto` (default: cold caches only, after first content load + 1.5 s grace), `1` (force), or `off` (disable) worker prewarm. |
| `FIGMA_FONT_AGENT_URL` | Use an external font agent endpoint. |
| `FIGMA_FONT_AGENT_DISABLED=1` | Disable external agent lookup. |
| `FIGMA_BUILTIN_FONT_AGENT_DISABLED=1` | Disable the built-in localhost helper. |
| `FIGMA_TIMING=1` | Write `[timing]` startup markers to `launcher.log` (also enabled by `FIGMA_DEBUG=1`). |

### Build and diagnostics

| Variable | Effect |
| --- | --- |
| `FIGMA_DEBUG=1` | Verbose logs to stdout; opens DevTools for the tray window. |
| `FIGMA_ELECTRON_VERSION` | Override the detected Electron version. |
| `FIGMA_ASAR_VERSION` | Override the `@electron/asar` version (default `4.2.0`). |
| `APPIMAGE_EXTRACT_AND_RUN=1` | Run an AppImage without FUSE mounting. |

---

## Performance

Startup work is measured before and after every change; the method and numbers live in [docs/performance.md](docs/performance.md). Current results on the development machine (397 font files, warm cache):

| Measurement | Before | After |
| --- | --- | --- |
| Warm `getFonts()` in a fresh process | 35–40 ms, 1 `fc-list` scan | **8–20 ms (median ~11), 0 scans** |
| `getFontsModifiedAt()` | ~30 ms | **~8 ms** |
| Font query in the packaged app (fresh profile) | 442 ms cold | **27 ms warm** |
| `figma://` handler check before Electron starts | ~81 ms | **~5 ms** |

Set `FIGMA_TIMING=1` to write `[timing]` markers (app-ready, window, DOM ready, load, first paint) to `~/.cache/figma-desktop-linux/launcher.log` and compare your own runs.

---

## How it works

The build script performs a multi-stage pipeline:

1. **Extract** — Downloads (or uses a local copy of) `FigmaSetup.exe`, unpacks the Squirrel/NuGet package, and reaches `app.asar`.
2. **Detect** — Reads the Electron version from `Figma.exe` and installs the matching Electron runtime and `@electron/asar`.
3. **Patch** — Applies Linux-specific fixes to the extracted `app.asar`:
   - Uses a frameless window with one macOS-like CutefishOS-style rounded title bar and rounded outer corners on every desktop, including native Wayland; `FIGMA_TITLEBAR=system|native` switches styles.
   - Stubs Windows/macOS native modules (`bindings.node`, `desktop_rust.node`) with JS equivalents.
   - Spoofs the renderer User-Agent as Windows so Figma enables desktop and local-font flows.
   - Starts a built-in Linux font helper and scans system/user font directories.
   - Fixes `handleCommandLineArgs` to find `figma://` URLs in Linux's argv layout.
   - Fixes Linux tray behavior, native frame sizing, menu visibility, and duplicate-tab handling.
4. **Package** — Bundles a matching Electron binary and patched `app.asar` into your chosen format.
5. **Integrate** — On first launch, the AppImage registers a `.desktop` file, the `figma://` URI handler, and the Figma icon.

### What gets patched

- **Window shell** — frameless single-title-bar chrome, hidden menu bar, Windows caption buttons restyled to CutefishOS-style controls, and stale content bounds fixed after Linux tiling/maximize events.
- **Native modules** — redirects `bindings.node` and `desktop_rust.node` imports to `figma-native-stub.js`, including the `bindings_worker.js` utility process used for font enumeration.
- **Local fonts** — starts a built-in localhost helper at `127.0.0.1:44950` with `/figma/version`, `/figma/font-files`, and `/figma/font-file`, backed by the pure JS scanner in `scripts/font-enum/`.
- **Linux argument handling** — rewrites `handleCommandLineArgs` so `figma://` URLs and file paths are found even when Electron inserts Linux launcher flags before the app path.
- **Tray integration** — fixes right-click context menus on Linux, adds the persistent **Allow Duplicate Tabs** toggle, and keeps tray notifications debuggable with `FIGMA_DEBUG=1`.
- **Package entrypoint** — updates the packaged `package.json` to load `frame-fix-wrapper.js` before Figma's original entry point.

### Project layout

```text
figma-desktop-linux/
  build.sh                          # Main orchestrator
  Makefile                          # Build/run shortcuts
  figma-version-tool.sh             # Compare RELEASES vs FigmaSetup.exe versions
  scripts/
    frame-fix-wrapper.js            # BrowserWindow patches: chrome, bounds, UA, menus
    titlebar-preload.js             # Title-bar drag gaps + edge/corner resize
    titlebar-layout.js              # Desktop window-control layout + styling
    figma-native-stub.js            # JS stubs for Windows/macOS native modules
    font-enum/                      # Pure JS local/system font scanner + parser + cache
    launcher-common.sh              # Shared X11/Wayland detection logic
    build-appimage.sh               # AppImage packaging
    build-deb-package.sh            # Debian packaging
    build-rpm-package.sh            # RPM packaging
  docs/performance.md               # Measured startup work, before/after
  .github/workflows/                # Tests, release builds, and repository workflows
```

---

## Development

Run the test suites after changing scripts, patches, or the launcher:

```bash
# Font implementation
node --test scripts/font-enum/tests/*.test.js

# Build, launcher, toolchain, title bar, and packaging
node --test scripts/tests/*.test.js scripts/font-enum/tests/*.test.js

# Shell syntax
for f in build.sh figma-version-tool.sh scripts/*.sh scripts/tests/*.sh; do
  bash -n "$f" || exit 1
done

# Shell lint (when installed)
shellcheck -x figma-version-tool.sh scripts/figma-version-common.sh scripts/launcher-common.sh
```

Some tests require `7z`, `dpkg-deb`, `rpmbuild`, ImageMagick, and `shellcheck`; they self-skip when tools are missing. When changing patch logic, build with `./build.sh --build appimage --clean no` and inspect the patch log for "patched", "already present", or "Warning: … pattern not found" messages.

---

## Troubleshooting

Logs are written to `~/.cache/figma-desktop-linux/launcher.log`.

### Debug logging

```bash
# Run with debug output to the terminal
FIGMA_DEBUG=1 ./figma-desktop-*.AppImage

# Or via Make
make run-debug
```

`FIGMA_DEBUG=1` enables verbose logging to stdout and automatically opens DevTools for the tray notification window (Feed).

### Graphics and WebGL

Figma needs WebGL. Every launch writes a `[diag]` summary (GPU features, devices, crashes, and WebGL errors) to the log:

```bash
grep '\[diag\]' ~/.cache/figma-desktop-linux/launcher.log

FIGMA_GPU_PROBE=1 figma-desktop                    # also log a WebGL2/WebGL1 probe
FIGMA_RENDERER=software figma-desktop              # CPU WebGL (SwiftShader) fallback
FIGMA_USE_X11=1 figma-desktop                      # XWayland instead of native Wayland
FIGMA_GPU_FLAGS='--use-gl=angle --use-angle=gl' figma-desktop  # extra Chromium switches
```

- **"Shaders require WebGPU support"** — see [WebGPU](#webgpu).
- **App feels frozen on start?** The log records `loaded t=…ms` milestones, `UNRESPONSIVE` events with a process CPU/memory snapshot, and `main process stalled` lines. Attach `grep '\[diag\]'` output to a bug report.
- **Hybrid Intel/NVIDIA laptops** may show a harmless `nv_gbm ... GBM-DRV error` line; check the `[diag] webgl probe` line for the real result.

Please attach the `[diag]` lines when reporting an issue.

### Developer Tools shortcuts

Figma Desktop includes built-in DevTools accessible via keyboard shortcuts (menu bar: **Help → Troubleshooting**):

| Shortcut | What it opens |
| --- | --- |
| `Ctrl+Alt+I` | DevTools for the **active tab** (editor, files — main Figma content) |
| `Shift+Ctrl+Alt+I` | DevTools for the **shell** (window frame, tab bar, sidebar) |

> **Tip:** The menu bar is hidden by default. Press `Alt` to toggle it and access **Help → Troubleshooting** for additional debug options including saving debug info, network logs, and performance logs.

---

## Known limitations

- **No auto-updates** — The Squirrel updater is Windows-only. Rebuild to update to a new Figma version.
- **No eyedropper tool** — Requires native screen capture (`bindings.node`), which is stubbed.
- **x86_64 only** — Figma's Windows installer is x86_64-only.
- **Font preview endpoint is not implemented** — Fonts load through the built-in helper, but `/figma/font-preview` currently returns 404.
- **Some compositors hand X11 apps a smaller screen than the desktop** — On Cutefish (and a few others), the XWayland screen can cover only one monitor while the desktop spans both. X11 windows moved to the other monitor then render but stop receiving clicks, and the pointer falls back to the root "X" cursor. The launcher detects this (X screen smaller than `_NET_DESKTOP_GEOMETRY`) and starts Figma natively on Wayland, where every monitor accepts input; `FIGMA_USE_X11=1` forces XWayland. The startup bounds check also keeps restorable positions on a reachable display.

---

## License

This project provides build tooling only. Figma Desktop is proprietary software owned by Figma, Inc. By using this project you agree to [Figma's Terms of Service](https://www.figma.com/tos/).
