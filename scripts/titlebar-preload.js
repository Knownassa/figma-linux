'use strict';

// Restores the two things a frameless BrowserWindow loses on Linux
// (FIGMA_TITLEBAR=system|macos, see scripts/frame-fix-wrapper.js):
//
//   * 4 px resize strips on the window edges/corners (the window manager no
//     longer draws its own resize borders);
//   * a draggable strip in the tab bar where the window controls live, because
//     the controls themselves are no-drag.
//
// The preload is registered for the whole default session (see
// registerPreloadScript()/setPreloads() in frame-fix-wrapper.js), so it runs in
// every renderer (shell, app views, tray, loading screen). The main process
// answers a synchronous query first; anything that is not a frameless app
// window gets no DOM changes at all. Every failure is silent — worst case the
// window loses drag/resize support, never functionality.
const { ipcRenderer } = require('electron');

const CHANNEL = 'figma-linux:titlebar';
const QUERY = 'figma-linux:titlebar-query';

let enabled = false;
// Native Wayland clients cannot position themselves: BrowserWindow.setPosition/
// setBounds only apply size changes. The drag strip therefore becomes a plain
// -webkit-app-region:drag region (Chromium asks the compositor to move the
// window) and only the edges that grow with setSize get resize handles.
let wayland = false;
// Gaps between the window controls, per side, as [start, end] pixel offsets
// from the window edge. Only these gaps become drag strips: covering the whole
// control area would swallow the controls' own clicks, because the strip is
// appended to <html> and therefore stacks above the shell's DOM.
let drag = { left: [], right: [] };

function readSegments(value) {
	if (!Array.isArray(value)) return [];
	const segments = [];
	for (const pair of value) {
		if (!Array.isArray(pair) || pair.length < 2) continue;
		const start = Number(pair[0]);
		const end = Number(pair[1]);
		if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
		segments.push([Math.max(0, start), end]);
	}
	return segments;
}
try {
	const reply = ipcRenderer.sendSync(QUERY);
	if (reply === true) {
		enabled = true;
	} else if (reply && typeof reply === 'object') {
		enabled = reply.enabled === true;
		wayland = reply.wayland === true;
		if (reply.controls && typeof reply.controls === 'object' && reply.controls.drag) {
			drag = {
				left: readSegments(reply.controls.drag.left),
				right: readSegments(reply.controls.drag.right),
			};
		}
	}
} catch (_err) {
	enabled = false;
}

