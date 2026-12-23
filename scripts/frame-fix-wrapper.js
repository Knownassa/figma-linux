// Inject frame fix before main app loads
const Module = require('module');
const path = require('path');
const originalRequire = Module.prototype.require;

// Startup timing markers (Goal 1). Gated by FIGMA_TIMING=1 or FIGMA_DEBUG=1;
// the launcher redirects stdout to ~/.cache/figma-desktop-linux/launcher.log,
// so these lines can be correlated with the launcher's [timing] markers.
const TIMING_ENABLED = process.env.FIGMA_TIMING === '1' || process.env.FIGMA_DEBUG === '1';
const TIMING_START = Date.now();
function timingLog(label) {
	if (!TIMING_ENABLED) return;
	try {
		const now = Date.now();
		console.log(`[timing] ${label} epoch_ms=${now} offset_ms=${now - TIMING_START}`);
	} catch (_err) {
		// Logging must never break startup.
	}
}

// Real paint and navigation timestamps, read from the renderer.
// `performance.timeOrigin` shares the wall clock with Date.now(), so renderer
// timings can be turned into epoch-ms values comparable with the launcher's
// [timing] markers. Paint entries only exist once the page has actually
// painted, which can be after did-finish-load (hidden windows), so poll a few
// times. Measurement only: every failure is ignored.
function logRendererTimings(contents, kind) {
	if (!TIMING_ENABLED || !contents) return;
	let logged = false;
	const query = () => {
		if (logged) return;
		try {
			if (typeof contents.isDestroyed === 'function' && contents.isDestroyed()) return;
			contents.executeJavaScript(
				'JSON.stringify({o: performance.timeOrigin, p: performance.getEntriesByType("paint").map(function (e) { return [e.name, e.startTime]; }), n: (function () { var e = performance.getEntriesByType("navigation")[0]; return e ? {fs: e.fetchStart, rq: e.requestStart, rs: e.responseStart, re: e.responseEnd, dc: e.domContentLoadedEventStart, dce: e.domContentLoadedEventEnd, le: e.loadEventEnd} : null; })()})',
				true
			).then(
				(raw) => {
					if (logged) return;
					let data;
					try {
						data = JSON.parse(raw);
					} catch (_err) {
						return;
					}
					if (!data || !Number.isFinite(data.o) || !Array.isArray(data.p) || data.p.length === 0) return;
					logged = true;
					for (const entry of data.p) {
						if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Number.isFinite(entry[1])) continue;
						const epoch = Math.round(data.o + entry[1]);
						console.log(`[timing] paint(${entry[0]})(${kind}) epoch_ms=${epoch} offset_ms=${epoch - TIMING_START}`);
					}
					const nav = data.n;
					if (nav && Number.isFinite(nav.rq) && Number.isFinite(nav.rs)) {
						// requestStart -> responseStart is the network wait; the rest
						// is renderer parse/execute work. Offsets share launcher-start.
						const rel = (v) => (Number.isFinite(v) ? `${Math.round(data.o + v - TIMING_START)}` : '?');
						const ttfb = Number.isFinite(nav.rs) && Number.isFinite(nav.rq) ? Math.round(nav.rs - nav.rq) : NaN;
						const response = Number.isFinite(nav.re) && Number.isFinite(nav.rs) ? Math.round(nav.re - nav.rs) : NaN;
						console.log(
							`[timing] nav(${kind}) request_offset_ms=${rel(nav.rq)} response_offset_ms=${rel(nav.rs)} ` +
							`dcl_offset_ms=${rel(nav.dce)} load_offset_ms=${rel(nav.le)} ` +
							`ttfb_ms=${Number.isFinite(ttfb) ? ttfb : '?'} response_ms=${Number.isFinite(response) ? response : '?'}`
						);
					}
				},
				() => {
					// Contents destroyed or navigation blocked the query.
				}
			);
		} catch (_err) {
			// Renderer timing is best effort.
		}
	};
	query();
	for (const delay of [300, 900, 1800, 3000]) {
		const timer = setTimeout(query, delay);
		if (typeof timer.unref === 'function') timer.unref();
	}
}

console.log('[Frame Fix] Wrapper loaded');
timingLog('wrapper-loaded');

const WIN_USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;

function applyWindowsUserAgent(webContents) {
	if (process.platform !== 'linux' || !webContents) return;
	try {
		webContents.setUserAgent(WIN_USER_AGENT);
	} catch (_err) {
		// Some utility views may not expose a mutable user agent.
	}
}

// ---- Window bounds safety net ----------------------------------------------
//
// Figma persists the main window bounds in settings.json and restores them on
// launch. When the saved rectangle no longer lands on a connected display
// (monitor unplugged/rearranged, or a compositor whose X screen is smaller
// than the desktop it still composites), the window opens where the user
// cannot reach it: it may render but receive no pointer input, or stay fully
// off-screen. Keep the requested size and clamp the position into the
// best-overlapping (or primary) display's work area. Only runs when fewer
// than 64x64 px of the window would be visible, so normal placements —
// including monitors left of the primary with negative coordinates — are
// never touched.
function sanitizeInitialBounds(options) {
	if (!options || !Number.isFinite(options.x) || !Number.isFinite(options.y)) return;
	const width = Number.isFinite(options.width) ? options.width : 0;
	const height = Number.isFinite(options.height) ? options.height : 0;
	if (width <= 0 || height <= 0) return;

	let displays;
	try {
		displays = electronModule.screen.getAllDisplays();
	} catch (_err) {
		return;
	}
	if (!Array.isArray(displays) || displays.length === 0) return;

	let best = null;
	let bestOverlap = 0;
	let reachable = false;
	for (const display of displays) {
		const area = display.workArea;
		const overlapX = Math.min(options.x + width, area.x + area.width) - Math.max(options.x, area.x);
		const overlapY = Math.min(options.y + height, area.y + area.height) - Math.max(options.y, area.y);
		if (overlapX <= 0 || overlapY <= 0) continue;
		const overlap = overlapX * overlapY;
		if (overlap > bestOverlap) {
			bestOverlap = overlap;
			best = display;
		}
		// A window is usable once a corner is on some display.
		if (overlapX >= 64 && overlapY >= 64) reachable = true;
	}
	if (reachable) return;

	let target = best;
	if (!target) {
		try {
			target = electronModule.screen.getPrimaryDisplay();
		} catch (_err) {
			return;
		}
	}
	if (!target) return;

	const area = target.workArea;
	const clamp = (value, start, end) => Math.round(Math.min(Math.max(value, start), Math.max(start, end)));
	const x = clamp(options.x, area.x, area.x + area.width - width);
	const y = clamp(options.y, area.y, area.y + area.height - height);
	console.log(
		`[Frame Fix] Window bounds ${options.x},${options.y} ${width}x${height} were outside every display; ` +
			`moved to ${x},${y} (${target.label || 'display'})`
	);
	options.x = x;
	options.y = y;
}

// ---- Desktop-matching title bar (Goal 2) -----------------------------------
//
// Figma ships the same shell UI on every platform; the 38 px tab bar renders
// Windows caption buttons on `!darwin`. We run that shell on a frameless
// window and restyle the *existing* buttons (stable IDs) so the window has a
// single title bar without touching Figma's layout code. The window manager no
// longer draws decorations, so scripts/titlebar-preload.js restores edge
// resizing and tab-bar dragging.
//
// Modes (FIGMA_TITLEBAR):
//   cutefish (default) - CutefishOS look on every desktop: rounded tab bar with
//                        red/yellow/green traffic-light dots on the left,
//                        regardless of the host OS/GTK layout.
//   macos              - alias for the same fixed left traffic-light dots.
//   system             - buttons look like the desktop's: order/side from GTK's
//                        gtk-decoration-layout, theme-appropriate colours.
//   native             - no custom chrome; the WM draws its own decorations.
const TITLEBAR_ENV = process.env.FIGMA_TITLEBAR;
const TITLEBAR_MODE =
	TITLEBAR_ENV === 'native' || TITLEBAR_ENV === 'macos' || TITLEBAR_ENV === 'cutefish' || TITLEBAR_ENV === 'system'
		? TITLEBAR_ENV
		: 'cutefish';
