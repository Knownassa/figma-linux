const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const launcher = path.resolve(__dirname, '../launcher-common.sh');

function launchArgs(options = {}) {
  const probe = options.probe ?? 'printf "number of extensions: 1\\n    GLX (opcode: 150)\\n"';
  const marker = options.marker ? `echo call >> "${options.marker}"; ` : '';
  const xprop = options.xpropProbe ? `xprop() { ${options.xpropProbe}; }` : '';
  return execFileSync('bash', ['-c', `source "$1"
    log_message() { :; }
    xdpyinfo() { ${marker}${probe}; }
    ${xprop}
    timeout() { shift; "$@"; }
    ${options.missingTools ? 'unset -f xdpyinfo timeout; PATH=/nonexistent' : ''}
    detect_display_backend
    build_electron_args "\${PACKAGE_TYPE:-appimage}" || exit 1
    printf '%s\\n' "\${electron_args[@]}"`, 'test', launcher], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DISPLAY: ':test', WAYLAND_DISPLAY: '', FIGMA_USE_X11: '',
      FIGMA_USE_WAYLAND: '', FIGMA_RENDERER: '', ...options.env },
  }).trim().split('\n');
}

test('X11 with GLX retains Electron graphics defaults', () => {
  const args = launchArgs();
  assert.ok(args.includes('--no-sandbox'));
  assert.ok(!args.some(arg => arg.startsWith('--use-angle')));
  assert.ok(!args.some(arg => arg.startsWith('--ozone-platform')));
});

test('X11 without GLX selects SwiftShader and keeps WebGL enabled for every package', () => {
  for (const type of ['appimage', 'deb', 'rpm']) {
    const args = launchArgs({ probe: 'printf "number of extensions: 1\\n    RENDER\\n"', env: { PACKAGE_TYPE: type } });
    assert.ok(args.includes('--use-angle=swiftshader'));
    assert.ok(args.includes('--use-gl=angle'));
    assert.ok(!args.includes('--disable-gpu'));
  }
});

test('XWayland retains X11 compatibility backend and probes that display', () => {
  const args = launchArgs({ probe: 'printf "number of extensions: 0\\n"', env: { WAYLAND_DISPLAY: 'wayland-0' } });
  assert.ok(args.includes('--ozone-platform=x11'));
  assert.ok(args.includes('--use-angle=swiftshader'));
});

