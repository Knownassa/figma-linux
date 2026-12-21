'use strict';

// Window-control discovery and styling for FIGMA_TITLEBAR=system (and the
// dots/unknown-layout helpers used by cutefish/macos, which are the default).
//
// Figma's shell paints its own caption buttons on Linux. To make them look and
// sit like the desktop's controls we need two facts:
//
//   * which buttons exist and on which side they belong — GTK's
//     `gtk-decoration-layout` (e.g. `close,minimize,maximize:` = left,
//     `appmenu:minimize,maximize,close` = right);
//   * whether the theme is dark, used to pick neutral control colours.
//
// The text is gathered from the GTK settings.ini files first (no subprocess),
// then `gsettings` as a fallback, because GNOME stores the layout only in
// dconf. Parsing is pure so it can be unit-tested without a desktop.
//
// Nothing here is Electron-specific: frame-fix-wrapper.js requires this file
// from inside app.asar and calls it on shell.html dom-ready.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

// Stable caption-button IDs shipped by Figma's desktop_shell.js. They have not
// changed across releases; hashed class names are deliberately not used.
const BUTTON_IDS = {
	close: '__CLOSE_CAPTION_BUTTON__',
	minimize: '__MINIMIZE_CAPTION_BUTTON__',
	maximize: '__MAXIMIZE_CAPTION_BUTTON__',
};

// Adwaita-like geometry: 24 px hit targets, 6 px apart, 6 px from the window
// edge, vertically centred in Figma's 38 px tab bar.
const METRICS = { button: 24, gap: 6, margin: 6, top: 7, bar: 38 };

// Traffic-light geometry (Cutefish / macOS style): 12 px coloured dots, 8 px
// apart, 12 px from the window edge, centred in the 38 px bar.
const DOT_METRICS = { button: 12, gap: 8, margin: 12, top: 13, bar: 38 };

const DOT_COLORS = {
	close: { bg: '#ff5f57', glyph: '#5c0000' },
	minimize: { bg: '#febc2e', glyph: '#5c3d00' },
	maximize: { bg: '#28c840', glyph: '#0b4d12' },
};

function metricsFor(style) {
	return style === 'dots' ? DOT_METRICS : METRICS;
}

// Used when the layout cannot be discovered. Right-hand
// minimize/maximize/close is the Linux convention (GNOME, KDE, Xfce, Cinnamon).
const DEFAULT_CONTROLS = { left: [], right: ['minimize', 'maximize', 'close'] };

function stripQuotes(value) {
	if (typeof value !== 'string') return '';
	const trimmed = value.trim();
	if (trimmed.length >= 2) {
		const first = trimmed[0];
		const last = trimmed[trimmed.length - 1];
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
			return trimmed.slice(1, -1).trim();
		}
	}
	return trimmed;
}

// `close,minimize,maximize:` -> { left: ['close','minimize','maximize'], right: [] }
// `appmenu:minimize,maximize,close` -> { right: [...], left: [] }
// `menu:close` -> { left: [], right: ['close'] }
// Unknown tokens (menu, appmenu, icon, spacer, ...) and duplicates are dropped.
function parseDecorationLayout(layout) {
	const value = stripQuotes(layout);
	if (!value) return null;

	const colon = value.indexOf(':');
	// GTK: without a colon every button is placed on the left.
	const leftPart = colon === -1 ? value : value.slice(0, colon);
	const rightPart = colon === -1 ? '' : value.slice(colon + 1);

	const seen = new Set();
	const pick = (part) => {
		const buttons = [];
		for (const token of part.split(',')) {
			const name = token.trim();
			if (!Object.prototype.hasOwnProperty.call(BUTTON_IDS, name)) continue;
			if (seen.has(name)) continue;
			seen.add(name);
			buttons.push(name);
		}
		return buttons;
	};

	const result = { left: pick(leftPart), right: pick(rightPart) };
	if (!result.left.length && !result.right.length) return null;
	return result;
}