// Style handed to titlebar-layout: coloured dots (Cutefish/macOS look) or
// desktop-style glyph buttons (system).
const CONTROL_STYLE = TITLEBAR_MODE === 'macos' || TITLEBAR_MODE === 'cutefish' ? 'dots' : 'glyph';
const FIXED_DOTS_CONTROLS = { left: ['close', 'minimize', 'maximize'], right: [] };
// GTK layout discovery is only needed for system mode; Cutefish/macOS always
// keep the CutefishOS left-hand dots so the app looks identical on any OS.
const USES_DESKTOP_LAYOUT = TITLEBAR_MODE === 'system';
const CUSTOM_CHROME = TITLEBAR_MODE !== 'native';
// Rounded outer window corners, matching the CutefishOS compositor look on
// desktops whose WM does not round frameless windows. 0 disables the shape.
// 12 px matches the CutefishOS window outline at 1x.
const WINDOW_CORNER_RADIUS = (() => {
	const raw = process.env.FIGMA_WINDOW_RADIUS;
	if (raw === undefined || raw === '') return 12;
	const value = Number.parseInt(raw, 10);
	if (!Number.isFinite(value)) return 12;
	return Math.max(0, Math.min(40, value));
})();

// CutefishOS-style drop shadow drawn behind the rounded window. The outer
// margin is transparent so the CSS shadow in the unused root page is visible;
// Figma's views sit inside an inset content view and are rounded per view with
// CSS. Works on X11/XWayland and native Wayland regardless of whether the
// compositor draws shadows for frameless windows. FIGMA_WINDOW_SHADOW=0
// disables it.
const WINDOW_SHADOW_ENABLED = process.env.FIGMA_WINDOW_SHADOW !== '0';
const WINDOW_SHADOW_MARGIN =
	WINDOW_CORNER_RADIUS > 0 && WINDOW_SHADOW_ENABLED
		? Math.min(16, Math.max(8, Math.round(WINDOW_CORNER_RADIUS * 1.33)))
		: 0;

// Whether the window runs natively on Wayland (set when the electron module is
// intercepted). Used to pick the drag/resize strategy in the preload.
let NATIVE_WAYLAND = false;

// Desktop window-control layout (system mode). The file pass is synchronous and
// runs once at module load; GNOME keeps the key in dconf, so an async
// `gsettings` fallback fills it in while shell.html loads (well before the CSS
// is injected). Failures fall back to the Linux default (right-hand
// minimize/maximize/close) instead of delaying startup.
const titlebarLayout = (() => {
	try {
		return require('./titlebar-layout.js');
	} catch (_err) {
		return null;
	}
})();

let desktopControls = null;
if (titlebarLayout && USES_DESKTOP_LAYOUT) {
	try {
		desktopControls = titlebarLayout.resolveControls({ useGsettings: false });
	} catch (_err) {
		desktopControls = null;
	}
}

// Runtime-injected (not build-time) so a single build supports both modes and
// the rules win over the static "hide caption buttons" CSS patched into
// shell.html. All selectors are IDs/roles that have been stable across Figma
// releases; hashed class names are deliberately avoided.
const MAC_TITLEBAR_CSS = `
div[role="tablist"]{padding-left:76px!important}
#__MENU_CAPTION_BUTTON__{display:none!important}
html body #__CLOSE_CAPTION_BUTTON__,
html body #__MINIMIZE_CAPTION_BUTTON__,
html body #__MAXIMIZE_CAPTION_BUTTON__{
  display:flex!important;position:fixed!important;top:13px!important;
  width:12px!important;height:12px!important;min-width:12px!important;min-height:12px!important;
  padding:0!important;margin:0!important;border:0!important;border-radius:50%!important;
  justify-content:center!important;align-items:center!important;overflow:hidden!important;
  box-shadow:inset 0 0 0 .5px rgba(0,0,0,.15)!important;
  -webkit-app-region:no-drag!important;z-index:2147483000!important;
  transition:background-color .15s ease!important;
}
html body #__CLOSE_CAPTION_BUTTON__{left:12px!important;background-color:#ff5f57!important;fill:#5c0000!important}
html body #__MINIMIZE_CAPTION_BUTTON__{left:32px!important;background-color:#febc2e!important;fill:#5c3d00!important}
html body #__MAXIMIZE_CAPTION_BUTTON__{left:52px!important;background-color:#28c840!important;fill:#0b4d12!important}
html body #__CLOSE_CAPTION_BUTTON__ > span,
html body #__MINIMIZE_CAPTION_BUTTON__ > span,
html body #__MAXIMIZE_CAPTION_BUTTON__ > span{
  display:flex!important;align-items:center!important;justify-content:center!important;
  width:100%!important;height:100%!important;margin:0!important;padding:0!important;
  line-height:0!important;flex:none!important
}
html body #__CLOSE_CAPTION_BUTTON__ svg,
html body #__MINIMIZE_CAPTION_BUTTON__ svg,
html body #__MAXIMIZE_CAPTION_BUTTON__ svg{
  display:block!important;margin:0!important;flex:none!important;vertical-align:middle!important;
  width:8px!important;height:8px!important;opacity:0;transition:opacity .12s ease
}
html body :is(#__CLOSE_CAPTION_BUTTON__,#__MINIMIZE_CAPTION_BUTTON__,#__MAXIMIZE_CAPTION_BUTTON__):hover svg,
html body :is(#__CLOSE_CAPTION_BUTTON__,#__MINIMIZE_CAPTION_BUTTON__,#__MAXIMIZE_CAPTION_BUTTON__):focus-visible svg{opacity:.8}
html body :is(#__CLOSE_CAPTION_BUTTON__,#__MINIMIZE_CAPTION_BUTTON__,#__MAXIMIZE_CAPTION_BUTTON__):active{filter:brightness(.85)!important}
html.figma-linux-inactive body :is(#__CLOSE_CAPTION_BUTTON__,#__MINIMIZE_CAPTION_BUTTON__,#__MAXIMIZE_CAPTION_BUTTON__){
  background-color:#e2e2e2!important;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.12)!important
}
html.figma-linux-inactive body :is(#__CLOSE_CAPTION_BUTTON__,#__MINIMIZE_CAPTION_BUTTON__,#__MAXIMIZE_CAPTION_BUTTON__) svg{opacity:0}
html.figma-linux-fullscreen body :is(#__CLOSE_CAPTION_BUTTON__,#__MINIMIZE_CAPTION_BUTTON__,#__MAXIMIZE_CAPTION_BUTTON__){display:none!important}
html.figma-linux-fullscreen div[role="tablist"]{padding-left:8px!important}
`;

// ---------------------------------------------------------------------------
// Diagnostics: make graphics problems visible in launcher.log.
//
// Always logged (cheap): GPU feature status once the first window exists, GPU /
// renderer process crashes, and renderer console errors that mention WebGL/GL.
// When a problem is signalled, a hidden window runs a one-off WebGL probe so the
// log says whether WebGL2/WebGL1 actually work and on which renderer.
// FIGMA_GPU_PROBE=1 forces the probe on every launch.
const DIAG_PATTERN = /webgl|context lost|gpu process|gl_invalid|egl|angle|gbm|vulkan/i;
let diagInstalled = false;

function diagLog(message) {
	console.log(`[diag] ${message}`);
}

