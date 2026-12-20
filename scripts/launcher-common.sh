#!/usr/bin/env bash
# Common launcher functions for Figma Desktop (AppImage, deb, and rpm).

# Setup logging directory and file
# Sets: log_dir, log_file
setup_logging() {
	log_dir="${XDG_CACHE_HOME:-$HOME/.cache}/figma-desktop-linux"
	mkdir -p "$log_dir" || return 1
	log_file="$log_dir/launcher.log"
	log_timing 'launcher-start'
}

# Log a message to the log file
# Usage: log_message "message"
log_message() {
	echo "$1" >> "$log_file"
}

# Emit a startup timing marker (Goal 1 instrumentation).
# Enabled by FIGMA_TIMING=1 or FIGMA_DEBUG=1; markers include an epoch-ms stamp
# so they can be correlated with the in-app [timing] lines in launcher.log.
# Usage: log_timing "label"
log_timing() {
	[[ ${FIGMA_TIMING:-} == '1' || ${FIGMA_DEBUG:-} == '1' ]] || return 0
	log_message "[timing] $1 epoch_ms=$(date +%s%3N)"
}

# Detect display backend (Wayland vs X11)
# Sets: is_wayland, use_x11_on_wayland
detect_display_backend() {
	# Detect if Wayland is running
	is_wayland=false
	[[ -n ${WAYLAND_DISPLAY:-} ]] && is_wayland=true

	# Default: Use X11/XWayland on Wayland for compatibility
	# Use native Wayland if XWayland is unavailable, or when explicitly requested.
	use_x11_on_wayland=true
	if [[ ${FIGMA_USE_WAYLAND:-} == '1' || -z ${DISPLAY:-} ]]; then
		use_x11_on_wayland=false
	fi
	[[ ${FIGMA_USE_X11:-} == '1' ]] && use_x11_on_wayland=true

	# Some compositors expose an XWayland screen that is smaller than the
	# desktop they composite (observed on Cutefish: X root 1920x1080 while
	# _NET_DESKTOP_GEOMETRY is 3840x1080). Windows moved outside that screen
	# still render, but never receive pointer input — the pointer falls back
	# to the root "X" cursor. Native Wayland has no such limitation, so prefer
	# it when the X screen does not cover the whole desktop.
	if [[ $is_wayland == true && $use_x11_on_wayland == true && ${FIGMA_USE_X11:-} != '1' && -n ${DISPLAY:-} ]]; then
		if ! xwayland_screen_covers_desktop; then
			log_message 'XWayland screen is smaller than the desktop; using native Wayland so every monitor accepts input (FIGMA_USE_X11=1 overrides)'
			use_x11_on_wayland=false
		fi
	fi
	return 0
}

# Cache the `xdpyinfo` output for the current DISPLAY so the Wayland screen
# check and the renderer/GLX check share a single probe process per launch.
# Sets: _x11_probe_output, returns 0 when the probe succeeded.
_x11_probe_display=''
_x11_probe_output=''
_x11_probe_ok=0
probe_x11_display() {
	local display="${DISPLAY:-}"
	[[ -n $display ]] || return 1
	if [[ $_x11_probe_display == "$display" ]]; then
		(( _x11_probe_ok )) && return 0
		return 1
	fi
	_x11_probe_display="$display"
	_x11_probe_ok=0
	command -v xdpyinfo > /dev/null 2>&1 || return 1
	local output
	if command -v timeout > /dev/null 2>&1; then
		output=$(LC_ALL=C timeout 3s xdpyinfo -display "$display" 2>/dev/null) || return 1
	else
		output=$(LC_ALL=C xdpyinfo -display "$display" 2>/dev/null) || return 1
	fi
	_x11_probe_output="$output"
	_x11_probe_ok=1
	return 0
}