// Read gtk-decoration-layout from a GTK settings.ini. Returns null when the
// file is missing, unreadable, or does not set the key.
function readIniLayout(file) {
	try {
		const text = fs.readFileSync(file, 'utf8');
		const match = /^[ \t]*gtk-decoration-layout[ \t]*=[ \t]*(.+)$/m.exec(text);
		return match ? stripQuotes(match[1]) : null;
	} catch (_err) {
		return null;
	}
}

function layoutFromFiles(options = {}) {
	const env = options.env || process.env;
	const home = options.home || os.homedir();
	const configHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
	const files = [
		path.join(configHome, 'gtk-4.0', 'settings.ini'),
		path.join(configHome, 'gtk-3.0', 'settings.ini'),
		path.join(configHome, 'gtk-2.0', 'gtkrc'),
		'/etc/gtk-4.0/settings.ini',
		'/etc/gtk-3.0/settings.ini',
	];
	for (const file of files) {
		const layout = readIniLayout(file);
		if (layout) return layout;
	}
	return null;
}

// dconf stores the key in a binary blob, so ask gsettings. Bounded (1.5 s) and
// synchronous: the caller runs it once, off the startup path, while shell.html
// is loading. Returns null when gsettings is missing or fails.
function layoutFromGSettings(options = {}) {
	const run = options.execFileSync || execFileSync;
	try {
		const output = run(
			'gsettings',
			['get', 'org.gnome.desktop.wm.preferences', 'button-layout'],
			{ encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }
		);
		return stripQuotes(output);
	} catch (_err) {
		return null;
	}
}

// Non-blocking variant for startup: spawns gsettings in the background and
// hands the parsed layout (or null) to the callback. GNOME users have no
// settings.ini layout, and blocking the main process for a subprocess before
// the first paint would cost more than the feature is worth.
function resolveControlsAsync(callback, options = {}) {
	const run = options.execFile || execFile;
	try {
		run(
			'gsettings',
			['get', 'org.gnome.desktop.wm.preferences', 'button-layout'],
			{ encoding: 'utf8', timeout: 1500 },
			(err, stdout) => {
				callback(err ? null : parseDecorationLayout(stdout));
			}
		);
	} catch (_err) {
		callback(null);
	}
}

// Resolve the desktop layout. `useGsettings` is separated so the wrapper can do
// the file pass synchronously and the subprocess pass asynchronously.
function resolveControls(options = {}) {
	const layout = options.layout != null ? options.layout : layoutFromFiles(options);
	const parsed = parseDecorationLayout(layout);
	if (parsed) return parsed;
	if (options.useGsettings === false) return null;
	return parseDecorationLayout(layoutFromGSettings(options));
}

function reservedWidth(count, metrics = METRICS) {
	if (!count) return 0;
	return metrics.margin * 2 + count * metrics.button + (count - 1) * metrics.gap;
}

// Gaps between the controls (and the small margins around them), measured from
// the window edge. The preload turns these into drag strips; the controls
// themselves stay clickable because no drag element covers them.
function dragSegments(controls, metrics = METRICS) {
	const segmentsFor = (count) => {
		if (!count) return [];
		const segments = [];
		let position = 0;
		for (let index = 0; index < count; index += 1) {
			const start = metrics.margin + index * (metrics.button + metrics.gap);
			segments.push([position, start]);
			position = start + metrics.button;
		}
		segments.push([
			position,
			metrics.span || metrics.margin * 2 + count * metrics.button + (count - 1) * metrics.gap,
		]);
		return segments;
	};
	const left = (controls && controls.left) || [];
	const right = (controls && controls.right) || [];
	return { left: segmentsFor(left.length), right: segmentsFor(right.length) };
}