test('Wayland XWayland checks share a single xdpyinfo probe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-probe-'));
  const marker = path.join(dir, 'calls');
  try {
    const args = launchArgs({
      marker,
      probe: 'printf "dimensions:    1920x1080 pixels\\nnumber of extensions: 2\\n    GLX\\n"',
      xpropProbe: "printf '_NET_DESKTOP_GEOMETRY(CARDINAL) = 1920, 1080\\n'",
      env: { WAYLAND_DISPLAY: 'wayland-0' },
    });
    assert.ok(args.includes('--ozone-platform=x11'));
    assert.ok(!args.includes('--use-angle=swiftshader'));
    assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('smaller XWayland screen switches to native Wayland automatically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-probe-'));
  const marker = path.join(dir, 'calls');
  try {
    const args = launchArgs({
      marker,
      probe: 'printf "dimensions:    1920x1080 pixels\\nnumber of extensions: 2\\n    GLX\\n"',
      xpropProbe: "printf '_NET_DESKTOP_GEOMETRY(CARDINAL) = 3840, 1080\\n'",
      env: { WAYLAND_DISPLAY: 'wayland-0' },
    });
    assert.ok(args.includes('--ozone-platform=wayland'));
    assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('native Wayland opt-in bypasses X11 probe', () => {
  const args = launchArgs({ probe: 'echo "unexpected probe" >&2; exit 99', env: { WAYLAND_DISPLAY: 'wayland-0', FIGMA_USE_WAYLAND: '1' } });
  assert.ok(args.includes('--ozone-platform=wayland'));
  assert.ok(!args.includes('--use-angle=swiftshader'));
});

test('Wayland session without DISPLAY uses native Wayland automatically', () => {
  const args = launchArgs({ env: { DISPLAY: '', WAYLAND_DISPLAY: 'wayland-0' } });
  assert.ok(args.includes('--ozone-platform=wayland'));
});

test('explicit X11 preference takes precedence over native Wayland opt-in', () => {
  const args = launchArgs({ env: { WAYLAND_DISPLAY: 'wayland-0', FIGMA_USE_WAYLAND: '1', FIGMA_USE_X11: '1' } });
  assert.ok(args.includes('--ozone-platform=x11'));
});

test('failed, malformed, or unavailable X11 probe preserves graphics defaults', () => {
  for (const options of [{ probe: 'return 1' }, { probe: 'echo incomplete' }, { missingTools: true }]) {
    assert.ok(!launchArgs(options).includes('--use-angle=swiftshader'));
  }
});

test('hardware override bypasses automatic software selection', () => {
  const args = launchArgs({ probe: 'echo "unexpected probe" >&2; exit 99', env: { FIGMA_RENDERER: 'hardware' } });
  assert.ok(!args.includes('--use-angle=swiftshader'));
});

test('software override works without probe tools, including native Wayland', () => {
  const args = launchArgs({ missingTools: true, env: { FIGMA_RENDERER: 'software', WAYLAND_DISPLAY: 'wayland-0', FIGMA_USE_WAYLAND: '1' } });
  assert.ok(args.includes('--ozone-platform=wayland'));
  assert.ok(args.includes('--use-angle=swiftshader'));
});

test('invalid renderer is rejected instead of silently changing rendering', () => {
  assert.throws(() => launchArgs({ env: { FIGMA_RENDERER: 'typo' } }), /Invalid FIGMA_RENDERER/);
});

// register_url_scheme() runs before Electron starts, so it must not spawn
// xdg-mime (~80 ms) when the per-user default already points at our desktop
// entry. The stub records every invocation in a marker file.
function registerUrlScheme({ mimeapps, desktopId = 'figma-desktop.desktop' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-mime-'));
  const bin = path.join(home, 'bin');
  const configHome = path.join(home, 'config');
  const marker = path.join(home, 'xdg-mime-called');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(configHome, { recursive: true });
  fs.writeFileSync(path.join(bin, 'xdg-mime'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${marker}"\n`, { mode: 0o755 });
  if (mimeapps !== undefined) fs.writeFileSync(path.join(configHome, 'mimeapps.list'), mimeapps);
  try {
    execFileSync('bash', ['-c',
      `source "$1"; register_url_scheme "$2"`, 'test', launcher, desktopId], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: configHome,
        PATH: `${bin}:${process.env.PATH}` },
    });
    return fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '';
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('url scheme registration skips xdg-mime when the default is already ours', () => {
  const calls = registerUrlScheme({
    mimeapps: '[Default Applications]\nx-scheme-handler/figma=figma-desktop.desktop\n',
  });
  assert.equal(calls, '', 'an already registered handler must not spawn xdg-mime');
});

test('url scheme registration accepts our entry first in a semicolon list', () => {
  const calls = registerUrlScheme({
    mimeapps: '[Default Applications]\nx-scheme-handler/figma=figma-desktop.desktop;browser.desktop;\n',
  });
  assert.equal(calls, '');
});

test('url scheme registration trims whitespace and CRLF around the first entry', () => {
  const calls = registerUrlScheme({
    mimeapps: '[Default Applications]\r\nx-scheme-handler/figma= figma-desktop.desktop ;browser.desktop\r\n',
  });
  assert.equal(calls, '');
});

test('url scheme registration restores our handler when another app owns it', () => {
  const calls = registerUrlScheme({
    mimeapps: '[Default Applications]\nx-scheme-handler/figma=browser.desktop\n',
  });
  assert.equal(calls, 'default figma-desktop.desktop x-scheme-handler/figma\n');
});

test('url scheme registration ignores associations outside [Default Applications]', () => {
  const calls = registerUrlScheme({
    mimeapps: '[Default Applications]\n[Added Associations]\nx-scheme-handler/figma=figma-desktop.desktop\n',
  });
  assert.equal(calls, 'default figma-desktop.desktop x-scheme-handler/figma\n');
});

test('url scheme registration registers when no mimeapps.list exists', () => {
  const calls = registerUrlScheme();
  assert.equal(calls, 'default figma-desktop.desktop x-scheme-handler/figma\n');
});

test('FIGMA_GPU_FLAGS appends extra switches verbatim, split on whitespace', () => {
  const args = launchArgs({ env: { FIGMA_GPU_FLAGS: '--use-gl=angle   --use-angle=gl' } });
  assert.ok(args.includes('--use-gl=angle'));
  assert.ok(args.includes('--use-angle=gl'));
});

test('FIGMA_GPU_FLAGS unset adds nothing', () => {
  const args = launchArgs();
  assert.ok(!args.includes('--use-angle=gl'));
});

test('WebGPU is enabled by default so Figma shaders get an adapter', () => {
  const args = launchArgs();
  assert.ok(args.includes('--enable-unsafe-webgpu'));
  assert.ok(!args.includes('--enable-features=Vulkan'));
});

test('FIGMA_WEBGPU=vulkan adds Vulkan; off leaves Chromium defaults', () => {
  const vulkan = launchArgs({ env: { FIGMA_WEBGPU: 'vulkan' } });
  assert.ok(vulkan.includes('--enable-unsafe-webgpu'));
  assert.ok(vulkan.includes('--enable-features=Vulkan'));
  const off = launchArgs({ env: { FIGMA_WEBGPU: 'off' } });
  assert.ok(!off.includes('--enable-unsafe-webgpu'));
});