function installDiagnostics(electron) {
	if (diagInstalled) return;
	diagInstalled = true;
	const app = electron && electron.app;
	if (!app || typeof app.on !== 'function') return;

	let probed = false;
	let consoleErrors = 0;

	const probeWebGL = (reason) => {
		if (probed) return;
		probed = true;
		app.whenReady().then(async () => {
			let win = null;
			try {
				win = new electron.BrowserWindow({
					show: false,
					width: 64,
					height: 64,
					webPreferences: { sandbox: true, contextIsolation: true },
				});
				await win.loadURL('data:text/html,<canvas id=c></canvas>');
				const result = await win.webContents.executeJavaScript(
					`(() => {
						const out = {};
						const canvas = document.getElementById('c');
						for (const type of ['webgl2', 'webgl']) {
							let gl = null;
							try { gl = canvas.getContext(type); } catch (e) { out[type + 'Error'] = String(e); }
							out[type] = !!gl;
							if (gl) {
								const ext = gl.getExtension('WEBGL_debug_renderer_info');
								out.renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
								break;
							}
						}
						return out;
					})()`
				);
				diagLog(`webgl probe (${reason}): ${JSON.stringify(result)}`);
				if (!result.webgl2 && !result.webgl) {
					diagLog('WebGL is unavailable. Try FIGMA_RENDERER=software, or FIGMA_USE_X11=1, and attach this log to a bug report.');
				}
			} catch (err) {
				diagLog(`webgl probe failed: ${err && err.message}`);
			} finally {
				try {
					if (win && !win.isDestroyed()) win.destroy();
				} catch (_err) {
					// Already gone.
				}
			}
		}).catch(() => {});
	};

	const logMetrics = (why) => {
		try {
			const metrics = app.getAppMetrics()
				.map((m) => ({
					type: m.type,
					pid: m.pid,
					cpu: Math.round((m.cpu && m.cpu.percentCPU) || 0),
					mb: Math.round(((m.memory && m.memory.workingSetSize) || 0) / 1024),
				}))
				.sort((a, b) => b.cpu - a.cpu)
				.slice(0, 6);
			diagLog(`processes (${why}): ${JSON.stringify(metrics)}`);
		} catch (_err) {
			// Metrics are best effort.
		}
	};

	// A main-process stall freezes every window: measure timer drift.
	let stalls = 0;
	let last = Date.now();
	const watchdog = setInterval(() => {
		const now = Date.now();
		const drift = now - last - 500;
		last = now;
		if (drift > 1000 && stalls < 20) {
			stalls += 1;
			diagLog(`main process stalled ${drift} ms`);
			logMetrics('stall');
		}
	}, 500);
	if (watchdog.unref) watchdog.unref();

	const probeWebGPU = async () => {
		try {
			const shell = electron.webContents.getAllWebContents()
				.find((c) => !c.isDestroyed() && /^file:/.test(c.getURL()));
			if (!shell) {
				diagLog('webgpu probe skipped: no local page to run in');
				return;
			}
			const result = await shell.executeJavaScript(
				`(async () => {
					try {
						if (!navigator.gpu) return { gpu: false };
						const adapter = await navigator.gpu.requestAdapter();
						if (!adapter) return { gpu: true, adapter: null };
						const info = adapter.info || {};
						return { gpu: true, adapter: true, vendor: info.vendor, architecture: info.architecture, fallback: !!adapter.isFallbackAdapter };
					} catch (e) { return { error: String(e) }; }
				})()`
			);
			diagLog(`webgpu probe: ${JSON.stringify(result)}`);
			if (!result.adapter) {
				diagLog('No WebGPU adapter: Figma shaders will be unavailable. Try FIGMA_WEBGPU=vulkan with FIGMA_USE_X11=1.');
			}
		} catch (err) {
			diagLog(`webgpu probe failed: ${err && err.message}`);
		}
	};

	app.once('browser-window-created', () => {
		setTimeout(async () => {
			try {
				diagLog(`session=${process.env.XDG_SESSION_TYPE || '?'} desktop=${process.env.XDG_CURRENT_DESKTOP || '?'} wayland=${NATIVE_WAYLAND} electron=${process.versions.electron} chrome=${process.versions.chrome}`);
				if (typeof app.getGPUFeatureStatus === 'function') {
					diagLog(`gpu features: ${JSON.stringify(app.getGPUFeatureStatus())}`);
				}
				if (typeof app.getGPUInfo === 'function') {
					const info = await app.getGPUInfo('basic');
					const devices = ((info && info.gpuDevice) || []).map((d) => ({
						vendor: `0x${(d.vendorId || 0).toString(16)}`,
						device: `0x${(d.deviceId || 0).toString(16)}`,
						active: !!d.active,
						driver: d.driverVendor || undefined,
					}));
					diagLog(`gpu devices: ${JSON.stringify(devices)}`);
				}
				const features = typeof app.getGPUFeatureStatus === 'function' ? app.getGPUFeatureStatus() : {};
				probeWebGPU();
				if (process.env.FIGMA_GPU_PROBE === '1') probeWebGL('requested');
				else if (features.webgl && features.webgl !== 'enabled' && !String(features.webgl).startsWith('enabled')) {
					probeWebGL(`webgl=${features.webgl}`);
				}
			} catch (err) {
				diagLog(`gpu status failed: ${err && err.message}`);
			}
		}, 4000);
	});

	app.on('child-process-gone', (_event, details) => {
		diagLog(`child-process-gone type=${details.type} reason=${details.reason} exitCode=${details.exitCode} name=${details.name || '-'}`);
		if (details.type === 'GPU') probeWebGL('gpu-process-gone');
	});

	app.on('render-process-gone', (_event, contents, details) => {
		let url = '';
		try {
			url = contents.getURL();
		} catch (_err) {
			// Destroyed.
		}
		diagLog(`render-process-gone reason=${details.reason} exitCode=${details.exitCode} url=${url.split('?')[0]}`);
	});

	const sinceStart = () => Math.round(process.uptime() * 1000);
	const shortUrl = (contents) => {
		try {
			return contents.getURL().split('?')[0].slice(0, 120);
		} catch (_err) {
			return '';
		}
	};

	app.on('web-contents-created', (_event, contents) => {
		try {
			contents.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
				if (isMainFrame && code !== -3) {
					diagLog(`load failed t=${sinceStart()}ms code=${code} ${description} ${String(url).split('?')[0].slice(0, 120)}`);
				}
			});
			contents.on('did-finish-load', () => {
				diagLog(`loaded t=${sinceStart()}ms ${shortUrl(contents)}`);
			});
			contents.on('unresponsive', () => {
				diagLog(`UNRESPONSIVE t=${sinceStart()}ms ${shortUrl(contents)}`);
				logMetrics('unresponsive');
			});
			contents.on('responsive', () => {
				diagLog(`responsive again t=${sinceStart()}ms ${shortUrl(contents)}`);
			});
		} catch (_err) {
			// Diagnostics must never break the app.
		}
		try {
			contents.on('console-message', (event, level, message) => {
				// Newer Electron passes one event object; older passes positional args.
				const text = typeof message === 'string' ? message : (event && event.message) || '';
				const lvl = typeof level === 'number' ? level : (event && event.level);
				const isError = lvl === 3 || lvl === 'error' || lvl === 2 || lvl === 'warning';
				if (!isError || !DIAG_PATTERN.test(text) || consoleErrors >= 20) return;
				consoleErrors += 1;
				diagLog(`renderer console: ${text.slice(0, 240)}`);
				if (/webgl|context lost/i.test(text)) probeWebGL('console-error');
			});
		} catch (_err) {
			// Diagnostics must never break the app.
		}
	});
}

let electronModule = null;
const shellTitlebarContents = new Set();

// Geometry (in px) that the tab bar must reserve for the window controls. The
// preload uses the same numbers for its drag strips, so the two never disagree.
function activeControls() {
	if (TITLEBAR_MODE === 'cutefish' || TITLEBAR_MODE === 'macos') return FIXED_DOTS_CONTROLS;
	if (!titlebarLayout) return null;
	return desktopControls || titlebarLayout.DEFAULT_CONTROLS;
}

function controlGeometry() {
	const empty = { left: 0, right: 0, drag: { left: [], right: [] } };
	if (!titlebarLayout) {
		if (TITLEBAR_MODE === 'cutefish' || TITLEBAR_MODE === 'macos') {
			return { left: 76, right: 0, drag: { left: [[0, 12], [24, 32], [44, 52], [64, 76]], right: [] } };
		}
		return empty;
	}
	try {
		const controls = activeControls();
		if (!controls) return empty;
		const metrics = titlebarLayout.metricsFor(CONTROL_STYLE);
		return {
			...titlebarLayout.reservedFor(controls, metrics),
			drag: titlebarLayout.dragSegments(controls, metrics),
		};
	} catch (_err) {
		return empty;
	}
}

// The shell view is created with a fully transparent background
// (setBackgroundColor("#00000000")), so once the native frame is gone the bar
// shows whatever the compositor has behind the window. Paint the 38 px strip
// with the shell's own toolbar colour from behind everything else; it never
// intercepts input and leaves the content area untouched.
function barBackgroundCss(dark) {
	const fallback = dark ? '#2c2c2c' : '#ffffff';
	return [
		'html body::before{content:"";position:fixed;top:0;left:0;right:0;height:38px;',
		`background-color:var(--color-bg-toolbar,${fallback});`,
		'z-index:-1;pointer-events:none}',
	].join('');
}

