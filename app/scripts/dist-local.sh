#!/bin/sh
set -eu

if [ "$(uname -s)" != Darwin ]; then
  echo 'dist:local requires macOS.' >&2
  exit 1
fi

if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 24 || (major === 24 && minor >= 9) ? 0 : 1)' ||
   [ "$(npm --version | cut -d. -f1)" -lt 11 ]; then
  echo 'dist:local requires Node.js 24.9 or later and npm 11 or later.' >&2
  exit 1
fi

app_dir=$(CDPATH='' cd "$(dirname "$0")/.." && pwd -P)
cd "$app_dir"
build_dir="$(dirname "$app_dir")/build"
destination="$build_dir/DS Bot.app"

if [ -L "$build_dir" ]; then
  echo "Expected a real build directory at $build_dir." >&2
  exit 1
fi
mkdir -p "$build_dir"
exec 9>>"$build_dir/.ds-bot-local.lock"
/usr/bin/lockf -t 0 9

bundle_identity() {
  [ -d "$1" ] && [ ! -L "$1" ] && /usr/bin/stat -f '%d:%i' "$1"
}

verify_bundle() {
  /usr/bin/codesign --verify --deep --strict -R='identifier "io.github.fei2411.dsbot"' "$1"
}

bundle_cdhash() {
  /usr/bin/codesign --display --verbose=4 "$1" 2>&1 | sed -n 's/^CDHash=//p'
}

destination_identity() {
  if [ ! -e "$destination" ] && [ ! -L "$destination" ]; then
    return
  fi
  if ! identity=$(bundle_identity "$destination") || ! verify_bundle "$destination" ||
     [ "$(bundle_identity "$destination")" != "$identity" ]; then
    echo "A directory, file, or another app occupies $destination. Move it before building." >&2
    return 1
  fi
  commands=$(/bin/ps -axo comm=)
  if printf '%s\n' "$commands" | awk -v bundle="$destination/Contents/" '
    { sub(/^[[:space:]]+/, "") }
    index($0, bundle) == 1 { found = 1 }
    END { exit !found }
  ' || /usr/sbin/lsof -a -d txt -t "$destination/Contents/MacOS/DS Bot" >/dev/null 2>&1; then
    echo "Quit $destination before replacing it." >&2
    return 1
  fi
  printf '%s\n' "$identity"
}

rename_bundle() {
  osascript -l JavaScript -e '
    ObjC.import("Foundation");
    ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
    function run(argv) {
      const flags = { swap: 2, exclusive: 4 };
      if ($.renamex_np(argv[0], argv[1], flags[argv[2]]) !== 0) {
        throw new Error("Could not install the app bundle atomically");
      }
    }
  ' "$1" "$2" "$3"
}

previous=$(destination_identity)
stage=$(mktemp -d "$build_dir/.ds-bot-local.XXXXXX")
stage_identity=$(bundle_identity "$stage")
cleanup_identity=
staged_app=
cleanup_stage() {
  if [ "$(bundle_identity "$stage")" != "$stage_identity" ] ||
     { [ -n "$cleanup_identity" ] && { [ -e "$staged_app" ] || [ -L "$staged_app" ]; } &&
       [ "$(bundle_identity "$staged_app")" != "$cleanup_identity" ]; }; then
    echo "Preserved $stage because its contents changed unexpectedly. Inspect it before removing it." >&2
    return 1
  fi
  rm -rf "$stage"
}

trap 'cleanup_stage || exit 1' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

arch=$(node -p process.arch)
npm ci --prefer-offline --no-audit --no-fund
npm run pack:local -- --mac "--$arch" "-c.directories.output=$stage"
staged_app="$stage/mac-$arch/DS Bot.app"
if [ "$arch" = x64 ]; then
  staged_app="$stage/mac/DS Bot.app"
fi
candidate=$(bundle_identity "$staged_app")
cleanup_identity=$candidate
verify_bundle "$staged_app"
candidate_cdhash=$(bundle_cdhash "$staged_app")
[ -n "$candidate_cdhash" ]
current=$(destination_identity)
if [ "$current" != "$previous" ]; then
  echo "$destination changed during the build. Its contents were preserved." >&2
  exit 1
fi
if [ "$(bundle_identity "$stage")" != "$stage_identity" ] ||
   [ "$(bundle_identity "$staged_app")" != "$candidate" ]; then
  echo "The staged app changed before it could be installed." >&2
  exit 1
fi

installed_candidate() {
  [ "$(bundle_identity "$destination")" = "$candidate" ] &&
    verify_bundle "$destination" &&
    [ "$(bundle_cdhash "$destination")" = "$candidate_cdhash" ]
}

if [ -n "$previous" ]; then
  rename_bundle "$staged_app" "$destination" swap
  if ! installed_candidate || [ "$(bundle_identity "$staged_app")" != "$previous" ] || ! verify_bundle "$staged_app"; then
    if [ "$(bundle_identity "$destination")" = "$candidate" ] &&
       [ "$(bundle_cdhash "$destination")" = "$candidate_cdhash" ]; then
      rename_bundle "$staged_app" "$destination" swap || :
    fi
    echo "Could not confirm the app exchange at $destination." >&2
    exit 1
  fi
  cleanup_identity=$previous
else
  rename_bundle "$staged_app" "$destination" exclusive
  if ! installed_candidate; then
    echo "Could not confirm the installed app at $destination." >&2
    exit 1
  fi
fi
trap - EXIT
cleanup_stage
printf '%s\n' "$destination"
