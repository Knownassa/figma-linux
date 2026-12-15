<h1 align="center">
  <img src="assets/figma-icon.svg" alt="Figma" width="38" valign="middle" />
  Figma Desktop for Linux
</h1>

<p align="center">
  Run the <b>real</b> Figma Desktop app on Linux — not a browser wrapper, not a web app,<br/>
  but the actual Electron-based desktop client with full functionality.
</p>

<p align="center">
  <img src="assets/screenshot.png" alt="Figma Desktop for Linux with a single title bar and desktop-native window controls" width="900" />
</p>

<p align="center">
  <a href="https://github.com/Knownassa/figma-linux"><img src="https://img.shields.io/badge/Fork%20of-IliyaBrook%2Ffigma--linux-blue?style=for-the-badge&logo=github" alt="Fork of IliyaBrook/figma-linux" /></a>
  &nbsp;
  <img src="https://img.shields.io/badge/Platform-Linux%20x86__64-orange?style=for-the-badge&logo=linux&logoColor=white" alt="Platform" />
  &nbsp;
  <img src="https://img.shields.io/badge/Display-X11%20%7C%20Wayland-green?style=for-the-badge" alt="Display Server" />
  &nbsp;
  <img src="https://img.shields.io/badge/Package-AppImage%20%7C%20deb%20%7C%20rpm-purple?style=for-the-badge" alt="Packages" />
</p>

This project extracts the official Figma Desktop Windows installer, patches it for Linux compatibility, and packages it as an **AppImage**, **.deb**, or **.rpm**. You get the real desktop client experience: system tray icon, `figma://` protocol handling, MCP server support, local font support, and offline file opening.

## Status

