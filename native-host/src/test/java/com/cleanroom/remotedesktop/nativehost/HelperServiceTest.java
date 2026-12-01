package com.cleanroom.remotedesktop.nativehost;

import com.cleanroom.remotedesktop.client.capture.ScreenCaptureService;
import com.cleanroom.remotedesktop.client.clipboard.ClipboardSyncService;
import com.cleanroom.remotedesktop.client.file.FileTransferService;
import com.cleanroom.remotedesktop.client.input.InputInjectionService;
import com.cleanroom.remotedesktop.protocol.model.InputModels.RemoteKeyboardEvent;
import com.cleanroom.remotedesktop.protocol.model.InputModels.RemoteMouseEvent;
import com.cleanroom.remotedesktop.protocol.model.InputModels.SystemAction;
import com.cleanroom.remotedesktop.protocol.model.ScreenModels.ScreenMetadata;
import com.cleanroom.remotedesktop.protocol.model.ScreenModels.ScreenTile;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

import static org.junit.jupiter.api.Assertions.*;

public class HelperServiceTest {
    private static final ObjectMapper MAPPER = new ObjectMapper();

    private ByteArrayOutputStream out;
    private HelperService service;
    private FakeInput input;
    private final List<Boolean> locks = new CopyOnWriteArrayList<>();

    @BeforeEach
    public void setUp() {
        out = new ByteArrayOutputStream();
        input = new FakeInput();
        NativeMessagingChannel channel = new NativeMessagingChannel(new ByteArrayInputStream(new byte[0]), out);
        SystemActionExecutor actions = new SystemActionExecutor() {
            @Override
            public boolean lockScreen() {
                locks.add(true);
                return true;
            }
        };
        service = new HelperService(channel, FakeCapture::new, () -> input,
                cb -> { throw new IllegalStateException("no clipboard in tests"); },
                new FileTransferService(), actions);
    }

    @Test
    public void testHelloReportsCapabilities() throws Exception {
        service.handle("{\"id\":1,\"cmd\":\"hello\"}");
        JsonNode resp = messages().get(0);
        assertEquals("response", resp.get("type").asText());
        assertEquals(1, resp.get("id").asInt());
        assertTrue(resp.get("ok").asBoolean());
        assertTrue(resp.at("/result/captureAvailable").asBoolean());
        assertEquals(2, resp.at("/result/monitorCount").asInt());
    }

    @Test
    public void testSessionStreamsTilesAndInjectsInput() throws Exception {
        service.handle("{\"id\":2,\"cmd\":\"startSession\",\"monitor\":0,\"jpegQuality\":0.9,\"targetFps\":30}");
        JsonNode resp = response(2);
        assertEquals(640, resp.at("/result/screenWidth").asInt());

        JsonNode tiles = waitFor("tiles");
        assertNotNull(tiles, "expected a tiles event");
        assertEquals("JPEG", tiles.at("/payload/tiles/0/format").asText());

        service.handle("{\"id\":3,\"cmd\":\"mouse\",\"payload\":{\"action\":\"PRESS\",\"xPercent\":0.5,\"yPercent\":0.5,\"button\":\"LEFT\",\"wheelDelta\":0}}");
        service.handle("{\"id\":4,\"cmd\":\"key\",\"payload\":{\"action\":\"PRESS\",\"keyCode\":65,\"keyChar\":\"a\",\"modifiers\":0}}");
        assertEquals(1, input.mouse.size());
        assertEquals(RemoteMouseEvent.Button.LEFT, input.mouse.get(0).getButton());
        assertEquals(65, input.keys.get(0).getKeyCode());

        service.handle("{\"id\":5,\"cmd\":\"viewOnly\",\"value\":true}");
        service.handle("{\"id\":6,\"cmd\":\"mouse\",\"payload\":{\"action\":\"MOVE\",\"xPercent\":0.1,\"yPercent\":0.1}}");
        service.handle("{\"id\":7,\"cmd\":\"system\",\"payload\":{\"actionType\":\"LOCK_SCREEN\"}}");
        assertEquals(1, input.mouse.size(), "view-only must suppress input");
        assertTrue(locks.isEmpty(), "view-only must suppress lock screen");

        service.handle("{\"id\":8,\"cmd\":\"viewOnly\",\"value\":false}");
        service.handle("{\"id\":9,\"cmd\":\"system\",\"payload\":{\"actionType\":\"LOCK_SCREEN\"}}");
        assertEquals(1, locks.size());
        service.handle("{\"id\":10,\"cmd\":\"stopSession\"}");
        service.shutdown();
    }

    @Test
    public void testMonitorSwitchEmitsMetadata() throws Exception {
        service.handle("{\"id\":1,\"cmd\":\"startSession\",\"monitor\":0}");
        service.handle("{\"id\":2,\"cmd\":\"quality\",\"payload\":{\"mode\":\"QUALITY\",\"jpegQuality\":0.95,\"targetFps\":25,\"selectedMonitor\":1}}");
        JsonNode meta = waitFor("metadata");
        assertNotNull(meta);
        assertEquals(1, meta.at("/payload/monitorIndex").asInt());
        service.shutdown();
    }

