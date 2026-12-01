package com.cleanroom.remotedesktop.nativehost;

import com.cleanroom.remotedesktop.client.capture.RobotScreenCaptureService;
import com.cleanroom.remotedesktop.client.capture.ScreenCaptureService;
import com.cleanroom.remotedesktop.client.clipboard.ClipboardSyncService;
import com.cleanroom.remotedesktop.client.file.FileTransferService;
import com.cleanroom.remotedesktop.client.input.InputInjectionService;
import com.cleanroom.remotedesktop.client.input.RobotInputInjectionService;
import com.cleanroom.remotedesktop.protocol.model.FeatureModels.ClipboardData;
import com.cleanroom.remotedesktop.protocol.model.FeatureModels.FileAck;
import com.cleanroom.remotedesktop.protocol.model.FeatureModels.FileChunk;
import com.cleanroom.remotedesktop.protocol.model.InputModels.RemoteKeyboardEvent;
import com.cleanroom.remotedesktop.protocol.model.InputModels.RemoteMouseEvent;
import com.cleanroom.remotedesktop.protocol.model.InputModels.SystemAction;
import com.cleanroom.remotedesktop.protocol.model.ScreenModels.QualitySettings;
import com.cleanroom.remotedesktop.protocol.model.ScreenModels.ScreenMetadata;
import com.cleanroom.remotedesktop.protocol.model.ScreenModels.ScreenTile;
import com.cleanroom.remotedesktop.protocol.model.ScreenModels.ScreenTileBatch;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.awt.event.KeyEvent;
import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.Supplier;

/**
 * Executes commands from the browser extension on the host OS: screen capture (dirty tiles),
 * mouse/keyboard injection, lock screen, clipboard and unrestricted file access.
 * Screen tiles and clipboard changes are pushed back to the extension as events.
 */
public class HelperService {
    private static final Logger log = LoggerFactory.getLogger(HelperService.class);
    public static final String VERSION = "1.0.0";
    /** Keeps each message safely under the 1 MB browser limit after JSON/base64 overhead. */
    static final int MAX_BATCH_BYTES = 900_000;