// Approximate a rounded window outline with 1 px-high rectangles. Electron's
// `BrowserWindow.setShape()` only accepts rectangles, so the corners are built
// as a staircase; with a small radius the steps are invisible at normal scale.
// Coordinates are in DIP, matching getSize(). Returns a single full-window
// rectangle for radius 0 (and for windows too small to round).
function roundedWindowRects(width, height, radius) {
	const w = Math.max(0, Math.round(Number(width) || 0));
	const h = Math.max(0, Math.round(Number(height) || 0));
	if (w === 0 || h === 0) return [];
	let r = Math.max(0, Math.round(Number(radius) || 0));
	r = Math.min(r, Math.floor(Math.min(w, h) / 2));
	if (r === 0) return [{ x: 0, y: 0, width: w, height: h }];

	const insetFor = (dy) => Math.round(r - Math.sqrt(Math.max(0, r * r - dy * dy)));
	const rects = [];
	for (let y = 0; y < r; y += 1) {
		const inset = insetFor(r - y - 0.5);
		rects.push({ x: inset, y, width: w - inset * 2, height: 1 });
	}
	if (h > r * 2) rects.push({ x: 0, y: r, width: w, height: h - r * 2 });
	for (let y = h - r; y < h; y += 1) {
		const inset = insetFor(y - (h - r) + 0.5);
		rects.push({ x: inset, y, width: w - inset * 2, height: 1 });
	}
	return rects;
}

// Space each side of the tab bar must reserve. Cheap enough to call on every
// preload query.
function reservedFor(controls, metrics = METRICS) {
	const left = (controls && controls.left) || [];
	const right = (controls && controls.right) || [];
	return { left: reservedWidth(left.length, metrics), right: reservedWidth(right.length, metrics) };
}

function paletteFor(dark) {
	if (dark) {
		return {
			fg: 'rgba(255,255,255,.86)',
			fgInactive: 'rgba(255,255,255,.45)',
			hover: 'rgba(255,255,255,.12)',
			active: 'rgba(255,255,255,.2)',
			closeHover: '#e01b24',
		};
	}
	return {
		fg: 'rgba(0,0,0,.72)',
		fgInactive: 'rgba(0,0,0,.35)',
		hover: 'rgba(0,0,0,.1)',
		active: 'rgba(0,0,0,.18)',
		closeHover: '#e01b24',
	};
}

function controlSelector(name) {
	return `html body #${BUTTON_IDS[name]}`;
}

// Every selector needs the suffix/prefix: `a,b svg` would only style b's icon.
function idList(buttons, suffix = '') {
	return buttons.map((name) => `${controlSelector(name)}${suffix}`).join(',\n');
}

function prefixedIds(prefix, buttons) {
	return buttons.map((name) => `${prefix} ${controlSelector(name)}`).join(',\n');
}

