# UltraViewer Web (browser extension)

Manifest V3 extension for Chrome, Edge and Brave that works as both host and viewer. It uses the same packet protocol as the Java client, so browser and Java clients can connect to each other through the same relay.

## Parts

| Part | Location | Role |
| :--- | :--- | :--- |
| Extension | `browser-extension/` | Main window (ID/password, connect), viewer tab, consent prompt, chat, clipboard, file transfer |
| Native helper | `native-host/` | Java 21 native-messaging host: screen capture (dirty JPEG tiles), OS mouse/keyboard, lock screen, clipboard, full file system |
| Relay | `relay-server/` | Accepts `ws://host:2112/relay` from browsers and TLS from Java clients on the same port |

Viewing a remote computer needs only the extension. Sharing this computer needs the native helper.

## Security

Browsers connect with plain `ws://`. Passwords never cross the network: the host sends a nonce and the viewer answers with HMAC-SHA256(password, nonce). Screen, input, chat, clipboard and file data are not encrypted on the wire. Java clients keep using TLS.

## Install

1. Build: `mvn -B package -DskipTests` (Java 21, Maven).
2. Load the extension: open `chrome://extensions`, enable Developer mode, click **Load unpacked**, pick `browser-extension/`. The fixed `key` in `manifest.json` gives the ID `bepdcfdihodbecakhacnaephmieaimba`.
3. Install the helper on each computer that will be controlled:
   - Linux/macOS: `native-host/install/install.sh`
   - Windows: `powershell -ExecutionPolicy Bypass -File native-host\install\install-windows.ps1`

   Pass `--extension-id` / `-ExtensionId` if you load the extension under another ID, and `--uninstall` / `-Uninstall` to remove it. On Linux/macOS, add `--user-data-dir DIR` for a browser started with `--user-data-dir=DIR` (Chrome only looks for helpers inside that directory).
4. Click the toolbar icon to open the main window. The relay defaults to `193.203.160.121:2112` (change it in Settings).

## Features

- 9-digit ID kept across restarts, 4-character random password with regenerate, optional custom unattended password
- Optional "ask me first" consent window with a 30 s auto-reject; 5 wrong passwords per minute locks out a partner
- Toolbar badge `LIVE` plus a persistent notification with **Disconnect** while controlled; host-side view-only switch and chat
- Viewer: best-scaled/original size, full screen, 4 quality presets, monitor selection, view-only, Ctrl+Alt+Del, lock screen
- Text clipboard sync both ways, chat, remote file browsing and chunked upload (64 KB chunks, SHA-256 checked, acknowledged)

Ctrl+Alt+Del is sent as key presses; Windows ignores injected Ctrl+Alt+Del (the Java client has the same limit).

## Tests

`npm test` in `browser-extension/` runs protocol/crypto tests and an end-to-end session through the real relay jar (build it first). `mvn test` covers the relay WebSocket path and the native helper.