    @Test
    public void testListFilesAndUploadWithChecksum(@TempDir Path dir) throws Exception {
        Files.writeString(dir.resolve("existing.txt"), "x");
        service.handle(MAPPER.writeValueAsString(MAPPER.createObjectNode().put("id", 1).put("cmd", "listFiles").put("path", dir.toString())));
        JsonNode list = messages().get(0);
        assertEquals("existing.txt", list.at("/result/items/0/name").asText());

        FileTransferService fts = new FileTransferService();
        byte[] part1 = "hello ".getBytes(StandardCharsets.UTF_8);
        byte[] part2 = "world".getBytes(StandardCharsets.UTF_8);
        sendChunk(2, dir, 0, part1, fts.calculateSha256(part1));
        sendChunk(3, dir, 1, part2, "bad");
        sendChunk(4, dir, 1, part2, fts.calculateSha256(part2));

        List<JsonNode> msgs = messages();
        assertEquals("OK", msgs.get(1).at("/result/ack/status").asText());
        assertEquals("RETRY", msgs.get(2).at("/result/ack/status").asText());
        assertTrue(msgs.get(3).at("/result/complete").asBoolean());
        assertEquals("hello world", Files.readString(dir.resolve("greeting.txt")));
    }

    @Test
    public void testUnknownCommandReturnsError() throws Exception {
        service.handle("{\"id\":9,\"cmd\":\"bogus\"}");
        JsonNode resp = messages().get(0);
        assertFalse(resp.get("ok").asBoolean());
        assertTrue(resp.get("error").asText().contains("bogus"));
    }

    @Test
    public void testSplitTilesRespectsLimit() {
        List<ScreenTile> tiles = new ArrayList<>();
        for (int i = 0; i < 10; i++) tiles.add(new ScreenTile(0, 0, 128, 128, "JPEG", new byte[300_000]));
        List<List<ScreenTile>> groups = HelperService.splitTiles(tiles, HelperService.MAX_BATCH_BYTES);
        assertEquals(5, groups.size());
        assertEquals(10, groups.stream().mapToInt(List::size).sum());
    }

    private void sendChunk(int id, Path dir, int index, byte[] data, String sha) throws Exception {
        var payload = MAPPER.createObjectNode()
                .put("transferId", "t1").put("targetPath", dir.toString()).put("chunkIndex", index)
                .put("totalChunks", 2).put("data", Base64.getEncoder().encodeToString(data))
                .put("sha256", sha).put("fileName", "../greeting.txt");
        var msg = MAPPER.createObjectNode().put("id", id).put("cmd", "fileChunk");
        msg.set("payload", payload);
        service.handle(MAPPER.writeValueAsString(msg));
    }

    private JsonNode response(int id) throws Exception {
        for (JsonNode m : messages()) {
            if ("response".equals(m.get("type").asText()) && m.path("id").asInt() == id) return m;
        }
        return null;
    }

    private JsonNode waitFor(String type) throws Exception {
        for (int i = 0; i < 100; i++) {
            for (JsonNode m : messages()) {
                if (type.equals(m.get("type").asText())) return m;
            }
            Thread.sleep(30);
        }
        return null;
    }

    private List<JsonNode> messages() throws Exception {
        NativeMessagingChannel reader = new NativeMessagingChannel(new ByteArrayInputStream(out.toByteArray()), new ByteArrayOutputStream());
        List<JsonNode> list = new ArrayList<>();
        String m;
        while ((m = reader.read()) != null) list.add(MAPPER.readTree(m));
        return list;
    }

    static class FakeCapture implements ScreenCaptureService {
        private int monitor;
        private boolean dirty = true;

        @Override
        public ScreenMetadata getMetadata() { return new ScreenMetadata(640, 480, monitor, 2, 128, 128); }

        @Override
        public synchronized List<ScreenTile> captureDirtyTiles() {
            if (!dirty) return List.of();
            dirty = false;
            return List.of(new ScreenTile(0, 0, 128, 128, "JPEG", new byte[]{(byte) 0xFF, (byte) 0xD8}));
        }

        @Override
        public void setQuality(float jpegQuality) {}

        @Override
        public synchronized void setSelectedMonitor(int monitorIndex) { monitor = monitorIndex; dirty = true; }

        @Override
        public int getMonitorCount() { return 2; }

        @Override
        public void close() {}
    }

    static class FakeInput implements InputInjectionService {
        final List<RemoteMouseEvent> mouse = new CopyOnWriteArrayList<>();
        final List<RemoteKeyboardEvent> keys = new CopyOnWriteArrayList<>();
        boolean viewOnly;

        @Override
        public void handleMouseEvent(RemoteMouseEvent event) { if (!viewOnly) mouse.add(event); }

        @Override
        public void handleKeyboardEvent(RemoteKeyboardEvent event) { if (!viewOnly) keys.add(event); }

        @Override
        public void handleSystemAction(SystemAction action) {}

        @Override
        public void setViewOnly(boolean viewOnly) { this.viewOnly = viewOnly; }

        @Override
        public boolean isViewOnly() { return viewOnly; }

        @Override
        public void setScreenDimensions(int width, int height) {}
    }
}
