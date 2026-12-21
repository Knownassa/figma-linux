const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const layout = require('../titlebar-layout.js');

test('parses a left-hand layout (macOS order)', () => {
  assert.deepEqual(layout.parseDecorationLayout('close,minimize,maximize:'), {
    left: ['close', 'minimize', 'maximize'],
    right: [],
  });
});

test('parses a right-hand layout (GNOME default)', () => {
  assert.deepEqual(layout.parseDecorationLayout('appmenu:minimize,maximize,close'), {
    left: [],
    right: ['minimize', 'maximize', 'close'],
  });
});

test('parses a layout with no left buttons', () => {
  assert.deepEqual(layout.parseDecorationLayout(':close'), { left: [], right: ['close'] });
});

test('treats a layout without a colon as all-left', () => {
  assert.deepEqual(layout.parseDecorationLayout('close,minimize'), {
    left: ['close', 'minimize'],
    right: [],
  });
});

test('splits buttons across both sides', () => {
  assert.deepEqual(layout.parseDecorationLayout('close:minimize,maximize'), {
    left: ['close'],
    right: ['minimize', 'maximize'],
  });
});

test('ignores menu/appmenu/spacer tokens and duplicates', () => {
  assert.deepEqual(
    layout.parseDecorationLayout('icon,menu:appmenu,close,spacer,minimize,close'),
    { left: [], right: ['close', 'minimize'] }
  );
});

test('quoted gsettings output is unwrapped', () => {
  assert.deepEqual(layout.parseDecorationLayout("'close,minimize,maximize:'"), {
    left: ['close', 'minimize', 'maximize'],
    right: [],
  });
});

test('empty or unknown layouts fall back to null', () => {
  assert.equal(layout.parseDecorationLayout(''), null);
  assert.equal(layout.parseDecorationLayout('   '), null);
  assert.equal(layout.parseDecorationLayout("''"), null);
  assert.equal(layout.parseDecorationLayout('menu:appmenu'), null);
  assert.equal(layout.parseDecorationLayout(null), null);
});