// Rounded corners + CutefishOS-style shell shadow on every Linux desktop
// (X11, XWayland and native Wayland).
//
// The window is transparent; its root content view is inset by
// WINDOW_SHADOW_MARGIN, while the unused BrowserWindow webContents paints a
// CSS drop shadow behind it. Figma's WebContentsViews are children of that
// inset content view and use getContentBounds(), which subtracts the same inset.
//
// Electron 45's View.setBorderRadius() does not clip a child WebContentsView
// once the view is inset (its mask stays anchored to the window origin), so the
// rounding is applied in Chromium's compositor via injected CSS instead:
// each WebContentsView gets a transparent background and an `html` clip-path
// whose rounded corners are enabled only for the window edges that view
// touches. That rounds the outer silhouette on every desktop while keeping
// interior seams (shell strip above the app view, split tabs) square. Maximize/
// fullscreen collapses the inset and radius to zero.
const windowFrameStates = new WeakMap();
const roundedViewStates = new WeakMap();
let windowShapeLogged = false;
let windowShapeWarningLogged = false;

function windowShadowDocument() {
	const m = WINDOW_SHADOW_MARGIN;
	const r = WINDOW_CORNER_RADIUS;
	const html =
		'<!doctype html><html><head><meta charset="utf-8"><style>' +
		'html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}' +
		`div{position:fixed;left:${m}px;top:${m}px;right:${m}px;bottom:${m}px;` +
		`border-radius:${r}px;pointer-events:none;` +
		// Keep the blur + offset within the transparent margin so the shadow
		// fades out before the window edge instead of ending in a hard rim.
		'box-shadow:0 4px 11px rgba(0,0,0,.45),0 1px 3px rgba(0,0,0,.35)}' +
		'</style></head><body><div></div></body></html>';
	return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

function windowFrameFor(win) {
	let width;
	let height;
	let maximized = false;
	let fullscreen = false;
	try {
		[width, height] = win.getSize();
		maximized = win.isMaximized();
		fullscreen = win.isFullScreen();
	} catch (_err) {
		return null;
	}
	if (width < 2 || height < 2) return null;
	// Some window managers do not report the maximized state promptly (or at
	// all); treat a window that fills its display's work area as maximized so
	// maximized windows keep square corners like the CutefishOS compositor.
	if (!maximized && !fullscreen && electronModule && electronModule.screen) {
		try {
			const bounds = win.getBounds();
			const area = electronModule.screen.getDisplayMatching(bounds).workArea;
			if (
				area &&
				bounds.x <= area.x + 2 &&
				bounds.y <= area.y + 2 &&
				bounds.x + bounds.width >= area.x + area.width - 2 &&
				bounds.y + bounds.height >= area.y + area.height - 2
			) {
				maximized = true;
			}
		} catch (_err) {
			// Fall back to the explicit maximize flag.
		}
	}
	const round = WINDOW_CORNER_RADIUS > 0 && !fullscreen && !maximized;
	return {
		width,
		height,
		round,
		radius: round ? WINDOW_CORNER_RADIUS : 0,
		margin: round ? WINDOW_SHADOW_MARGIN : 0,
	};
}

function roundedViewClipCss(win, view) {
	const frameState = windowFrameStates.get(win);
	const frame = frameState && frameState.frame;
	if (!frame || !frame.round) return '';
	const radius = WINDOW_CORNER_RADIUS;
	const contentWidth = frame.width - 2 * frame.margin;
	const contentHeight = frame.height - 2 * frame.margin;
	if (contentWidth <= 0 || contentHeight <= 0) return '';
	let bounds;
	try {
		bounds = view.getBounds();
	} catch (_err) {
		return '';
	}
	if (!bounds || bounds.width <= 0 || bounds.height <= 0) return '';
	const tol = 2;
	const touchesLeft = bounds.x <= tol;
	const touchesTop = bounds.y <= tol;
	const touchesRight = bounds.x + bounds.width >= contentWidth - tol;
	const touchesBottom = bounds.y + bounds.height >= contentHeight - tol;
	const tl = touchesLeft && touchesTop ? radius : 0;
	const tr = touchesRight && touchesTop ? radius : 0;
	const br = touchesRight && touchesBottom ? radius : 0;
	const bl = touchesLeft && touchesBottom ? radius : 0;
	if (!tl && !tr && !br && !bl) return '';
	// The transparent gradient stops the page's html/body background from
	// propagating to Chromium's root canvas (which is not clipped by the
	// root element's clip-path). The body's own background stays intact and is
	// clipped together with all page content.
	//
	// Pin html to the viewport first: Figma's shell/app pages can leave html
	// with height 0 (content is positioned absolutely or inside leaf nodes), and
	// clip-path clips to the element's own border box, so clipping a 0-height
	// html hides the entire page (transparent window in windowed mode).
	return (
		'html{width:100%!important;height:100%!important;overflow:hidden!important;' +
		'background:linear-gradient(transparent,transparent)!important;' +
		`clip-path:inset(0 round ${tl}px ${tr}px ${br}px ${bl}px)!important}`
	);
}

async function drainRoundedViewClip(view) {
	const state = roundedViewStates.get(view);
	if (!state || state.updating) return;
	state.updating = true;
	try {
		while (state.appliedCss !== state.desiredCss) {
			const target = state.desiredCss;
			const contents = view.webContents;
			if (!contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed())) {
				state.key = null;
				state.appliedCss = target;
				break;
			}
			if (state.key) {
				const oldKey = state.key;
				state.key = null;
				try {
					await contents.removeInsertedCSS(oldKey);
				} catch (_err) {
					// Navigation may already have dropped the stylesheet.
				}
			}
			if (!target) {
				state.appliedCss = target;
				continue;
			}
			let key = null;
			try {
				key = await contents.insertCSS(target);
			} catch (_err) {
				// Page not ready yet; force refresh on dom-ready retries.
				state.key = null;
				state.appliedCss = target;
				break;
			}
			if (key && (!view.__figmaRoundedWin || state.desiredCss !== target)) {
				try {
					await contents.removeInsertedCSS(key);
				} catch (_err) {
					// Ignore stale stylesheet cleanup failures.
				}
				continue;
			}
			state.key = key;
			state.appliedCss = target;
		}
	} finally {
		state.updating = false;
		if (state.appliedCss !== state.desiredCss) {
			drainRoundedViewClip(view).catch(() => {});
		}
	}
}

function refreshRoundedViewClip(view, force) {
	const state = roundedViewStates.get(view);
	if (!state) return;
	const win = view.__figmaRoundedWin;
	let css = '';
	if (win && !win.isDestroyed()) {
		try {
			css = roundedViewClipCss(win, view);
		} catch (_err) {
			css = '';
		}
	}
	if (!force && css === state.desiredCss) return;
	state.desiredCss = css;
	if (force) state.appliedCss = null;
	drainRoundedViewClip(view).catch(() => {});
}

function scheduleRoundedViewUpdate(view) {
	const state = roundedViewStates.get(view);
	if (!state || state.timer) return;
	state.timer = setTimeout(() => {
		state.timer = null;
		refreshRoundedViewClip(view, false);
	}, 0);
}