This is a maintained fork of [IliyaBrook/figma-linux](https://github.com/IliyaBrook/figma-linux), which was archived in November 2026. The build toolchain, the patches, and the packaging are the same; the fork adds the changes below and keeps them tested. Prebuilt binaries are not published here yet — build them locally with `./build.sh`.

### What's different in this fork

| Change | What it does |
| --- | --- |
| **One title bar, CutefishOS style on every desktop (default)** | The main window is frameless and the existing caption buttons are restyled inside Figma's own 38 px tab bar, so there is no extra native title row. The default look is the CutefishOS-style rounded title bar with red/yellow/green traffic-light dots on the left (glyph on hover) and rounded tabs, on every Linux desktop regardless of the host OS or its GTK layout. Drag and edge/corner resizing are restored by `scripts/titlebar-preload.js`. `FIGMA_TITLEBAR=macos` is an alias for the same fixed dots look, `system` uses desktop-style glyph buttons matching `gtk-decoration-layout`, and `native` restores window-manager decorations. |
| **Faster warm starts** | Font discovery is persisted and reused instead of re-running `fc-list` every launch, and the launcher no longer spawns `xdg-mime` when the `figma://` handler is already registered. Warm `getFonts()` dropped from 35–40 ms to 8–20 ms with zero scans; the URL-scheme check went from ~81 ms to ~5 ms. See [docs/performance.md](docs/performance.md). |
| **Window-bounds safety net** | A window restored outside every connected display (monitor unplugged, layout changed, or a compositor whose X screen is smaller than its desktop) is clamped back into a reachable work area instead of opening where it cannot be clicked. |
| **Tests and notes** | 130 automated tests across the build, launcher, title bar, and font pipeline, plus measured performance notes for every startup change. |

## Why This Exists

Every other "Figma for Linux" project is just a browser window pretending to be a desktop app. This one is different:

| Feature                                           | This project                  | Browser wrappers |
| ------------------------------------------------- | ----------------------------- | ---------------- |
| Full desktop Electron client                      | Yes                           | No               |
| System tray icon                                  | Yes                           | No               |
| `figma://` URL protocol handler                   | Yes                           | No               |
| MCP server (`127.0.0.1:3845/mcp`)                 | Yes                           | No               |
| Native `.fig` file opening                        | Yes                           | No               |
| Dark mode detection                               | Yes                           | Varies           |
| Figma i18n locales (7 languages)                  | Yes                           | No               |
| Desktop notifications                             | Yes                           | Browser-level    |
| Auto desktop integration                          | Yes                           | Manual           |
| Allow duplicate tabs (same file in multiple tabs) | Yes                           | No               |
| Built-in local font helper                        | Yes, no separate agent needed | No               |
| macOS-style title bar on Linux                    | Yes                           | No               |

## How It Works

The build script performs a multi-stage pipeline:

1. **Extract** — Downloads (or uses a local copy of) `FigmaSetup.exe`, unpacks the Squirrel/NuGet package to reach `app.asar`
2. **Patch** — Applies Linux-specific fixes:
   - Uses a frameless window with one title bar whose default look is CutefishOS-style traffic-light dots and rounded tabs on every desktop, even on non-Cutefish OSes; `FIGMA_TITLEBAR=system|native` switches to desktop glyph buttons or window-manager frames
   - Stubs Windows/macOS native modules (`bindings.node`, `desktop_rust.node`) with JS equivalents
   - Spoofs the renderer User-Agent as Windows so Figma enables the desktop/local font flows
   - Starts a built-in Linux font helper and scans system/user font directories
   - Fixes `handleCommandLineArgs` to find `figma://` URLs in Linux's argv layout
   - Fixes Linux tray behavior, native frame sizing, menu visibility, and duplicate-tab handling
3. **Package** — Bundles a matching Electron binary + patched `app.asar` into your chosen format
4. **Integrate** — On first launch, the AppImage automatically registers a `.desktop` file and `figma://` URI handler

### Troubleshooting WebGL / graphics

Figma needs WebGL. Every launch logs a `[diag]` summary (GPU features, devices, GPU crashes, WebGL errors) to `~/.cache/figma-desktop-linux/launcher.log`:

```bash
grep '\[diag\]' ~/.cache/figma-desktop-linux/launcher.log
FIGMA_GPU_PROBE=1 figma-desktop      # also log a WebGL2/WebGL1 probe
FIGMA_RENDERER=software figma-desktop   # CPU WebGL (SwiftShader) if the GPU path is broken
FIGMA_USE_X11=1 figma-desktop        # XWayland instead of native Wayland
FIGMA_GPU_FLAGS='--use-gl=angle --use-angle=gl' figma-desktop   # extra Chromium switches
```

**"Shaders require WebGPU support"**: Chromium exposes no WebGPU adapter on Linux by default. The launcher now enables `--enable-unsafe-webgpu` (a software adapter on native Wayland, where Vulkan cannot run). For a hardware adapter use X11: `FIGMA_USE_X11=1 FIGMA_WEBGPU=vulkan figma-desktop`. Check `[diag] webgpu probe` in the log.

**App feels frozen on start?** The log records `loaded t=…ms` milestones, `UNRESPONSIVE` events with a process CPU/memory snapshot, and `main process stalled` lines. Attach `grep '\[diag\]'` output to a bug report.

On hybrid Intel/NVIDIA laptops a harmless `nv_gbm ... GBM-DRV error` line may appear; check the `[diag] webgl probe` line for the real result. Please attach the `[diag]` lines when reporting an issue.

## Installation

### Download a prebuilt release

Grab the package for your distro from the [Releases page](https://github.com/Knownassa/figma-linux/releases/latest), and check it against `SHA256SUMS`:

| Distro | File | Install |
| --- | --- | --- |
| Debian, Ubuntu, Mint, Pop!_OS, Cutefish | `figma-desktop_*_amd64.deb` | `sudo apt install ./figma-desktop_*_amd64.deb` |
| Fedora, RHEL, Rocky, Alma, openSUSE | `figma-desktop-*.x86_64.rpm` | `sudo dnf install ./figma-desktop-*.x86_64.rpm` (openSUSE: `sudo zypper install ./figma-desktop-*.x86_64.rpm`) |
| Arch, Manjaro, NixOS, anything else | `figma-desktop-*-amd64.AppImage` | `chmod +x figma-desktop-*-amd64.AppImage && ./figma-desktop-*-amd64.AppImage` |

```bash
sha256sum -c SHA256SUMS --ignore-missing
```

All packages are x86_64 only (Figma's Windows installer is x64-only). They are built by the [release workflow](.github/workflows/release.yml) from the official Figma installer with this repository's patches; Figma itself remains Figma, Inc.'s software. Maintainers can publish a new release from the Actions tab (**build release packages** → *Run workflow*).

### Build and install from source

Building produces a single file you can install or run directly:

```bash
git clone https://github.com/Knownassa/figma-linux.git
cd figma-linux

./build.sh --build deb        # or: --build rpm / --build appimage
```

```bash
# Debian/Ubuntu
sudo apt install ./figma-desktop_*.deb

# Fedora/RHEL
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

### Local Fonts

The app includes a built-in font helper, so AppImage, deb, and rpm builds expose installed system/user fonts without a separate `figma-agent-linux` install. On launch, the patched native stub starts a localhost helper compatible with [neetly/figma-agent-linux](https://github.com/neetly/figma-agent-linux) at `127.0.0.1:44950` and serves the same data through Figma's desktop font APIs.

This covers the normal font picker and the **Installed by you** flow. If you already run an external helper on that port, this app leaves it alone. You can point the desktop stub at another endpoint with `FIGMA_FONT_AGENT_URL`, disable external agent lookup with `FIGMA_FONT_AGENT_DISABLED=1`, or disable the built-in localhost helper with `FIGMA_BUILTIN_FONT_AGENT_DISABLED=1`.

Font metadata is cached in `~/.cache/figma-desktop-linux/fonts-cache.json`. The first launch parses every font; later launches reuse the cache while file mtimes are unchanged. Delete the file to force a full rescan, or set `FIGMA_FONT_CACHE_DISABLED=1` to skip the cache entirely.

### Prerequisites

- **Node.js 22.12+** (or the script installs it locally)
- **7z** — for extracting the Windows installer (`p7zip-full` on Debian/Ubuntu, `7zip` on Fedora)
- **ImageMagick** — for icon conversion
- **wget** — for downloading the installer

AppImage packaging uses SHA-256-verified appimagetool `1.9.1` and Type-2 runtime `20251108`. Building uses extract-and-run and does not require FUSE. Normal AppImage launch uses the bundled static FUSE support and a system `fusermount3` (or compatible `fusermount`) helper, without requiring `libfuse.so.2`. On hosts where FUSE mounting is unavailable, use `APPIMAGE_EXTRACT_AND_RUN=1 ./figma-desktop-<version>-<arch>.AppImage`.

> The build script auto-detects missing dependencies and installs them via `apt` (Debian/Ubuntu) or `dnf` (Fedora/RHEL).

#### Build Options

```bash
# Build a .deb package (Debian/Ubuntu)
./build.sh --build deb

# Build an .rpm package (Fedora/RHEL)
./build.sh --build rpm

# Build an AppImage (explicit)
./build.sh --build appimage

# Use a previously downloaded installer (skip download)
./build.sh --exe /path/to/FigmaSetup.exe

# Keep intermediate build files for debugging
./build.sh --clean no
```

#### Makefile Shortcuts

```bash
make build          # Build AppImage (default)
make build-deb      # Build .deb
make build-rpm      # Build .rpm
make run            # Run the built AppImage
make run-debug      # Run with FIGMA_DEBUG=1 (logs to stdout)
make clean          # Remove all build artifacts
make url            # Check Figma RELEASES and installer URLs
```

`make build` downloads the current Windows installer and uses the version of the
full nupkg inside that exact download for the Linux package. `RELEASES` may lag
behind the installer; this produces a warning and does not select an older build.
The build log records `manifest_version`, `installer_version`, `selected_version`,
and the installer's SHA-256. Failed downloads stop the build.

`make url` downloads the complete installer to a temporary directory to inspect
its version. To inspect an existing installer without accessing the network, run
`./figma-version-tool.sh --exe /path/to/FigmaSetup.exe`; add `--json` for machine
readable output. `./build.sh --exe build/FigmaSetup.exe --build appimage --clean no`
preserves the local installer before clearing the previous build directory.

## MCP Server

When Figma Desktop is running, it exposes an MCP (Model Context Protocol) server at:

```
http://127.0.0.1:3845/mcp
```

This is the same MCP endpoint available in the Windows/macOS clients. You can connect any MCP-compatible tool (Claude Code, Cursor, VS Code extensions, etc.) to interact with the running Figma instance — inspect documents, export assets, run code generation, and more.

## Display Server Support

The launcher handles both X11 and Wayland:

| Environment           | Behavior                                       |
| --------------------- | ---------------------------------------------- |
| **X11**               | Works out of the box                           |
| **Wayland** (default) | Uses XWayland, unless its X screen is smaller than the desktop |
| **Wayland** (native)  | Opt-in, automatic when `DISPLAY` is absent, or when XWayland cannot cover every monitor |

```bash
# Force native Wayland mode
FIGMA_USE_WAYLAND=1 ./figma-desktop-*.AppImage

# Force XWayland when both are available
FIGMA_USE_X11=1 ./figma-desktop-*.AppImage
```

Some compositors (Cutefish is one) expose an XWayland screen that is smaller
than the desktop they composite — for example a 1920×1080 X screen while the
desktop spans 3840×1080. Windows moved outside that screen keep rendering but
never receive pointer input, and the pointer falls back to the root “X” cursor.
The launcher compares the X screen size with `_NET_DESKTOP_GEOMETRY` at startup
and, when the screen does not cover the desktop, runs Figma natively on Wayland
instead. Every monitor then accepts input. `FIGMA_USE_X11=1` overrides this and
keeps XWayland.

### Renderer selection

The shared launcher selects the graphics mode at startup for AppImage, deb, and
rpm. With `FIGMA_RENDERER=auto` (the default), an X11/XWayland display confirmed
to lack GLX uses SwiftShader as a software OpenGL ES driver, keeping WebGL
available for design files. Other sessions keep Electron's graphics defaults.
The X11 check uses optional `xdpyinfo` and `timeout`, with a three-second limit;
if the tools or display information are unavailable, the launcher keeps Electron's
defaults. On systems without these tools, select software mode explicitly if needed.

```bash
FIGMA_RENDERER=software ./figma-desktop-*.AppImage  # Software OpenGL ES
FIGMA_RENDERER=hardware ./figma-desktop-*.AppImage  # Electron graphics defaults
```

Software rendering uses the CPU and can be slower on large designs. GLX presence
does not guarantee a working GPU driver; `FIGMA_RENDERER=software` also provides
a manual fallback for driver problems.

### Window chrome

The window keeps a single 38 px title bar: the app window is frameless and
Figma's own caption buttons are restyled inside its tab bar, so there is no
extra native title row.

By default the window always uses the CutefishOS look on every Linux desktop,
even when running on GNOME, KDE, Xfce, or another OS: red/yellow/green
traffic-light dots on the left (glyph on hover), dimmed when the window is
unfocused, hidden in fullscreen, with Figma's rounded tabs and a single 38 px
title bar. The host desktop's GTK layout is ignored in this default mode, so
the app looks identical everywhere. Only the gaps between the dots are used
for window dragging, so the dots stay clickable. Window dragging and edge
resizing are handled by the build. The tab-bar menu chevron is hidden; the
application menu is still installed and is shown by desktops that provide a
global application menu (e.g. Cutefish's panel), and Figma's own in-app menu and
keyboard shortcuts keep working.

If you prefer controls that follow your desktop instead, `FIGMA_TITLEBAR=system`
derives button order and side from GTK's `gtk-decoration-layout` and uses
desktop-style glyph buttons (transparent at rest, hover circle, red close on
hover, dimmed when unfocused, hidden in fullscreen). `FIGMA_TITLEBAR=macos` is
an alias for the default CutefishOS dots.

```bash
FIGMA_TITLEBAR=system ./figma-desktop-*.AppImage # Desktop-style glyph buttons placed per your GTK layout
FIGMA_TITLEBAR=native ./figma-desktop-*.AppImage # Window-manager frames + in-window menu chevron
```

On startup the build also checks the window rectangle Figma saved in
`~/.config/Figma/settings.json`. If it no longer lands on a connected display,
the window is moved into the nearest work area, keeping its size, so the app
never opens off-screen after a monitor change.

In native Wayland mode the compositor owns window placement, so the drag gaps
become `-webkit-app-region: drag` areas (Chromium asks the compositor to move
the window) and the resize handles cover the right, bottom and bottom-right
edges — the sides that grow correctly when only the size can change.

## Extra Features

This build includes enhancements not available in the official Figma Desktop client:

### Allow Duplicate Tabs

In the official Figma client, clicking a file that's already open simply switches to the existing tab — there's no way to open the same file in two tabs side by side. This build adds a **"Allow Duplicate Tabs"** toggle in the system tray menu.

**How to use:** Right-click the Figma icon in the system tray and check **"Allow Duplicate Tabs"**. Now clicking any file (from Home, Starred, Recents, or anywhere) will always open it in a new tab, even if it's already open. Uncheck to restore the default behavior.

This is useful when you need to view different pages or sections of the same file simultaneously.

## Performance

Startup work is measured before and after every change; the method and numbers live in [docs/performance.md](docs/performance.md). Current results on the development machine (397 font files, warm cache):

| Measurement | Before | After |
| --- | --- | --- |
| Warm `getFonts()` in a fresh process | 35–40 ms, 1 `fc-list` scan | **8–20 ms (median ~11), 0 scans** |
| `getFontsModifiedAt()` | ~30 ms | **~8 ms** |
| Font query in the packaged app (fresh profile) | 442 ms cold | **27 ms warm** |
| `figma://` handler check before Electron starts | ~81 ms | **~5 ms** |

Set `FIGMA_TIMING=1` to write `[timing]` markers (app-ready, window, DOM ready, load, first paint) to `~/.cache/figma-desktop-linux/launcher.log` and compare your own runs.

## Debugging

Logs are written to `~/.cache/figma-desktop-linux/launcher.log`.

```bash
# Run with debug output to terminal
FIGMA_DEBUG=1 ./figma-desktop-*.AppImage

# Or via Make
make run-debug
```

Setting `FIGMA_DEBUG=1` enables verbose logging to stdout and automatically opens DevTools for the tray notification window (Feed).

### Developer Tools Shortcuts

Figma Desktop includes built-in DevTools accessible via keyboard shortcuts (menu bar: **Help → Troubleshooting**):

| Shortcut           | What it opens                                                        |
| ------------------ | -------------------------------------------------------------------- |
| `Ctrl+Alt+I`       | DevTools for the **active tab** (editor, files — main Figma content) |
| `Shift+Ctrl+Alt+I` | DevTools for the **shell** (window frame, tab bar, sidebar)          |

> **Tip:** The menu bar is hidden by default. Press `Alt` to toggle it and access **Help → Troubleshooting** for additional debug options including saving debug info, network logs, and performance logs.

## Architecture

```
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
  .github/workflows/
    font-enum-tests.yml             # Unit tests for the local font implementation
    global-workflows.yml            # Telegram, stale issue, and issue triage workflows
```

### What Gets Patched

- **Window shell** — frameless single-title-bar chrome, hidden menu bar, Windows caption buttons restyled to match the desktop's own controls, stale content bounds fixed after Linux tiling/maximize events.
- **Native modules** — redirects `bindings.node` and `desktop_rust.node` imports to `figma-native-stub.js`, including the `bindings_worker.js` utility process used for font enumeration.
- **Local fonts** — starts a built-in localhost helper at `127.0.0.1:44950` with `/figma/version`, `/figma/font-files`, and `/figma/font-file`, backed by the pure JS scanner in `scripts/font-enum/`.
- **Linux argument handling** — rewrites `handleCommandLineArgs` so `figma://` URLs and file paths are found even when Electron inserts Linux launcher flags before the app path.
- **Tray integration** — fixes right-click context menus on Linux, adds the persistent **Allow Duplicate Tabs** toggle, and keeps tray notifications debuggable with `FIGMA_DEBUG=1`.
- **Package entrypoint** — updates the packaged `package.json` to load `frame-fix-wrapper.js` before Figma's original entry point.

## Known Limitations

- **No auto-updates** — The Squirrel updater is Windows-only. Rebuild to update to a new version.
- **No eyedropper tool** — Requires native screen capture (`bindings.node`), which is stubbed.
- **x86_64 only** — Figma's Windows installer is x86_64-only.
- **Font preview endpoint is not implemented** — Fonts load through the built-in helper, but `/figma/font-preview` currently returns 404.
- **Some compositors hand X11 apps a smaller screen than the desktop** — On Cutefish (and a few others), the XWayland screen can cover only one monitor while the desktop spans both. X11 windows moved to the other monitor then render but stop receiving clicks, and the pointer falls back to the root “X” cursor. The launcher detects this (X screen smaller than `_NET_DESKTOP_GEOMETRY`) and starts Figma natively on Wayland, where every monitor accepts input; `FIGMA_USE_X11=1` forces XWayland. The startup bounds check also keeps restorable positions on a reachable display.

## License

This project provides build tooling only. Figma Desktop is proprietary software owned by Figma, Inc. By using this project you agree to [Figma's Terms of Service](https://www.figma.com/tos/).