    private static final boolean IS_MAC = System.getProperty("os.name", "").toLowerCase().contains("mac");
    private static final ObjectMapper MAPPER = new ObjectMapper()
            .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);

    private final NativeMessagingChannel channel;
    private final Supplier<ScreenCaptureService> captureFactory;
    private final Supplier<InputInjectionService> inputFactory;
    private final Function<Consumer<ClipboardData>, ClipboardSyncService> clipboardFactory;
    private final FileTransferService fileService;
    private final SystemActionExecutor systemActions;

    private ScreenCaptureService capture;
    private String captureError;
    private InputInjectionService input;
    private String inputError;
    private ClipboardSyncService clipboard;
    private ScheduledExecutorService streamer;
    private volatile boolean viewOnly;
    private volatile boolean open = true;
    private int targetFps = 25;
    private long frameIndex;

    public HelperService(NativeMessagingChannel channel,
                         Supplier<ScreenCaptureService> captureFactory,
                         Supplier<InputInjectionService> inputFactory,
                         Function<Consumer<ClipboardData>, ClipboardSyncService> clipboardFactory,
                         FileTransferService fileService,
                         SystemActionExecutor systemActions) {
        this.channel = channel;
        this.captureFactory = captureFactory;
        this.inputFactory = inputFactory;
        this.clipboardFactory = clipboardFactory;
        this.fileService = fileService;
        this.systemActions = systemActions;
    }

    public static HelperService createDefault(NativeMessagingChannel channel) {
        return new HelperService(channel, RobotScreenCaptureService::new, RobotInputInjectionService::new,
                ClipboardSyncService::new, new FileTransferService(), new SystemActionExecutor());
    }

    public void run() {
        try {
            String message;
            while (open && (message = channel.read()) != null) {
                handle(message);
            }
        } catch (IOException e) {
            log.warn("Native messaging channel closed: {}", e.getMessage());
        } finally {
            shutdown();
        }
    }

    void handle(String message) {
        JsonNode msg;
        try {
            msg = MAPPER.readTree(message);
        } catch (IOException e) {
            log.warn("Ignoring malformed message: {}", e.getMessage());
            return;
        }
        JsonNode id = msg.get("id");
        String cmd = msg.path("cmd").asText("");
        try {
            Object result = dispatch(cmd, msg);
            if (!msg.path("noReply").asBoolean(false)) {
                respond(id, true, result, null);
            }
        } catch (Exception e) {
            log.debug("Command {} failed", cmd, e);
            respond(id, false, null, e.getMessage() != null ? e.getMessage() : e.toString());
        }
    }

    private Object dispatch(String cmd, JsonNode msg) throws Exception {
        JsonNode payload = msg.path("payload");
        return switch (cmd) {
            case "hello" -> hello();
            case "ping" -> "pong";
            case "startSession" -> startSession(msg);
            case "stopSession" -> {
                stopSession();
                yield null;
            }
            case "quality" -> applyQuality(MAPPER.treeToValue(payload, QualitySettings.class));
            case "refresh" -> {
                ScreenCaptureService c = requireCapture();
                c.setSelectedMonitor(c.getMetadata().getMonitorIndex());
                yield null;
            }
            case "mouse" -> {
                if (!viewOnly) requireInput().handleMouseEvent(MAPPER.treeToValue(payload, RemoteMouseEvent.class));
                yield null;
            }
            case "key" -> {
                if (!viewOnly) requireInput().handleKeyboardEvent(adaptKey(MAPPER.treeToValue(payload, RemoteKeyboardEvent.class)));
                yield null;
            }
            case "system" -> systemAction(MAPPER.treeToValue(payload, SystemAction.class));
            case "viewOnly" -> {
                viewOnly = msg.path("value").asBoolean(false);
                if (input != null) input.setViewOnly(viewOnly);
                yield viewOnly;
            }
            case "listFiles" -> fileService.listFiles(msg.path("path").isTextual() ? msg.path("path").asText() : null);
            case "fileChunk" -> receiveFileChunk(MAPPER.treeToValue(payload, FileChunk.class));
            case "setClipboard" -> {
                ClipboardSyncService cb = ensureClipboard();
                if (cb != null) cb.onRemoteClipboardReceived(MAPPER.treeToValue(payload, ClipboardData.class));
                yield null;
            }
            default -> throw new IllegalArgumentException("Unknown command: " + cmd);
        };
    }

    private Map<String, Object> hello() {
        tryInitCapture();
        tryInitInput();
        Map<String, Object> info = new LinkedHashMap<>();
        info.put("version", VERSION);
        info.put("os", System.getProperty("os.name") + " " + System.getProperty("os.version"));
        info.put("javaVersion", System.getProperty("java.version"));
        info.put("homeDir", System.getProperty("user.home"));
        info.put("captureAvailable", capture != null);
        info.put("inputAvailable", input != null);
        info.put("monitorCount", capture != null ? capture.getMonitorCount() : 0);
        info.put("captureError", captureError);
        info.put("inputError", inputError);
        return info;
    }

    private synchronized ScreenMetadata startSession(JsonNode msg) {
        ScreenCaptureService c = requireCapture();
        viewOnly = msg.path("viewOnly").asBoolean(false);
        tryInitInput();
        if (input != null) input.setViewOnly(viewOnly);
        c.setSelectedMonitor(msg.path("monitor").asInt(0));
        c.setQuality((float) msg.path("jpegQuality").asDouble(0.90));
        targetFps = clampFps(msg.path("targetFps").asInt(25));
        ScreenMetadata metadata = c.getMetadata();
        if (input != null) input.setScreenDimensions(metadata.getScreenWidth(), metadata.getScreenHeight());
        startStreaming();
        ClipboardSyncService cb = ensureClipboard();
        if (cb != null) cb.start();
        return metadata;
    }

    private synchronized void stopSession() {
        stopStreaming();
        if (clipboard != null) clipboard.stop();
    }

    private synchronized ScreenMetadata applyQuality(QualitySettings settings) {
        ScreenCaptureService c = requireCapture();
        c.setQuality(settings.getJpegQuality());
        int fps = clampFps(settings.getTargetFps());
        if (fps != targetFps) {
            targetFps = fps;
            if (streamer != null) startStreaming();
        }
        if (settings.getSelectedMonitor() != c.getMetadata().getMonitorIndex()) {
            c.setSelectedMonitor(settings.getSelectedMonitor());
            ScreenMetadata metadata = c.getMetadata();
            if (input != null) input.setScreenDimensions(metadata.getScreenWidth(), metadata.getScreenHeight());
            emit("metadata", metadata);
        }
        return c.getMetadata();
    }

    /** The Windows key has no Robot mapping on macOS; Command is the closest equivalent there. */
    static RemoteKeyboardEvent adaptKey(RemoteKeyboardEvent event) {
        if (IS_MAC && event.getKeyCode() == KeyEvent.VK_WINDOWS) {
            event.setKeyCode(KeyEvent.VK_META);
        }
        return event;
    }

    private Object systemAction(SystemAction action) {
        if (viewOnly || action == null || action.getActionType() == null) {
            return false;
        }
        if (action.getActionType() == SystemAction.ActionType.LOCK_SCREEN) {
            return systemActions.lockScreen();
        }
        requireInput().handleSystemAction(action);
        return true;
    }

    private Map<String, Object> receiveFileChunk(FileChunk chunk) {
        byte[] data = chunk.getData() != null ? chunk.getData() : new byte[0];
        Map<String, Object> result = new LinkedHashMap<>();
        if (chunk.getSha256() != null && !chunk.getSha256().isEmpty()
                && !chunk.getSha256().equalsIgnoreCase(fileService.calculateSha256(data))) {
            result.put("ack", new FileAck(chunk.getTransferId(), chunk.getChunkIndex(), FileAck.Status.RETRY));
            result.put("complete", false);
            return result;
        }
        boolean complete = fileService.receiveChunk(chunk);
        result.put("ack", new FileAck(chunk.getTransferId(), chunk.getChunkIndex(), FileAck.Status.OK));
        result.put("complete", complete);
        return result;
    }

    private synchronized void startStreaming() {
        stopStreaming();
        streamer = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "Helper-Screen-Streamer");
            t.setDaemon(true);
            return t;
        });
        streamer.scheduleWithFixedDelay(this::streamFrame, 0, 1000L / targetFps, TimeUnit.MILLISECONDS);
    }

    private synchronized void stopStreaming() {
        if (streamer != null) {
            streamer.shutdownNow();
            streamer = null;
        }
    }

    private void streamFrame() {
        ScreenCaptureService c = capture;
        if (c == null || !open) return;
        try {
            List<ScreenTile> tiles = c.captureDirtyTiles();
            for (List<ScreenTile> group : splitTiles(tiles, MAX_BATCH_BYTES)) {
                emit("tiles", new ScreenTileBatch(frameIndex++, System.currentTimeMillis(), group));
            }
        } catch (Exception e) {
            log.warn("Error capturing frame: {}", e.getMessage());
        }
    }

    /** Groups tiles so each group's base64 JSON encoding stays under maxBytes. */
    static List<List<ScreenTile>> splitTiles(List<ScreenTile> tiles, int maxBytes) {
        List<List<ScreenTile>> groups = new ArrayList<>();
        List<ScreenTile> current = new ArrayList<>();
        long size = 0;
        for (ScreenTile tile : tiles) {
            int dataLen = tile.getData() != null ? tile.getData().length : 0;
            long tileSize = ((dataLen + 2L) / 3) * 4 + 128;
            if (!current.isEmpty() && size + tileSize > maxBytes) {
                groups.add(current);
                current = new ArrayList<>();
                size = 0;
            }
            current.add(tile);
            size += tileSize;
        }
        if (!current.isEmpty()) {
            groups.add(current);
        }
        return groups;
    }

    private void respond(JsonNode id, boolean ok, Object result, String error) {
        ObjectNode node = MAPPER.createObjectNode();
        node.put("type", "response");
        if (id != null) node.set("id", id);
        node.put("ok", ok);
        if (result != null) node.set("result", MAPPER.valueToTree(result));
        if (error != null) node.put("error", error);
        send(node);
    }

    private void emit(String type, Object payload) {
        ObjectNode node = MAPPER.createObjectNode();
        node.put("type", type);
        node.set("payload", MAPPER.valueToTree(payload));
        send(node);
    }

    private void send(ObjectNode node) {
        if (!open) return;
        try {
            channel.write(MAPPER.writeValueAsString(node));
        } catch (IOException e) {
            log.warn("Failed to write to browser, shutting down: {}", e.getMessage());
            open = false;
        }
    }

    private synchronized void tryInitCapture() {
        if (capture != null) return;
        try {
            capture = captureFactory.get();
            captureError = null;
        } catch (Throwable t) {
            captureError = describe(t);
        }
    }

    private synchronized void tryInitInput() {
        if (input != null) return;
        try {
            input = inputFactory.get();
            input.setViewOnly(viewOnly);
            inputError = null;
        } catch (Throwable t) {
            inputError = describe(t);
        }
    }

    private ScreenCaptureService requireCapture() {
        tryInitCapture();
        if (capture == null) throw new IllegalStateException("Screen capture unavailable: " + captureError);
        return capture;
    }

    private InputInjectionService requireInput() {
        tryInitInput();
        if (input == null) throw new IllegalStateException("Input injection unavailable: " + inputError);
        return input;
    }

    private synchronized ClipboardSyncService ensureClipboard() {
        if (clipboard == null) {
            try {
                clipboard = clipboardFactory.apply(data -> emit("clipboard", data));
            } catch (Throwable t) {
                log.warn("Clipboard unavailable: {}", describe(t));
            }
        }
        return clipboard;
    }

    private static int clampFps(int fps) {
        return Math.max(1, Math.min(60, fps <= 0 ? 25 : fps));
    }

    private static String describe(Throwable t) {
        Throwable root = t;
        while (root.getCause() != null && root.getCause() != root) root = root.getCause();
        return root.getClass().getSimpleName() + (root.getMessage() != null ? ": " + root.getMessage() : "");
    }

    public synchronized void shutdown() {
        open = false;
        stopSession();
        if (capture != null) capture.close();
    }
}