function trackRoundedView(win, child) {
	if (
		!child ||
		typeof child.setBounds !== 'function' ||
		typeof child.setBackgroundColor !== 'function' ||
		!child.webContents
	) {
		return;
	}
	const frameState = windowFrameStates.get(win);
	if (!frameState) return;
	if (child.__figmaRoundedWin && child.__figmaRoundedWin !== win) {
		untrackRoundedView(child.__figmaRoundedWin, child);
	}
	if (child.__figmaRoundedWin === win) {
		frameState.views.add(child);
		refreshRoundedViewClip(child, false);
		return;
	}
	let state = roundedViewStates.get(child);
	if (!state) {
		state = { timer: null, key: null, desiredCss: '', appliedCss: null, updating: false };
		roundedViewStates.set(child, state);
		const originalSetBounds = child.setBounds.bind(child);
		child.setBounds = (bounds, ...rest) => {
			const result = originalSetBounds(bounds, ...rest);
			scheduleRoundedViewUpdate(child);
			return result;
		};
		try {
			child.on('bounds-changed', () => scheduleRoundedViewUpdate(child));
		} catch (_err) {
			// Layout events are optional.
		}
		const contents = child.webContents;
		if (contents && typeof contents.on === 'function') {
			// CSS inserted into the previous document is gone after a navigation.
			const resetClip = () => {
				state.key = null;
				state.appliedCss = null;
			};
			contents.on('did-navigate', () => {
				resetClip();
			});
			contents.on('dom-ready', () => {
				// do not attempt to remove a key belonging to the previous document
				state.key = null;
				state.appliedCss = null;
				refreshRoundedViewClip(child, true);
				scheduleRoundedViewUpdate(child);
			});
			contents.on('did-finish-load', () => {
				// Retry only if the dom-ready insertion did not land.
				if (state.key) return;
				resetClip();
				refreshRoundedViewClip(child, true);
				scheduleRoundedViewUpdate(child);
			});
		}
	}
	if (!child.__figmaBackgroundHooked) {
		const originalSetBackground = child.setBackgroundColor.bind(child);
		child.__figmaOriginalSetBackgroundColor = originalSetBackground;
		child.__figmaBackgroundHooked = true;
		child.setBackgroundColor = (color) => {
			child.__figmaRequestedBackground = color;
			return originalSetBackground(child.__figmaRoundedWin ? '#00000000' : color);
		};
	}
	child.__figmaRoundedWin = win;
	frameState.views.add(child);
	try {
		child.__figmaOriginalSetBackgroundColor('#00000000');
	} catch (_err) {
		// Background is cosmetic if the view rejects it.
	}
	refreshRoundedViewClip(child, false);
	// Bounds may not be final until the next layout pass.
	scheduleRoundedViewUpdate(child);
}

function untrackRoundedView(win, child) {
	if (!child || child.__figmaRoundedWin !== win) return;
	child.__figmaRoundedWin = null;
	const frameState = windowFrameStates.get(win);
	if (frameState) frameState.views.delete(child);
	const state = roundedViewStates.get(child);
	if (state && state.timer) {
		clearTimeout(state.timer);
		state.timer = null;
	}
	try {
		if (child.__figmaOriginalSetBackgroundColor) {
			child.__figmaOriginalSetBackgroundColor(child.__figmaRequestedBackground || '#00000000');
		}
	} catch (_err) {
		// Restoring the background is cosmetic.
	}
	refreshRoundedViewClip(child, true);
}

function applyRoundedWindowShape(win) {
	if (!win || win.isDestroyed() || !CUSTOM_CHROME) return;
	const frame = windowFrameFor(win);
	if (!frame) return;
	const view = win.contentView;
	let state = windowFrameStates.get(win);
	if (!state) {
		state = { applying: false, frame: null, views: new Set() };
		windowFrameStates.set(win, state);
	}
	state.frame = frame;
	state.views = state.views || new Set();

	if (view && typeof view.setBounds === 'function' && WINDOW_CORNER_RADIUS > 0) {
		win.__figmaChromeInset = frame.margin;
		const m = frame.margin;
		const target = {
			x: m,
			y: m,
			width: Math.max(0, frame.width - 2 * m),
			height: Math.max(0, frame.height - 2 * m),
		};
		let current = null;
		try {
			if (typeof view.getBounds === 'function') current = view.getBounds();
		} catch (_err) {
			current = null;
		}
		const same =
			current &&
			current.x === target.x &&
			current.y === target.y &&
			current.width === target.width &&
			current.height === target.height;
		state.applying = true;
		try {
			if (!same && typeof view.setBounds === 'function') view.setBounds(target);
			// The inset content view relies on per-view CSS clipping; an outer
			// View radius would only clip at the window origin and is not needed.
			if (typeof view.setBorderRadius === 'function') {
				try {
					view.setBorderRadius(0);
				} catch (_err) {
					// Optional.
				}
			}
			if (!windowShapeLogged && frame.round) {
				windowShapeLogged = true;
				console.log(
					`[Frame Fix] Rounded window corners + shadow applied (${WINDOW_CORNER_RADIUS}px, inset ${m}px)`
				);
			}
		} catch (err) {
			if (!windowShapeWarningLogged) {
				windowShapeWarningLogged = true;
				console.log(`[Frame Fix] Rounded window corners unavailable: ${err && err.message}`);
			}
		} finally {
			state.applying = false;
		}
		for (const child of Array.from(state.views)) {
			refreshRoundedViewClip(child, false);
			scheduleRoundedViewUpdate(child);
		}
		return;
	}

	// Fallback for Electron builds without View.setBounds or radius disabled:
	// clip the window with an X11 region. No inset shadow margin can be shown.
	win.__figmaChromeInset = 0;
	const full = [{ x: 0, y: 0, width: frame.width, height: frame.height }];
	let rects = full;
	if (frame.round) {
		try {
			rects =
				titlebarLayout && typeof titlebarLayout.roundedWindowRects === 'function'
					? titlebarLayout.roundedWindowRects(frame.width, frame.height, WINDOW_CORNER_RADIUS)
					: full;
		} catch (_err) {
			rects = full;
		}
	}
	try {
		win.setShape(rects);
		if (!windowShapeLogged && rects.length > 1) {
			windowShapeLogged = true;
			console.log(`[Frame Fix] Rounded window corners applied (${WINDOW_CORNER_RADIUS}px)`);
		}
	} catch (err) {
		if (!windowShapeWarningLogged) {
			windowShapeWarningLogged = true;
			console.log(`[Frame Fix] Rounded window corners unavailable: ${err && err.message}`);
		}
	}
}

function scheduleRoundedWindowShape(win) {
	if (!win || win.isDestroyed() || !CUSTOM_CHROME) return;
	applyRoundedWindowShape(win);
}

// Electron resets the root content view to the full window on every resize.
// Put the rounded inset back whenever it changes back, unless we caused it.
// Also watch Figma's WebContentsViews as they are added/removed/bounds-changed
// so their CSS rounding follows the window silhouette.
function watchWindowContentView(win) {
	try {
		const view = win.contentView;
		if (!view) return;
		try {
			if (typeof view.addChildView === 'function') {
				const originalAddChildView = view.addChildView.bind(view);
				view.addChildView = (child, index) => {
					const result = originalAddChildView(child, index);
					try {
						trackRoundedView(win, child);
					} catch (_err) {
						// Clipping is cosmetic; never break view attachment.
					}
					return result;
				};
			}
			if (typeof view.removeChildView === 'function') {
				const originalRemoveChildView = view.removeChildView.bind(view);
				view.removeChildView = (child) => {
					try {
						untrackRoundedView(win, child);
					} catch (_err) {
						// Ignore clipping cleanup errors.
					}
					return originalRemoveChildView(child);
				};
			}
		} catch (_err) {
			// Optional child-view hooks.
		}
		if (typeof view.on !== 'function') return;
		view.on('bounds-changed', () => {
			try {
				if (!win || win.isDestroyed()) return;
				const state = windowFrameStates.get(win);
				if (state && state.applying) return;
				applyRoundedWindowShape(win);
			} catch (_err) {
				// Layout notifications must never break the window.
			}
		});
	} catch (_err) {
		// Optional layout observer.
	}
}

function shellTitlebarCss() {
	const dark = electronModule && electronModule.nativeTheme
		? electronModule.nativeTheme.shouldUseDarkColors !== false
		: true;
	// The shell page must never show document scrollbars. When the tab-list
	// menu opens, Figma expands the shell view to the whole window; any
	// overflowing popover would otherwise put a scrollbar at the window bottom.
	const base = `${barBackgroundCss(dark)}\nhtml,body{overflow:hidden!important}`;
	if (!titlebarLayout) {
		return TITLEBAR_MODE === 'cutefish' || TITLEBAR_MODE === 'macos' ? `${base}\n${MAC_TITLEBAR_CSS}` : null;
	}
	const controls = activeControls();
	if (!controls) return null;
	const controlCss = titlebarLayout.buildControlCss(controls, { dark, style: CONTROL_STYLE }).css;
	return `${base}\n${controlCss}`;
}

// insertCSS returns a key; keep it so a theme change (or the async gsettings
// pass) can replace the sheet instead of stacking another copy.
function applyShellTitlebarCss(contents) {
	const css = shellTitlebarCss();
	if (!css) return;
	let previous = null;
	try {
		previous = contents.__figmaTitlebarCssKey || null;
	} catch (_err) {
		return;
	}
	contents
		.insertCSS(css)
		.then((key) => {
			contents.__figmaTitlebarCssKey = key;
			if (previous) contents.removeInsertedCSS(previous).catch(() => {});
		})
		.catch(() => {
			// Styling is cosmetic; never fail startup over it.
		});
}