# Returns: 0 if the X screen covers the desktop, 1 if it is smaller (or if the
# geometry cannot be determined, in which case callers keep XWayland).
xwayland_screen_covers_desktop() {
	local desktop
	command -v xprop > /dev/null 2>&1 || return 0
	probe_x11_display || return 0
	[[ $_x11_probe_output =~ dimensions:[[:space:]]*([0-9]+)x([0-9]+) ]] || return 0
	local root_w=${BASH_REMATCH[1]} root_h=${BASH_REMATCH[2]}
	desktop=$(xprop -root _NET_DESKTOP_GEOMETRY 2>/dev/null) || return 0
	[[ $desktop =~ _NET_DESKTOP_GEOMETRY.*=[[:space:]]*([0-9]+),[[:space:]]*([0-9]+) ]] || return 0
	local desk_w=${BASH_REMATCH[1]} desk_h=${BASH_REMATCH[2]}
	if (( desk_w > root_w || desk_h > root_h )); then
		return 1
	fi
	return 0
}

# Check if we have a valid display (not running from TTY)
# Returns: 0 if display available, 1 if not
check_display() {
	[[ -n ${DISPLAY:-} || -n ${WAYLAND_DISPLAY:-} ]]
}

# Keep Electron's graphics defaults unless X11 is confirmed to lack GLX.
# The optional probe is bounded and never examines X11 when using native Wayland.
select_renderer() {
	local requested_renderer=${FIGMA_RENDERER:-auto}
	selected_renderer='hardware'
	case "$requested_renderer" in
		hardware) log_message 'Renderer: Electron defaults (hardware requested)' ;;
		software) selected_renderer='software'; log_message 'Renderer: SwiftShader (software requested)' ;;
		auto)
			if [[ ( $is_wayland != true || $use_x11_on_wayland == true ) && -n ${DISPLAY:-} ]] \
				&& probe_x11_display && [[ $_x11_probe_output == *'number of extensions:'* ]]; then
				if [[ ! $_x11_probe_output =~ (^|[[:space:]])GLX([[:space:]]|$) ]]; then
					selected_renderer='software'
					log_message 'Renderer: SwiftShader (X11 display has no GLX)'
				else
					log_message 'Renderer: Electron defaults (X11 GLX available)'
				fi
			else
				log_message 'Renderer: Electron defaults (native Wayland or X11 probe unavailable)'
			fi
			;;
		*)
			echo "Invalid FIGMA_RENDERER: $requested_renderer (expected auto, hardware, or software)" >&2
			return 1
			;;
	esac
	if [[ $selected_renderer == 'software' ]]; then
		# SwiftShader as an OpenGL ES driver; keep WebGL enabled.
		electron_args+=('--use-gl=angle' '--use-angle=swiftshader')
	fi
}