// Build the stylesheet that turns Figma's caption buttons into desktop-style
// controls: no background at rest, a subtle hover circle, red close on hover,
// dimmed while the window is unfocused, hidden in fullscreen.
//
// Returns { css, reserved: { left, right } } so the caller can reserve exactly
// the tab-bar space the controls need and give the preload the drag geometry.
function buildControlCss(controls, options = {}) {
	const dark = options.dark !== false;
	const dots = options.style === 'dots';
	const metrics = { ...metricsFor(options.style), ...(options.metrics || {}) };
	const palette = paletteFor(dark);
	const left = (controls && controls.left) || [];
	const right = (controls && controls.right) || [];

	const reservedLeft = reservedWidth(left.length, metrics);
	const reservedRight = reservedWidth(right.length, metrics);

	const placements = [];
	const place = (buttons, side) => {
		buttons.forEach((name, index) => {
			// GTK lists buttons in visual order on both sides: the first entry is
			// the leftmost one. On the right edge that means the *last* entry
			// (usually close) sits closest to the corner.
			const order = side === 'left' ? index : buttons.length - 1 - index;
			const offset = metrics.margin + order * (metrics.button + metrics.gap);
			const sideRule =
				side === 'left'
					? `left:${offset}px!important;right:auto!important`
					: `right:${offset}px!important;left:auto!important`;
			placements.push(`${controlSelector(name)}{${sideRule}}`);
		});
	};
	place(left, 'left');
	place(right, 'right');

	const used = [...left, ...right];
	const unused = Object.keys(BUTTON_IDS).filter((name) => !used.includes(name));

	const parts = [];

	// Only pad the sides that actually carry buttons; leaving Figma's own
	// tab-bar padding untouched everywhere else avoids layout regressions.
	const padding = [];
	if (reservedLeft) padding.push(`padding-left:${reservedLeft}px!important;`);
	if (reservedRight) padding.push(`padding-right:${reservedRight}px!important;`);
	if (padding.length) parts.push(`div[role="tablist"]{${padding.join('')}}`);

	// The in-window menu chevron stays hidden: the application menu is still
	// installed for desktops with a global menu.
	parts.push('html body #__MENU_CAPTION_BUTTON__{display:none!important}');

	if (unused.length) {
		parts.push(`${unused.map(controlSelector).join(',\n')}{display:none!important}`);
	}

	if (used.length && dots) {
		parts.push(`${idList(used)}{`);
		parts.push('  display:flex!important;position:fixed!important;');
		parts.push(`  top:${metrics.top}px!important;`);
		parts.push(`  width:${metrics.button}px!important;height:${metrics.button}px!important;`);
		parts.push(
			`  min-width:${metrics.button}px!important;min-height:${metrics.button}px!important;`
		);
		parts.push('  padding:0!important;margin:0!important;border:0!important;');
		parts.push('  border-radius:50%!important;justify-content:center!important;');
		parts.push('  align-items:center!important;overflow:hidden!important;');
		parts.push('  box-shadow:inset 0 0 0 .5px rgba(0,0,0,.15)!important;');
		parts.push('  -webkit-app-region:no-drag!important;z-index:2147483000!important;');
		parts.push('  transition:background-color .15s ease!important;');
		parts.push('}');
		for (const name of used) {
			const c = DOT_COLORS[name];
			parts.push(
				`${controlSelector(name)}{background-color:${c.bg}!important;fill:${c.glyph}!important;color:${c.glyph}!important}`,
				`${controlSelector(name)} svg{width:8px!important;height:8px!important;opacity:0;transition:opacity .12s ease}`,
				`${controlSelector(name)} svg *{fill:${c.glyph}!important;stroke:none!important}`
			);
		}
		// Glyphs appear on all three lights while hovering the group, as on macOS.
		const groupHoverSelectors = [];
		for (const trigger of used) {
			for (const target of used) {
				groupHoverSelectors.push(`html body:has(#${BUTTON_IDS[trigger]}:hover) #${BUTTON_IDS[target]} svg`);
			}
		}
		parts.push(`${groupHoverSelectors.join(',\n')}{opacity:.8!important}`);
		// Keyboard focus on a single button still reveals its glyph.
		parts.push(`${idList(used, ':focus-visible svg')}{opacity:.8!important}`);
		parts.push(`${idList(used, ':active')}{filter:brightness(.85)!important}`);
		parts.push(
			`${used.map((name) => `html.figma-linux-inactive ${controlSelector(name)}`).join(',\n')}{` +
				`background-color:${dark ? '#4a4a4a' : '#e2e2e2'}!important;box-shadow:none!important}`
		);
		parts.push(
			`${used.map((name) => `html.figma-linux-inactive ${controlSelector(name)} svg`).join(',\n')}{opacity:0!important}`
		);
		parts.push(`${prefixedIds('html.figma-linux-fullscreen', used)}{display:none!important}`);
		const fullscreenPadding = [];
		if (reservedLeft) fullscreenPadding.push('padding-left:8px!important;');
		if (reservedRight) fullscreenPadding.push('padding-right:8px!important;');
		if (fullscreenPadding.length) {
			parts.push(`html.figma-linux-fullscreen div[role="tablist"]{${fullscreenPadding.join('')}}`);
		}
	} else if (used.length) {
		parts.push(`${idList(used)}{`);
		parts.push('  display:flex!important;position:fixed!important;');
		parts.push(`  top:${metrics.top}px!important;`);
		parts.push(`  width:${metrics.button}px!important;height:${metrics.button}px!important;`);
		parts.push(
			`  min-width:${metrics.button}px!important;min-height:${metrics.button}px!important;`
		);
		parts.push('  padding:0!important;margin:0!important;border:0!important;');
		parts.push('  border-radius:50%!important;justify-content:center!important;');
		parts.push('  align-items:center!important;overflow:hidden!important;');
		parts.push('  background-color:transparent!important;');
		// Figma's glyphs may inherit `fill` or use `currentColor`; set both so
		// the controls colour correctly either way.
		parts.push(`  fill:${palette.fg}!important;color:${palette.fg}!important;`);
		parts.push('  box-shadow:none!important;');
		parts.push('  -webkit-app-region:no-drag!important;z-index:2147483000!important;');
		parts.push('  transition:background-color .12s ease,fill .12s ease!important;');
		parts.push('}');

		parts.push(`${idList(used, ' svg')}{width:16px!important;height:16px!important;opacity:1!important}`);
		// Figma ships the glyphs with a hard-coded fill="#000" attribute, so the
		// colour has to be applied to the shapes, not just inherited from the
		// button. Presentation attributes lose to stylesheet rules.
		parts.push(`${idList(used, ' svg *')}{fill:${palette.fg}!important;stroke:none!important}`);
		parts.push(`${idList(used, ':hover')}{background-color:${palette.hover}!important}`);
		parts.push(`${idList(used, ':active')}{background-color:${palette.active}!important}`);

		if (used.includes('close')) {
			parts.push(
				`${controlSelector('close')}:hover,${controlSelector('close')}:active{` +
					`background-color:${palette.closeHover}!important;fill:#fff!important;color:#fff!important}`,
				`${controlSelector('close')}:hover svg *,${controlSelector('close')}:active svg *{fill:#fff!important}`
			);
		}

		// GTK keeps the controls visible (and dimmed) in an unfocused window.
		parts.push(
			`${prefixedIds('html.figma-linux-inactive', used)}{fill:${palette.fgInactive}!important;color:${palette.fgInactive}!important}`
		);
		parts.push(
			`${used.map((name) => `html.figma-linux-inactive ${controlSelector(name)} svg`).join(',\n')}{` +
				'opacity:.8!important}'
		);
		parts.push(
			`${used.map((name) => `html.figma-linux-inactive ${controlSelector(name)} svg *`).join(',\n')}` +
				`{fill:${palette.fgInactive}!important}`
		);

		// Fullscreen has no controls and no reserved space.
		parts.push(`${prefixedIds('html.figma-linux-fullscreen', used)}{display:none!important}`);
		const fullscreenPadding = [];
		if (reservedLeft) fullscreenPadding.push('padding-left:8px!important;');
		if (reservedRight) fullscreenPadding.push('padding-right:8px!important;');
		if (fullscreenPadding.length) {
			parts.push(`html.figma-linux-fullscreen div[role="tablist"]{${fullscreenPadding.join('')}}`);
		}
	}

	// Figma wraps each caption glyph in an inline `span.svg-container`; an
	// inline box keeps the svg's baseline alignment and makes the glyph sit
	// off-centre inside the round button. Make the wrapper fill the button as
	// a flex box and remove the svg's inline baseline.
	if (used.length) {
		parts.push(
			`${idList(used, ' > span')}{display:flex!important;align-items:center!important;justify-content:center!important;width:100%!important;height:100%!important;margin:0!important;padding:0!important;line-height:0!important;flex:none!important}`
		);
		parts.push(
			`${idList(used, ' svg')}{display:block!important;margin:0!important;flex:none!important;vertical-align:middle!important}`
		);
	}

	parts.push(...placements);

	return {
		css: parts.join('\n'),
		reserved: { left: reservedLeft, right: reservedRight },
		left,
		right,
	};
}

module.exports = {
	BUTTON_IDS,
	METRICS,
	DOT_METRICS,
	metricsFor,
	DEFAULT_CONTROLS,
	parseDecorationLayout,
	layoutFromFiles,
	layoutFromGSettings,
	resolveControls,
	resolveControlsAsync,
	reservedWidth,
	reservedFor,
	dragSegments,
	roundedWindowRects,
	buildControlCss,
};