function refreshShellTitlebars() {
	for (const contents of shellTitlebarContents) {
		try {
			if (contents.isDestroyed()) {
				shellTitlebarContents.delete(contents);
				continue;
			}
			applyShellTitlebarCss(contents);
		} catch (_err) {
			shellTitlebarContents.delete(contents);
		}
	}
}

// Called on every shell.html dom-ready. Injects the title-bar styling and
// remembers the contents so focus/fullscreen changes can toggle its classes.
function installShellTitlebar(contents) {
	try {
		if (!electronModule || !contents || contents.isDestroyed()) return;
		const url = contents.getURL();
		if (!/\/shell\.html(?:[?#]|$)/.test(url)) return;
		const win = electronModule.BrowserWindow.fromWebContents(contents);
		if (!win || !win.__figmaCustomChrome) return;
		win.__figmaShellContents = contents;
		shellTitlebarContents.add(contents);
		contents.once('destroyed', () => shellTitlebarContents.delete(contents));
		applyShellTitlebarCss(contents);
		// Sync initial window state too: the shell can load after the window
		// was already blurred or fullscreened, so waiting for a transition
		// event would leave the controls in the wrong visual state.
		setShellClass(contents, 'figma-linux-inactive', !win.isFocused());
		setShellClass(contents, 'figma-linux-fullscreen', win.isFullScreen());
		console.log(`[Frame Fix] titlebar styling applied (${TITLEBAR_MODE})`);
	} catch (_err) {
		// Cosmetic only.
	}
}

// Handle window drag/resize coming from scripts/titlebar-preload.js. The
// renderer sends absolute screen coordinates so no device-pixel math is needed
// here; deltas are applied to the bounds captured at gesture start.
const titlebarGestures = new Map();

function applyTitlebarGesture(event, message) {
	try {
		if (message && message.phase === 'boot') {
			if (process.env.FIGMA_DEBUG === '1') {
				console.log(`[Frame Fix] titlebar preload active (shell=${!!message.shell}, wayland=${NATIVE_WAYLAND})`);
			}
			return;
		}
		const win = electronModule.BrowserWindow.fromWebContents(event.sender);
		if (!win || win.isDestroyed() || !message || !message.phase) return;

		if (message.phase === 'toggle-maximize') {
			if (win.isMaximized()) win.unmaximize();
			else win.maximize();
			return;
		}

		if (message.phase === 'resize-start' || message.phase === 'move-start') {
			if (process.env.FIGMA_DEBUG === '1') {
				console.log(`[Frame Fix] titlebar ${message.phase} dir=${message.dir || '-'}`);
			}
			titlebarGestures.set(win.id, {
				kind: message.phase === 'resize-start' ? 'resize' : 'move',
				dir: typeof message.dir === 'string' ? message.dir : '',
				sx: Number(message.sx),
				sy: Number(message.sy),
				bounds: win.getBounds(),
			});
			return;
		}

		if (message.phase === 'resize-end' || message.phase === 'move-end') {
			if (process.env.FIGMA_DEBUG === '1') {
				console.log(`[Frame Fix] titlebar ${message.phase}`);
			}
			titlebarGestures.delete(win.id);
			return;
		}

		const gesture = titlebarGestures.get(win.id);
		if (!gesture) return;
		const dx = Math.round(Number(message.sx) - gesture.sx);
		const dy = Math.round(Number(message.sy) - gesture.sy);
		if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
		const b = gesture.bounds;

		if (gesture.kind === 'move') {
			win.setPosition(b.x + dx, b.y + dy);
			return;
		}

		const dir = gesture.dir;
		let x = b.x;
		let y = b.y;
		let width = b.width;
		let height = b.height;
		if (dir.includes('e')) width += dx;
		if (dir.includes('s')) height += dy;
		if (dir.includes('w')) {
			x += dx;
			width -= dx;
		}
		if (dir.includes('n')) {
			y += dy;
			height -= dy;
		}

		const [minW, minH] = win.getMinimumSize();
		if (width < minW) {
			if (dir.includes('w')) x = b.x + b.width - minW;
			width = minW;
		}
		if (height < minH) {
			if (dir.includes('n')) y = b.y + b.height - minH;
			height = minH;
		}
		win.setBounds({ x, y, width, height });
	} catch (_err) {
		// A destroyed window or mid-shutdown sender must not throw.
	}
}

function setShellClass(contents, className, enabled) {
	try {
		if (!contents || contents.isDestroyed()) return;
		contents
			.executeJavaScript(
				`document.documentElement.classList.toggle(${JSON.stringify(className)}, ${enabled ? 'true' : 'false'})`
			)
			.catch(() => {
				// Renderer gone.
			});
	} catch (_err) {
		// Cosmetic only.
	}
}


let PatchedBrowserWindow = null;
let PatchedWebContentsView = null;
let PatchedBrowserView = null;
let patchedSetApplicationMenu = null;

Module.prototype.require = function(id) {
	const result = originalRequire.apply(this, arguments);

	if (id === 'electron' || id === 'electron/main') {
		// Build patches once from the real electron module
		if (!PatchedBrowserWindow) {
			console.log('[Frame Fix] Intercepting electron module');
			timingLog('electron-required');
			try {
				installDiagnostics(result);
			} catch (_err) {
				// Diagnostics are best effort.
			}
			try {
				const app = result.app;
				if (app && typeof app.whenReady === 'function') {
					if (typeof app.isReady === 'function' && app.isReady()) {
						timingLog('app-already-ready');
					} else {
						app.whenReady().then(() => timingLog('app-ready'));
					}
					app.on('browser-window-created', () => timingLog('browser-window-created'));

					// Match the Windows desktop/web app for popups, inline views
					// and any contents not built through our patched constructors.
					if (process.platform === 'linux') {
						try {
							app.userAgentFallback = WIN_USER_AGENT;
						} catch (_err) {
							// Fallback is a convenience; per-contents UA still applies.
						}
					}
					// Figma hosts the app UI in WebContentsView instances, so the
					// BrowserWindow's own webContents may never load anything. Mark
					// load progress on every contents object instead; the kind is
					// included so markers stay distinguishable.
					app.on('web-contents-created', (_event, contents) => {
						if (process.platform === 'linux') applyWindowsUserAgent(contents);
						try {
							const kind = typeof contents.getType === 'function' ? contents.getType() : 'contents';
							contents.once('dom-ready', () => {
								timingLog(`contents-dom-ready(${kind})`);
								installShellTitlebar(contents);
							});
							contents.once('did-finish-load', () => {
								timingLog(`contents-did-finish-load(${kind})`);
								logRendererTimings(contents, kind);
							});
						} catch (_err) {
							// Timing hooks are best effort.
						}
					});
				}
			} catch (_err) {
				// Timing hooks are best effort.
			}
			const OriginalBrowserWindow = result.BrowserWindow;
			const OriginalWebContentsView = result.WebContentsView;
			const OriginalBrowserView = result.BrowserView;
			const OriginalMenu = result.Menu;

			electronModule = result;

			// Window chrome for the frameless macOS-style title bar.
			// scripts/titlebar-preload.js runs in every renderer of the default
			// session; the query below tells it whether its window is frameless
			// and whether the window is running natively on Wayland.
			try {
				const nativeWayland = (() => {
					if (process.platform !== 'linux') return false;
					try {
						const ozone = result.app.commandLine.getSwitchValue('ozone-platform');
						if (ozone) return ozone === 'wayland';
					} catch (_err) {
						// Fall through to the environment check.
					}
					return !process.env.DISPLAY && !!process.env.WAYLAND_DISPLAY;
				})();
				result.ipcMain.on('figma-linux:titlebar-query', (event) => {
					const win = OriginalBrowserWindow.fromWebContents(event.sender);
					const custom = !!(win && win.__figmaCustomChrome);
					event.returnValue = {
						enabled: custom,
						wayland: nativeWayland,
						controls: custom ? controlGeometry() : null,
					};
				});
				NATIVE_WAYLAND = nativeWayland;

				// GNOME stores the decoration layout in dconf only. Resolve it in
				// the background (never blocking startup) and restyle the shell
				// once it arrives.
				if (CUSTOM_CHROME && USES_DESKTOP_LAYOUT && titlebarLayout && !desktopControls) {
					titlebarLayout.resolveControlsAsync((resolved) => {
						if (!resolved) return;
						desktopControls = resolved;
						refreshShellTitlebars();
					});
				}
				// Follow live theme changes (GNOME's dark-style toggle, for
				// example) instead of freezing the colours from launch.
				try {
					result.nativeTheme.on('updated', refreshShellTitlebars);
				} catch (_err) {
					// Cosmetic only.
				}
				result.ipcMain.on('figma-linux:titlebar', (event, message) => {
					applyTitlebarGesture(event, message);
				});
			} catch (_err) {
				// IPC is only needed for the custom title bar.
			}
			if (process.platform === 'linux' && CUSTOM_CHROME) {
				const preloadFile = path.join(__dirname, 'titlebar-preload.js');
				const applyPreload = () => {
					try {
						const ses = result.session.defaultSession;
						if (typeof ses.registerPreloadScript === 'function') {
							// Electron 35+: replaces the deprecated
							// getPreloads()/setPreloads() pair.
							ses.registerPreloadScript({ type: 'frame', filePath: preloadFile });
						} else {
							const preloads = ses.getPreloads();
							if (!preloads.includes(preloadFile)) {
								ses.setPreloads([...preloads, preloadFile]);
							}
						}
						console.log('[Frame Fix] Titlebar preload installed');
					} catch (err) {
						console.warn('[Frame Fix] Could not install titlebar preload:', err && err.message);
					}
				};
				try {
					if (result.app.isReady()) applyPreload();
					else result.app.whenReady().then(applyPreload);
				} catch (_err) {
					// Never make optional chrome fatal.
				}
			}

			PatchedBrowserWindow = class BrowserWindowWithFrame extends OriginalBrowserWindow {
				constructor(options) {
					// Detect tray window by its preload script path
					const preloadPath = options?.webPreferences?.preload || '';
					const isTrayWindow = preloadPath.includes('tray_binding_renderer');

					// Figma's main/detached windows are the only ones built with
					// titleBarStyle (build.sh rewrites "hidden" to "default").
					// Tray, loading-screen and preview windows never set it.
					const wantsCustomChrome = !!options && options.titleBarStyle !== undefined;
					const customChrome =
						process.platform === 'linux' && CUSTOM_CHROME && wantsCustomChrome && !isTrayWindow;

					if (isTrayWindow) {
						console.log('[Frame Fix] Tray notification BrowserWindow detected');
					} else {
						console.log('[Frame Fix] BrowserWindow constructor called');
					}

					if (process.platform === 'linux') {
						options = options || {};
						const originalFrame = options.frame;
						if (!isTrayWindow) sanitizeInitialBounds(options);
						// Custom modes: frameless window, chrome drawn by the shell
						// plus titlebar-preload.js. Native mode: WM frame remains.
						options.frame = !customChrome;
						if (customChrome) {
							if (WINDOW_CORNER_RADIUS > 0) {
								// All Linux desktops: transparent surface + an inset
								// contentView with per-WebContentsView CSS clip-path
								// rounding + CSS shadow in the root webContents. This
								// works even where KWin/GNOME ignore X11/Wayland shapes
								// and WM shadows. hasShadow:false avoids a duplicate
								// compositor shadow where one exists.
								options.transparent = true;
								options.backgroundColor = '#00000000';
								options.hasShadow = false;
							} else {
								// Rounded corners/shell effect disabled: keep the old
								// opaque window path.
								if (options.transparent) options.transparent = false;
								const bg = typeof options.backgroundColor === 'string' ? options.backgroundColor : '';
								if (!bg || /^#[0-9a-f]{2}00{6}$/i.test(bg) || /^#0{6,8}$/i.test(bg) || bg === 'transparent') {
									const dark = !(electronModule && electronModule.nativeTheme)
										|| electronModule.nativeTheme.shouldUseDarkColors !== false;
									options.backgroundColor = dark ? '#2c2c2c' : '#ffffff';
								}
							}
						}
						diagLog(
							`window ${isTrayWindow ? 'tray' : customChrome ? 'main' : 'other'} created t=${Math.round(process.uptime() * 1000)}ms ` +
								`frame=${options.frame} transparent=${!!options.transparent} show=${options.show} ` +
								`bg=${options.backgroundColor || '-'} ${options.width || '?'}x${options.height || '?'}@${options.x ?? '?'},${options.y ?? '?'}`
						);
						// Hide the menu bar by default (Alt key will toggle it)
						options.autoHideMenuBar = true;
						// Remove custom titlebar options
						delete options.titleBarStyle;
						delete options.titleBarOverlay;
						console.log(
							`[Frame Fix] Modified frame from ${originalFrame} to ${options.frame}` +
								(customChrome ? ` (custom titlebar: ${TITLEBAR_MODE})` : '')
						);
					}
					super(options);
					timingLog(isTrayWindow ? 'tray-window-created' : 'main-window-created');

					if (process.platform === 'linux' && customChrome && WINDOW_CORNER_RADIUS > 0) {
						// Figma resets the window background on native-theme updates
						// (`setBackgroundColor(p$())`). An opaque surface fills the
						// rounded cut-outs and the shadow margin, so keep the surface
						// transparent for the lifetime of the custom-chrome window.
						const setTransparent = this.setBackgroundColor.bind(this);
						this.setBackgroundColor = () => {
							try {
								setTransparent('#00000000');
							} catch (_err) {
								// Window already destroyed.
							}
						};
						this.__figmaChromeInset = WINDOW_SHADOW_MARGIN;
						if (WINDOW_SHADOW_MARGIN > 0) {
							// The root BrowserWindow webContents is unused by Figma
							// (the UI lives in WebContentsViews); paint the CSS drop
							// shadow there, behind the inset content view.
							try {
								this.loadURL(windowShadowDocument());
							} catch (_err) {
								// Shadow is cosmetic.
							}
						}
					}

					if (process.platform === 'linux' && !isTrayWindow) {
						// Window lifecycle in the log: a window that is created but
						// never shown, or shown with odd bounds, explains "frozen".
						const label = customChrome ? 'main' : 'other';
						const t = () => Math.round(process.uptime() * 1000);
						const bounds = () => {
							try {
								const b = this.getBounds();
								return `${b.width}x${b.height}@${b.x},${b.y}`;
							} catch (_err) {
								return '?';
							}
						};
						this.once('ready-to-show', () => diagLog(`window ${label} ready-to-show t=${t()}ms ${bounds()}`));
						this.on('show', () => diagLog(`window ${label} show t=${t()}ms ${bounds()} maximized=${this.isMaximized()}`));
						this.on('hide', () => diagLog(`window ${label} hide t=${t()}ms`));
						this.on('maximize', () => diagLog(`window ${label} maximize t=${t()}ms ${bounds()}`));
						this.on('unmaximize', () => diagLog(`window ${label} unmaximize t=${t()}ms ${bounds()}`));
						this.once('focus', () => diagLog(`window ${label} first focus t=${t()}ms`));
						this.on('unresponsive', () => diagLog(`window ${label} UNRESPONSIVE t=${t()}ms`));
					}

					if (process.platform === 'linux') {
						this.__figmaCustomChrome = customChrome;

						if (customChrome) {
							// Controls dim while the window is in the background.
							// The shell contents may not exist until dom-ready of
							// shell.html.
							this.on('focus', () => setShellClass(this.__figmaShellContents, 'figma-linux-inactive', false));
							this.on('blur', () => setShellClass(this.__figmaShellContents, 'figma-linux-inactive', true));
							// Fullscreen hides the controls and the reserved tab-bar
							// space.
							this.on('enter-full-screen', () =>
								setShellClass(this.__figmaShellContents, 'figma-linux-fullscreen', true)
							);
							this.on('leave-full-screen', () =>
								setShellClass(this.__figmaShellContents, 'figma-linux-fullscreen', false)
							);
							// Keep the rounded outer outline and shadow inset in sync
							// with the real window geometry. Runs synchronously on
							// maximize/fullscreen so Figma's own listeners (registered
							// after construction) see the updated content bounds via
							// getContentBounds().
							const syncWindowFrame = () => applyRoundedWindowShape(this);
							for (const eventName of ['show', 'resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
								this.on(eventName, syncWindowFrame);
							}
							this.once('ready-to-show', syncWindowFrame);
							watchWindowContentView(this);
							scheduleRoundedWindowShape(this);
						}
					}

					if (process.platform === 'linux') {
						if (!isTrayWindow) {
							applyWindowsUserAgent(this.webContents);
						}

						// Hide menu bar after window creation
						this.setMenuBarVisibility(false);

						// Ensure menu bar stays hidden on show events
						this.on('show', () => {
							this.setMenuBarVisibility(false);
						});

						if (!isTrayWindow) {
							// Patch getContentBounds() to read from getSize() directly,
							// bypassing Chromium's LayoutManagerBase cache. The cache is
							// only invalidated via OnWindowStateChanged() -> ScheduleRelayout()
							// -> InvalidateLayout(), which requires _NET_WM_STATE atom changes.
							// KWin's corner-snap/quick-tile and Wayland compositors never set
							// those atoms, so the cache stays stale after tiling/maximize.
							// getSize() reads from Widget/platform window bounds updated by
							// X11 ConfigureNotify before JS events fire, so it always reflects
							// the real geometry. Under XWayland, frame overhead is 0x0 (WM
							// draws outside app bounds), so frameW/H will calibrate to zero.
							let frameW = 0;
							let frameH = 0;
							let calibrated = false;
							const origGetContentBounds = this.getContentBounds.bind(this);

							this.getContentBounds = () => {
								// The contentView is inset by the transparent shadow
								// margin (0 when maximized/fullscreen); Figma's views
								// are children of it, so their logical content size
								// must exclude the same inset on both sides.
								const inset = this.__figmaChromeInset || 0;
								if (calibrated && !this.isDestroyed()) {
									const [w, h] = this.getSize();
									const width = w - frameW - inset * 2;
									const height = h - frameH - inset * 2;
									// Guard against stale/invalid getSize() data during
									// transitions — fall back rather than set child to 0x0.
									if (width > 0 && height > 0) {
										return { x: 0, y: 0, width, height };
									}
								}
								// Before calibration the native value already reflects
								// the inset content view; only normalise the origin.
								const fallback = origGetContentBounds();
								return { x: 0, y: 0, width: fallback.width, height: fallback.height };
							};

							// For maximize/unmaximize/fullscreen, Chromium's layout cache
							// is definitively stale. Re-emit resize twice — immediately
							// and after one frame — so the app's layout handler runs with
							// fresh getSize() data from our patched getContentBounds().
							const reemitResize = () => {
								if (this.isDestroyed()) return;
								this.emit('resize');
								setTimeout(() => {
									if (!this.isDestroyed()) this.emit('resize');
								}, 16);
							};

							this.on('maximize', reemitResize);
							this.on('unmaximize', reemitResize);
							this.on('enter-full-screen', reemitResize);
							this.on('leave-full-screen', reemitResize);

							// ready-to-show fires once per window lifecycle
							this.once('ready-to-show', () => {
								this.setMenuBarVisibility(false);
								// One-time jiggle for initial layout
								const [w, h] = this.getSize();
								this.setSize(w + 1, h + 1);
								setTimeout(() => {
									if (this.isDestroyed()) return;
									this.setSize(w, h);
									// Calibrate frame overhead after layout stabilizes.
									// origGetContentBounds() is accurate at rest; stale data
									// only occurs during active geometry operations.
									setTimeout(() => {
										if (this.isDestroyed()) return;
										const [winW, winH] = this.getSize();
										const cb = origGetContentBounds();
										// Native getContentBounds() reflects the inset
										// content view, so add the shadow margin back when
										// measuring real WM frame overhead.
										const insetNow = this.__figmaChromeInset || 0;
										const fw = winW - cb.width - insetNow * 2;
										const fh = winH - cb.height - insetNow * 2;
										// Reject if content bounds are zero or overhead is
										// implausibly large (would indicate a bad read).
										if (cb.width > 0 && cb.height > 0 && fw >= 0 && fh >= 0
											&& fw < 200 && fh < 200) {
											frameW = fw;
											frameH = fh;
											calibrated = true;
											console.log(`[Frame Fix] Frame overhead calibrated: ${fw}x${fh}`);
										} else {
											console.log(`[Frame Fix] Calibration failed, using fallback. win=${winW}x${winH} content=${cb.width}x${cb.height}`);
											// Fallback: assume zero frame overhead (safe for XWayland/Wayland)
											frameW = 0;
											frameH = 0;
											calibrated = true;
										}
									}, 100);
								}, 50);
							});

							// Fallback calibration if ready-to-show doesn't fire
							this.once('show', () => {
								setTimeout(() => {
									if (this.isDestroyed() || calibrated) return;
									console.log('[Frame Fix] Fallback calibration via show event');
									const [winW, winH] = this.getSize();
									const cb = origGetContentBounds();
									const insetNow = this.__figmaChromeInset || 0;
									const fw = winW - cb.width - insetNow * 2;
									const fh = winH - cb.height - insetNow * 2;
									if (cb.width > 0 && cb.height > 0 && fw >= 0 && fh >= 0
										&& fw < 200 && fh < 200) {
										frameW = fw;
										frameH = fh;
									}
									calibrated = true;
									console.log(`[Frame Fix] Fallback calibrated: ${frameW}x${frameH}`);
								}, 500);
							});
						}

						// Debug: open DevTools for tray notification window
						if (isTrayWindow && process.env.FIGMA_DEBUG === '1') {
							console.log('[Frame Fix] DEBUG: Opening DevTools for tray window');
							this.webContents.on('dom-ready', () => {
								this.webContents.openDevTools({ mode: 'detach' });
							});
						}

						console.log('[Frame Fix] Linux patches applied');
					}
				}
			};

			if (OriginalWebContentsView) {
				PatchedWebContentsView = class WebContentsViewWithUserAgent extends OriginalWebContentsView {
					constructor(options) {
						super(options);
						applyWindowsUserAgent(this.webContents);
					}
				};
			}

			if (OriginalBrowserView) {
				PatchedBrowserView = class BrowserViewWithUserAgent extends OriginalBrowserView {
					constructor(options) {
						super(options);
						applyWindowsUserAgent(this.webContents);
					}
				};
			}

			// Copy static methods and properties from original
			for (const key of Object.getOwnPropertyNames(OriginalBrowserWindow)) {
				if (key !== 'prototype' && key !== 'length' && key !== 'name') {
					try {
						const descriptor = Object.getOwnPropertyDescriptor(OriginalBrowserWindow, key);
						if (descriptor) {
							Object.defineProperty(PatchedBrowserWindow, key, descriptor);
						}
					} catch (e) {
						// Ignore errors for non-configurable properties
					}
				}
			}

			// Intercept Menu.setApplicationMenu to hide menu bar on Linux
			const originalSetAppMenu = OriginalMenu.setApplicationMenu.bind(OriginalMenu);
			patchedSetApplicationMenu = function(menu) {
				if (process.env.FIGMA_DEBUG === '1') console.log('[Frame Fix] Intercepting setApplicationMenu');
				originalSetAppMenu(menu);
				if (process.platform === 'linux') {
					for (const win of PatchedBrowserWindow.getAllWindows()) {
						if (win.isDestroyed()) continue;
						win.setMenuBarVisibility(false);
					}
					if (process.env.FIGMA_DEBUG === '1') console.log('[Frame Fix] Menu bar hidden on all windows');
				}
			};

			console.log('[Frame Fix] Patches built successfully');
		}

		// Return a Proxy that intercepts property access on the electron module.
		// This is needed because electron's exports use non-configurable getters,
		// so we cannot directly reassign module.BrowserWindow.
		return new Proxy(result, {
			get(target, prop, receiver) {
				if (prop === 'BrowserWindow') return PatchedBrowserWindow;
				if (prop === 'WebContentsView' && PatchedWebContentsView) return PatchedWebContentsView;
				if (prop === 'BrowserView' && PatchedBrowserView) return PatchedBrowserView;
				if (prop === 'Menu') {
					// Return a proxy for Menu that intercepts setApplicationMenu
					const originalMenu = target.Menu;
					return new Proxy(originalMenu, {
						get(menuTarget, menuProp) {
							if (menuProp === 'setApplicationMenu') return patchedSetApplicationMenu;
							return Reflect.get(menuTarget, menuProp);
						}
					});
				}
				return Reflect.get(target, prop, receiver);
			}
		});
	}

	return result;
};