if (enabled) {
	const IS_SHELL = location.protocol === 'file:' && /(^|\/)shell\.html$/.test(location.pathname);
	const Z = '2147483000';

	function send(message) {
		try {
			ipcRenderer.send(CHANNEL, message);
		} catch (_err) {
			// Main process unavailable (shutting down).
		}
	}

	send({ phase: 'boot', shell: IS_SHELL });

	function capture(el, event) {
		try {
			el.setPointerCapture(event.pointerId);
		} catch (_err) {
			// Best effort.
		}
	}

	function handle(dir, style, parent) {
		const el = document.createElement('div');
		el.dataset.figmaResize = dir;
		Object.assign(el.style, {
			position: 'fixed',
			zIndex: Z,
			pointerEvents: 'auto',
			background: 'transparent',
			userSelect: 'none',
			webkitAppRegion: 'no-drag',
			...style,
		});

		let active = false;
		el.addEventListener('pointerdown', (event) => {
			if (event.button !== 0) return;
			active = true;
			event.preventDefault();
			event.stopPropagation();
			capture(el, event);
			send({ phase: 'resize-start', dir, sx: event.screenX, sy: event.screenY });
		});
		el.addEventListener('pointermove', (event) => {
			if (!active) return;
			event.preventDefault();
			send({ phase: 'resize-move', sx: event.screenX, sy: event.screenY });
		});
		const end = () => {
			if (!active) return;
			active = false;
			send({ phase: 'resize-end' });
		};
		el.addEventListener('pointerup', end);
		el.addEventListener('pointercancel', end);
		el.addEventListener('lostpointercapture', end);
		parent.appendChild(el);
	}

	function installResizeHandles() {
		const layer = document.createElement('div');
		layer.id = 'figma-linux-resize-layer';
		Object.assign(layer.style, {
			position: 'fixed',
			top: '0',
			left: '0',
			right: '0',
			bottom: '0',
			zIndex: Z,
			pointerEvents: 'none',
		});

		// Chromium reserves the outermost ~5 px of a frameless window for the
		// native/WM resize border and never delivers those mouse events to the
		// page, so the handles sit just inside that band.
		const GAP = '5px';
		const EDGE = '4px';
		const CORNER = '12px';
		if (IS_SHELL) {
			// The shell view is the 38 px tab bar and owns the top edge/corners.
			// On Wayland the window origin is fixed, so only the right edge can
			// be resized with setSize.
			if (!wayland) handle('w', { top: GAP, left: GAP, bottom: GAP, width: EDGE, cursor: 'w-resize' }, layer);
			handle('e', { top: GAP, right: GAP, bottom: GAP, width: EDGE, cursor: 'e-resize' }, layer);
		} else {
			// App views own the remaining edges. The top edge belongs to the
			// shell view (and Figma's 10 px drag overlay), so it is deliberately
			// absent here. Corners are added last so they win the overlap.
			handle('s', { bottom: GAP, left: CORNER, right: CORNER, height: EDGE, cursor: 's-resize' }, layer);
			if (!wayland) {
				handle('w', { top: GAP, left: GAP, bottom: GAP, width: EDGE, cursor: 'w-resize' }, layer);
				handle('sw', { bottom: GAP, left: GAP, width: CORNER, height: CORNER, cursor: 'nesw-resize' }, layer);
			}
			handle('e', { top: GAP, right: GAP, bottom: GAP, width: EDGE, cursor: 'e-resize' }, layer);
			handle('se', { bottom: GAP, right: GAP, width: CORNER, height: CORNER, cursor: 'nwse-resize' }, layer);
		}
		document.documentElement.appendChild(layer);
	}

	function installDragStrip(side, start, width) {
		// One strip per gap in the caption-button zone (macOS traffic lights, or
		// the desktop's own controls). The buttons keep their own clicks; the
		// gaps move the window.
		const strip = document.createElement('div');
		strip.id = `figma-linux-drag-strip-${side}-${start}`;
		strip.dataset.figmaDrag = side;
		const edge = side === 'left' ? { left: `${start}px` } : { right: `${start}px` };
		Object.assign(strip.style, {
			position: 'fixed',
			top: '0',
			...edge,
			width: `${width}px`,
			height: '38px',
			zIndex: String(Number(Z) - 10),
			// Wayland: Chromium turns the drag region into xdg_toplevel.move,
			// because setPosition() is a no-op for native Wayland windows.
			webkitAppRegion: wayland ? 'drag' : 'no-drag',
			cursor: 'default',
			userSelect: 'none',
		});

		if (wayland) {
			// The compositor moves the window; no pointer listeners, no
			// screenX-based bookkeeping. Chromium still handles double-click
			// to maximize on drag regions.
			document.documentElement.appendChild(strip);
			return;
		}

		let active = false;
		strip.addEventListener('pointerdown', (event) => {
			if (event.button !== 0) return;
			active = true;
			// Note: no preventDefault() here — it would suppress the
			// compatibility mouse events and with them dblclick.
			event.stopPropagation();
			capture(strip, event);
			send({ phase: 'move-start', sx: event.screenX, sy: event.screenY });
		});
		strip.addEventListener('pointermove', (event) => {
			if (!active) return;
			send({ phase: 'move-move', sx: event.screenX, sy: event.screenY });
		});
		const end = () => {
			if (!active) return;
			active = false;
			send({ phase: 'move-end' });
		};
		strip.addEventListener('pointerup', end);
		strip.addEventListener('pointercancel', end);
		strip.addEventListener('lostpointercapture', end);
		strip.addEventListener('dblclick', (event) => {
			event.preventDefault();
			send({ phase: 'toggle-maximize' });
		});
		document.documentElement.appendChild(strip);
	}

	function boot() {
		try {
			installResizeHandles();
			if (IS_SHELL) {
				for (const [start, end] of drag.left) installDragStrip('left', start, end - start);
				for (const [start, end] of drag.right) installDragStrip('right', start, end - start);
			}
		} catch (_err) {
			// Never let window chrome break the app UI.
		}
	}

	if (document.readyState === 'loading') {
		window.addEventListener('DOMContentLoaded', boot, { once: true });
	} else {
		boot();
	}
}
