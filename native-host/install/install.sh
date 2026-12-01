#!/usr/bin/env bash
# Registers the UltraViewer native helper with Chrome, Chromium, Edge and Brave (Linux/macOS).
# Usage: ./install.sh [--extension-id ID] [--jar PATH] [--user-data-dir DIR]... [--uninstall]
# --user-data-dir registers the helper for a browser started with --user-data-dir=DIR.
set -euo pipefail

HOST_NAME="com.cleanroom.remotedesktop.helper"
EXTENSION_ID="bepdcfdihodbecakhacnaephmieaimba"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
JAR="$SCRIPT_DIR/../target/native-host-1.0.0-SNAPSHOT-standalone.jar"
UNINSTALL=0
EXTRA_DIRS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --extension-id) EXTENSION_ID="$2"; shift 2 ;;
    --jar) JAR="$2"; shift 2 ;;
    --user-data-dir) EXTRA_DIRS+=("$2/NativeMessagingHosts"); shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ "$(uname -s)" == "Darwin" ]]; then
  INSTALL_DIR="$HOME/Library/Application Support/UltraViewerHelper"
  BROWSER_DIRS=(
    "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
    "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
    "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
else
  INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/ultraviewer-helper"
  BROWSER_DIRS=(
    "$HOME/.config/google-chrome/NativeMessagingHosts"
    "$HOME/.config/google-chrome-for-testing/NativeMessagingHosts"
    "$HOME/.config/chromium/NativeMessagingHosts"
    "$HOME/.config/microsoft-edge/NativeMessagingHosts"
    "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
  )
fi
BROWSER_DIRS+=(${EXTRA_DIRS[@]+"${EXTRA_DIRS[@]}"})

if [[ $UNINSTALL -eq 1 ]]; then
  for dir in "${BROWSER_DIRS[@]}"; do rm -f "$dir/$HOST_NAME.json"; done
  rm -rf "$INSTALL_DIR"
  echo "UltraViewer helper removed."
  exit 0
fi

if [[ ! -f "$JAR" ]]; then
  echo "Helper jar not found at $JAR. Build it first: mvn -pl native-host -am package -DskipTests" >&2
  exit 1
fi

JAVA_BIN="${JAVA_HOME:+$JAVA_HOME/bin/java}"
JAVA_BIN="${JAVA_BIN:-$(command -v java || true)}"
if [[ -z "$JAVA_BIN" || ! -x "$JAVA_BIN" ]]; then
  echo "Java 21+ is required (set JAVA_HOME or put java on PATH)." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
cp "$JAR" "$INSTALL_DIR/ultraviewer-helper.jar"
LAUNCHER="$INSTALL_DIR/ultraviewer-helper.sh"
cat > "$LAUNCHER" <<LAUNCH
#!/usr/bin/env bash
export DISPLAY="\${DISPLAY:-:0}"
exec "$JAVA_BIN" -Djava.awt.headless=false -jar "$INSTALL_DIR/ultraviewer-helper.jar" "\$@" 2>>"$INSTALL_DIR/helper.log"
LAUNCH
chmod 755 "$LAUNCHER"

MANIFEST=$(cat <<JSON
{
  "name": "$HOST_NAME",
  "description": "UltraViewer browser extension native helper",
  "path": "$LAUNCHER",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXTENSION_ID/"]
}
JSON
)

for dir in "${BROWSER_DIRS[@]}"; do
  mkdir -p "$dir"
  printf '%s\n' "$MANIFEST" > "$dir/$HOST_NAME.json"
done

echo "UltraViewer helper installed to $INSTALL_DIR for extension $EXTENSION_ID."