test('reads gtk-decoration-layout from a GTK settings.ini', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-titlebar-'));
  try {
    const gtk4 = path.join(dir, 'gtk-4.0');
    fs.mkdirSync(gtk4);
    fs.writeFileSync(
      path.join(gtk4, 'settings.ini'),
      '[Settings]\ngtk-theme-name=Adwaita-dark\ngtk-decoration-layout="close,minimize,maximize:"\n'
    );
    assert.equal(
      layout.layoutFromFiles({ env: { XDG_CONFIG_HOME: dir }, home: dir }),
      'close,minimize,maximize:'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveControls prefers files over gsettings', () => {
  const parsed = layout.resolveControls({
    layout: ':close',
    execFileSync: () => {
      throw new Error('gsettings must not run when settings.ini has the key');
    },
  });
  assert.deepEqual(parsed, { left: [], right: ['close'] });
});

test('resolveControls can skip gsettings entirely', () => {
  assert.equal(
    layout.resolveControls({
      layout: null,
      useGsettings: false,
      env: { XDG_CONFIG_HOME: '/nonexistent/titlebar-test' },
      home: '/nonexistent/titlebar-test',
    }),
    null
  );
});

test('reservedFor matches the CSS geometry', () => {
  // 3 buttons: 6+6 margins, 3*24 buttons, 2*6 gaps.
  assert.deepEqual(layout.reservedFor({ left: ['close', 'minimize', 'maximize'], right: [] }), {
    left: 96,
    right: 0,
  });
  assert.deepEqual(layout.reservedFor({ left: [], right: ['close'] }), { left: 0, right: 36 });
  assert.deepEqual(layout.reservedFor({ left: [], right: [] }), { left: 0, right: 0 });
});

test('system CSS follows the desktop layout order and side', () => {
  const { css, reserved } = layout.buildControlCss(
    { left: ['close', 'minimize', 'maximize'], right: [] },
    { dark: true }
  );
  assert.deepEqual(reserved, { left: 96, right: 0 });
  assert.match(css, /padding-left:96px!important/);
  // Buttons keep the desktop order: close at 6 px, minimize at 36, maximize at 66.
  assert.match(css, /#__CLOSE_CAPTION_BUTTON__\{left:6px!important;right:auto!important\}/);
  assert.match(css, /#__MINIMIZE_CAPTION_BUTTON__\{left:36px!important;right:auto!important\}/);
  assert.match(css, /#__MAXIMIZE_CAPTION_BUTTON__\{left:66px!important;right:auto!important\}/);
  // Desktop controls are not macOS dots.
  assert.doesNotMatch(css, /border-radius:50%!important;.*background-color:#ff5f57/);
  assert.doesNotMatch(css, /#ff5f57/);
  // Symbols stay visible at rest, unlike macOS lights.
  assert.match(css, /#__MAXIMIZE_CAPTION_BUTTON__ svg\{width:16px!important;height:16px!important;opacity:1!important\}/);
});

test('system CSS anchors right-hand buttons from the right edge', () => {
  const { css, reserved } = layout.buildControlCss(
    { left: [], right: ['minimize', 'maximize', 'close'] },
    { dark: true }
  );
  assert.deepEqual(reserved, { left: 0, right: 96 });
  assert.match(css, /padding-right:96px!important/);
  // Visual left-to-right: minimize, maximize, close — so close is at the corner.
  assert.match(css, /#__MINIMIZE_CAPTION_BUTTON__\{right:66px!important;left:auto!important\}/);
  assert.match(css, /#__MAXIMIZE_CAPTION_BUTTON__\{right:36px!important;left:auto!important\}/);
  assert.match(css, /#__CLOSE_CAPTION_BUTTON__\{right:6px!important;left:auto!important\}/);
});

test('system CSS hides missing buttons', () => {
  const { css } = layout.buildControlCss({ left: [], right: ['close'] }, { dark: true });
  assert.match(css, /html body #__MINIMIZE_CAPTION_BUTTON__,\nhtml body #__MAXIMIZE_CAPTION_BUTTON__\{display:none!important\}/);
  assert.doesNotMatch(css, /html body #__CLOSE_CAPTION_BUTTON__,\n[^}]*display:none/);
});

test('system CSS uses light-theme colours when the desktop is light', () => {
  const dark = layout.buildControlCss({ left: [], right: ['close'] }, { dark: true }).css;
  const light = layout.buildControlCss({ left: [], right: ['close'] }, { dark: false }).css;
  assert.match(dark, /fill:rgba\(255,255,255,\.86\)/);
  assert.match(light, /fill:rgba\(0,0,0,\.72\)/);
  assert.notEqual(dark, light);
});

test('system CSS keeps the close affordance red on hover', () => {
  const { css } = layout.buildControlCss({ left: [], right: ['close'] }, { dark: true });
  assert.match(
    css,
    /html body #__CLOSE_CAPTION_BUTTON__:hover,html body #__CLOSE_CAPTION_BUTTON__:active\{background-color:#e01b24!important;fill:#fff!important;color:#fff!important\}/
  );
});

test('system CSS hides controls and reserved space in fullscreen', () => {
  const right = layout.buildControlCss({ left: [], right: ['minimize', 'maximize', 'close'] }, { dark: true }).css;
  assert.match(right, /html\.figma-linux-fullscreen [^{]*\{display:none!important\}/);
  assert.match(right, /html\.figma-linux-fullscreen div\[role="tablist"\]\{padding-right:8px!important;\}/);
  assert.doesNotMatch(right, /html\.figma-linux-fullscreen div\[role="tablist"\]\{[^}]*padding-left/);

  const left = layout.buildControlCss({ left: ['close', 'minimize', 'maximize'], right: [] }, { dark: true }).css;
  assert.match(left, /html\.figma-linux-fullscreen div\[role="tablist"\]\{padding-left:8px!important;\}/);
});

test('system CSS leaves untouched sides of the tab bar alone', () => {
  const right = layout.buildControlCss({ left: [], right: ['close'] }, { dark: true }).css;
  assert.match(right, /div\[role="tablist"\]\{padding-right:36px!important;\}/);
  assert.doesNotMatch(right, /div\[role="tablist"\]\{[^}]*padding-left/);
});

test('drag gaps never cover the controls themselves', () => {
  const left = layout.dragSegments({ left: ['close', 'minimize', 'maximize'], right: [] });
  assert.deepEqual(left.left, [[0, 6], [30, 36], [60, 66], [90, 96]]);
  assert.deepEqual(left.right, []);
  for (const [start, end] of left.left) {
    // Button slots are 6..30, 36..60, 66..90.
    for (const [buttonStart, buttonEnd] of [[6, 30], [36, 60], [66, 90]]) {
      assert.ok(end <= buttonStart || start >= buttonEnd, `gap ${start}-${end} overlaps ${buttonStart}-${buttonEnd}`);
    }
  }
});

test('right-hand drag gaps mirror the layout', () => {
  const right = layout.dragSegments({ left: [], right: ['minimize', 'maximize', 'close'] });
  assert.deepEqual(right.right, [[0, 6], [30, 36], [60, 66], [90, 96]]);
});

test('macOS traffic-light gaps match the runtime CSS positions', () => {
  const gaps = layout.dragSegments(
    { left: ['close', 'minimize', 'maximize'], right: [] },
    { button: 12, gap: 8, margin: 12, span: 80 }
  );
  // 12 px dots at x = 12, 32, 52 inside the 80 px zone.
  assert.deepEqual(gaps.left, [[0, 12], [24, 32], [44, 52], [64, 80]]);
});

test('dots style draws coloured traffic lights at the layout side', () => {
	const layout = require('../titlebar-layout.js');
	const out = layout.buildControlCss(
		{ left: ['close', 'minimize', 'maximize'], right: [] },
		{ style: 'dots' }
	);
	assert.deepEqual(out.reserved, { left: 12 * 2 + 3 * 12 + 2 * 8, right: 0 });
	assert.match(out.css, /#__CLOSE_CAPTION_BUTTON__\{background-color:#ff5f57/);
	assert.match(out.css, /#__MINIMIZE_CAPTION_BUTTON__\{background-color:#febc2e/);
	assert.match(out.css, /#__MAXIMIZE_CAPTION_BUTTON__\{background-color:#28c840/);
	assert.match(out.css, /left:12px!important/);
	assert.match(out.css, /left:32px!important/);
	assert.match(out.css, /left:52px!important/);
});

test('macOS dots reveal all glyphs together while hovering the group', () => {
	const { css } = layout.buildControlCss(
		{ left: ['close', 'minimize', 'maximize'], right: [] },
		{ dark: true, style: 'dots' }
	);
	assert.match(css, /html body:has\(#__CLOSE_CAPTION_BUTTON__:hover\) #__MAXIMIZE_CAPTION_BUTTON__ svg/);
	assert.match(css, /html body:has\(#__MINIMIZE_CAPTION_BUTTON__:hover\) #__CLOSE_CAPTION_BUTTON__ svg/);
});

test('default macOS dots geometry reserves 76 px and drags in the gaps', () => {
	const controls = { left: ['close', 'minimize', 'maximize'], right: [] };
	const metrics = layout.metricsFor('dots');
	assert.deepEqual(layout.reservedFor(controls, metrics), { left: 76, right: 0 });
	assert.deepEqual(layout.dragSegments(controls, metrics).left, [
		[0, 12],
		[24, 32],
		[44, 52],
		[64, 76],
	]);
	const out = layout.buildControlCss(controls, { dark: true, style: 'dots' });
	assert.deepEqual(out.reserved, { left: 76, right: 0 });
	assert.match(out.css, /div\[role="tablist"\]\{padding-left:76px!important;\}/);
});

test('dots style mirrors to the right edge with close nearest the corner', () => {
	const layout = require('../titlebar-layout.js');
	const out = layout.buildControlCss(
		{ left: [], right: ['minimize', 'maximize', 'close'] },
		{ style: 'dots' }
	);
	assert.match(out.css, /CLOSE_CAPTION_BUTTON__\{right:12px!important/);
	assert.match(out.css, /MINIMIZE_CAPTION_BUTTON__\{right:52px!important/);
	assert.equal(layout.metricsFor('dots'), layout.DOT_METRICS);
	assert.equal(layout.metricsFor('glyph'), layout.METRICS);
});

test('caption glyph wrapper and svg are centred in the round button', () => {
	for (const style of ['dots', 'glyph']) {
		const { css } = layout.buildControlCss(
			{ left: ['close', 'minimize', 'maximize'], right: [] },
			{ dark: true, style }
		);
		const spanSelectors = css.split('\n').filter((line) => line.includes(' > span'));
		assert.equal(spanSelectors.length, 3);
		assert.match(css, /html body #__CLOSE_CAPTION_BUTTON__ > span,/);
		assert.match(css, /html body #__MINIMIZE_CAPTION_BUTTON__ > span,/);
		assert.match(
			css,
			/#__MAXIMIZE_CAPTION_BUTTON__ > span\{display:flex!important;align-items:center!important;justify-content:center!important;width:100%!important;height:100%!important;/
		);
		assert.match(css, /#__MAXIMIZE_CAPTION_BUTTON__ svg\{display:block!important;margin:0!important;/);
	}
});

test('roundedWindowRects builds a clipped corner outline', () => {
	const w = 400;
	const h = 300;
	const r = 12;
	const rects = layout.roundedWindowRects(w, h, r);
	assert.ok(rects.length > 1);
	// Top row is inset; the central band spans the full width.
	assert.ok(rects[0].x > 0);
	assert.equal(rects[0].y, 0);
	assert.equal(rects[0].height, 1);
	assert.equal(rects[0].width, w - rects[0].x * 2);
	const middle = rects.find((rect) => rect.height > 1);
	assert.deepEqual(middle, { x: 0, y: r, width: w, height: h - r * 2 });
	// Every row stays inside the window box.
	for (const rect of rects) {
		assert.ok(rect.x >= 0 && rect.y >= 0);
		assert.ok(rect.x + rect.width <= w);
		assert.ok(rect.y + rect.height <= h);
	}
	// Bottom rows mirror the top rows.
	assert.equal(rects[rects.length - 1].x, rects[0].x);
	assert.equal(rects[rects.length - 1].y, h - 1);
});

test('roundedWindowRects degrades safely', () => {
	assert.deepEqual(layout.roundedWindowRects(0, 100, 12), []);
	assert.deepEqual(layout.roundedWindowRects(100, 0, 12), []);
	assert.deepEqual(layout.roundedWindowRects(100, 80, 0), [{ x: 0, y: 0, width: 100, height: 80 }]);
	assert.deepEqual(layout.roundedWindowRects(100, 80, -5), [{ x: 0, y: 0, width: 100, height: 80 }]);
	// Radius is clamped to half the shortest side and never overlaps rows.
	const tiny = layout.roundedWindowRects(10, 8, 40);
	assert.ok(tiny.length > 1);
	const covered = new Set();
	for (const rect of tiny) {
		for (let y = rect.y; y < rect.y + rect.height; y += 1) {
			assert.ok(!covered.has(y), `row ${y} covered twice`);
			covered.add(y);
		}
	}
	assert.equal(covered.size, 8);
});