# Build Electron arguments array based on display backend
# Requires: is_wayland, use_x11_on_wayland to be set
#           (call detect_display_backend first)
# Sets: electron_args array
# The optional package-type argument is accepted by all package launchers.
build_electron_args() {
	electron_args=()

	# Disable Chromium sandbox for all package types. Figma's
	# web_app_binding_renderer.js preload uses process.getSystemMemoryInfo()
	# and process.getHeapStatistics(), which Electron blocks inside a sandboxed
	# renderer. Without this flag, the preload fails to load and the desktop
	# bridge never initializes, so OAuth callbacks ("Unable to get profile
	# information from Google") and IPC silently break. AppImage already needed
	# this for FUSE; deb/rpm need it for the preload.
	electron_args+=('--no-sandbox')

	# Disable CustomTitlebar for better Linux integration
	electron_args+=('--disable-features=CustomTitlebar')

	select_renderer || return 1

	# Figma's shader effects need WebGPU. Chromium on Linux exposes no WebGPU
	# adapter by default (navigator.gpu.requestAdapter() resolves to null), which
	# shows "Shaders require WebGPU support". --enable-unsafe-webgpu gives an
	# adapter (software on native Wayland, because Vulkan cannot run under
	# --ozone-platform=wayland). FIGMA_WEBGPU=vulkan also enables Vulkan, which
	# yields a hardware adapter on X11/XWayland; FIGMA_WEBGPU=off disables both.
	case "${FIGMA_WEBGPU:-auto}" in
		off | 0) log_message 'WebGPU: left at Chromium defaults (FIGMA_WEBGPU=off)' ;;
		vulkan)
			electron_args+=('--enable-unsafe-webgpu' '--enable-features=Vulkan')
			log_message 'WebGPU: enabled with Vulkan (FIGMA_WEBGPU=vulkan)'
			;;
		*)
			electron_args+=('--enable-unsafe-webgpu')
			log_message 'WebGPU: enabled (--enable-unsafe-webgpu)'
			;;
	esac

	# Troubleshooting escape hatch: extra Chromium/Electron switches, e.g.
	# FIGMA_GPU_FLAGS='--use-gl=angle --use-angle=gl'. Split on whitespace.
	if [[ -n ${FIGMA_GPU_FLAGS:-} ]]; then
		local extra_flags
		read -r -a extra_flags <<< "$FIGMA_GPU_FLAGS"
		electron_args+=("${extra_flags[@]}")
		log_message "Extra GPU flags (FIGMA_GPU_FLAGS): $FIGMA_GPU_FLAGS"
	fi

	# X11 session - no backend override needed
	if [[ $is_wayland != true ]]; then
		log_message 'X11 session detected'
		return
	fi

	if [[ $use_x11_on_wayland == true ]]; then
		# Default: Use X11 via XWayland for compatibility
		log_message 'Using X11 backend via XWayland'
		electron_args+=('--ozone-platform=x11')
	else
		# Native Wayland mode (user opted in via FIGMA_USE_WAYLAND=1)
		log_message 'Using native Wayland backend'
		electron_args+=('--enable-features=UseOzonePlatform,WaylandWindowDecorations')
		electron_args+=('--ozone-platform=wayland')
		electron_args+=('--enable-wayland-ime')
		electron_args+=('--wayland-text-input-version=3')
	fi
}

# Set common environment variables
setup_electron_env() {
	export ELECTRON_FORCE_IS_PACKAGED=true
	export ELECTRON_USE_SYSTEM_TITLE_BAR=1
}

# Register figma-desktop as the per-user default handler for figma:// URLs.
# Idempotent (safe to call on every launch); non-fatal on failure.
# update-desktop-database alone is enough on some distros (Fedora), but
# Ubuntu/snap-sandboxed browsers need an explicit xdg-mime default.
register_url_scheme() {
	local desktop_id="${1:-figma-desktop.desktop}"
	command -v xdg-mime > /dev/null 2>&1 || return 0

	# xdg-mime starts a full interpreter (~80 ms here) and runs on the startup
	# critical path, before Electron. Re-writing a default that is already set
	# only delays the first paint, so check the user's small mimeapps.list
	# first and call xdg-mime only when the association is missing or points
	# elsewhere. A different default is still overwritten, exactly as before.
	local config_home="${XDG_CONFIG_HOME:-$HOME/.config}"
	local mimeapps="$config_home/mimeapps.list"
	if [[ -r $mimeapps ]]; then
		# Parse with shell builtins only: spawning awk here costs a process on
		# every launch for a file that is usually a few dozen lines.
		local line value first in_defaults=0
		while IFS= read -r line || [[ -n $line ]]; do
			line=${line%$'\r'}
			if [[ $line == \[* ]]; then
				if [[ $line == '[Default Applications]' ]]; then
					in_defaults=1
				else
					in_defaults=0
				fi
				continue
			fi
			if (( in_defaults )) && [[ $line == x-scheme-handler/figma=* ]]; then
				value=${line#x-scheme-handler/figma=}
				first=${value%%;*}
				first=${first%$'\r'}
				first=${first#"${first%%[![:space:]]*}"}
				first=${first%"${first##*[![:space:]]}"}
				if [[ $first == "$desktop_id" ]]; then
					return 0
				fi
			fi
		done < "$mimeapps"
	fi

	xdg-mime default "$desktop_id" x-scheme-handler/figma > /dev/null 2>&1 || true
}
