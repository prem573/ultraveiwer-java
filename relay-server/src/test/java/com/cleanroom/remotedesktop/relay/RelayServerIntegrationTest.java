package com.cleanroom.remotedesktop.relay;

import com.cleanroom.remotedesktop.protocol.Packet;
import com.cleanroom.remotedesktop.protocol.PacketType;
import com.cleanroom.remotedesktop.protocol.codec.PacketDecoder;
import com.cleanroom.remotedesktop.protocol.codec.PacketEncoder;
import com.cleanroom.remotedesktop.protocol.model.FeatureModels.ChatMessage;
import com.cleanroom.remotedesktop.protocol.model.JsonPayloadUtil;
import com.cleanroom.remotedesktop.protocol.model.SessionModels.ConnectPartnerReq;
import com.cleanroom.remotedesktop.protocol.model.SessionModels.RegisterHostReq;
import com.cleanroom.remotedesktop.protocol.model.SessionModels.RegisterHostResp;
import com.cleanroom.remotedesktop.security.SslContextFactory;
import io.netty.bootstrap.Bootstrap;
import io.netty.channel.*;
import io.netty.channel.nio.NioEventLoopGroup;
import io.netty.channel.socket.SocketChannel;
import io.netty.channel.socket.nio.NioSocketChannel;
import io.netty.handler.ssl.SslContext;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;

public class RelayServerIntegrationTest {
    private RelayServer relayServer;
    private EventLoopGroup clientGroup;
    private int relayPort;

    @BeforeEach
    public void setUp() throws Exception {
        relayServer = new RelayServer("127.0.0.1", 0, true);
        relayServer.start();
        relayPort = relayServer.getBoundPort();
        clientGroup = new NioEventLoopGroup();
    }

    @AfterEach
    public void tearDown() {
        if (clientGroup != null) {
            clientGroup.shutdownGracefully();
        }
        if (relayServer != null) {
            relayServer.stop();
        }
    }

    @Test
    public void testHostRegistrationAndRelayedCommunication() throws Exception {
        final SslContext clientSsl = SslContextFactory.createClientContext();
        final BlockingQueue<Packet> hostQueue = new LinkedBlockingQueue<>();
        final BlockingQueue<Packet> viewerQueue = new LinkedBlockingQueue<>();

        // 1. Connect Host
        Channel hostChannel = connectClient("127.0.0.1", relayPort, clientSsl, hostQueue);
        RegisterHostReq regReq = new RegisterHostReq("111222333");
        hostChannel.writeAndFlush(Packet.create(PacketType.REGISTER_HOST_REQ, JsonPayloadUtil.serialize(regReq)));

        Packet hostRespPacket = hostQueue.poll(5, TimeUnit.SECONDS);
        assertNotNull(hostRespPacket, "Host should receive register response");
        assertEquals(PacketType.REGISTER_HOST_RESP, hostRespPacket.getPacketType());
        RegisterHostResp regResp = JsonPayloadUtil.deserialize(hostRespPacket.getPayload(), RegisterHostResp.class);
        assertTrue(regResp.isSuccess());
        String hostId = regResp.getHostId();
        assertNotNull(hostId);

        // 2. Connect Viewer
        Channel viewerChannel = connectClient("127.0.0.1", relayPort, clientSsl, viewerQueue);
        ConnectPartnerReq connReq = new ConnectPartnerReq(hostId);
        viewerChannel.writeAndFlush(Packet.create(PacketType.CONNECT_PARTNER_REQ, JsonPayloadUtil.serialize(connReq)));

        // 3. Host should receive CONNECT_PARTNER_REQ
        Packet incomingReq = hostQueue.poll(5, TimeUnit.SECONDS);
        assertNotNull(incomingReq, "Host should receive forwarded connect request");
        assertEquals(PacketType.CONNECT_PARTNER_REQ, incomingReq.getPacketType());

        // 4. Test Relaying chat message from Host to Viewer
        ChatMessage msg = new ChatMessage("host", "Host Operator", "Relay connection established!", System.currentTimeMillis());
        hostChannel.writeAndFlush(Packet.create(PacketType.CHAT_MESSAGE, JsonPayloadUtil.serialize(msg)));

        Packet relayedPacket = viewerQueue.poll(5, TimeUnit.SECONDS);
        assertNotNull(relayedPacket, "Viewer should receive relayed chat packet");
        assertEquals(PacketType.CHAT_MESSAGE, relayedPacket.getPacketType());
        ChatMessage receivedMsg = JsonPayloadUtil.deserialize(relayedPacket.getPayload(), ChatMessage.class);
        assertEquals("Relay connection established!", receivedMsg.getText());

        hostChannel.close();
        viewerChannel.close();
    }

    @Test
    public void testWebSocketHostRelaysToTlsViewer() throws Exception {
        BlockingQueue<Packet> wsQueue = new LinkedBlockingQueue<>();
        WebSocket ws = HttpClient.newHttpClient().newWebSocketBuilder()
                .buildAsync(URI.create("ws://127.0.0.1:" + relayPort + ProtocolDetectorHandler.WEBSOCKET_PATH), new WebSocket.Listener() {
                    @Override
                    public CompletionStage<?> onBinary(WebSocket webSocket, ByteBuffer data, boolean last) {
                        byte[] bytes = new byte[data.remaining()];
                        data.get(bytes);
                        io.netty.channel.embedded.EmbeddedChannel decoder = new io.netty.channel.embedded.EmbeddedChannel(new PacketDecoder());
                        decoder.writeInbound(io.netty.buffer.Unpooled.wrappedBuffer(bytes));
                        Packet p = decoder.readInbound();
                        if (p != null) wsQueue.offer(p);
                        webSocket.request(1);
                        return null;
                    }
                }).get(5, TimeUnit.SECONDS);

        sendWs(ws, Packet.create(PacketType.REGISTER_HOST_REQ, JsonPayloadUtil.serialize(new RegisterHostReq("444555666"))));
        Packet regPacket = wsQueue.poll(5, TimeUnit.SECONDS);
        assertNotNull(regPacket, "WebSocket host should receive register response");
        RegisterHostResp regResp = JsonPayloadUtil.deserialize(regPacket.getPayload(), RegisterHostResp.class);
        assertEquals("444555666", regResp.getHostId());

        BlockingQueue<Packet> viewerQueue = new LinkedBlockingQueue<>();
        Channel viewer = connectClient("127.0.0.1", relayPort, SslContextFactory.createClientContext(), viewerQueue);
        viewer.writeAndFlush(Packet.create(PacketType.REGISTER_HOST_REQ, JsonPayloadUtil.serialize(new RegisterHostReq("777888999"))));
        assertNotNull(viewerQueue.poll(5, TimeUnit.SECONDS), "TLS viewer should be registered");
        ConnectPartnerReq spoofed = new ConnectPartnerReq("444 555 666");
        spoofed.setViewerId("111111111");
        viewer.writeAndFlush(Packet.create(PacketType.CONNECT_PARTNER_REQ, JsonPayloadUtil.serialize(spoofed)));
        Packet forwarded = wsQueue.poll(5, TimeUnit.SECONDS);
        assertNotNull(forwarded);
        assertEquals(PacketType.CONNECT_PARTNER_REQ, forwarded.getPacketType());
        ConnectPartnerReq stamped = JsonPayloadUtil.deserialize(forwarded.getPayload(), ConnectPartnerReq.class);
        assertEquals("777888999", stamped.getViewerId(), "Relay should replace the claimed ID with the registered one");
        assertTrue(stamped.isViewerIdVerified());

        sendWs(ws, Packet.create(PacketType.CHAT_MESSAGE, JsonPayloadUtil.serialize(
                new ChatMessage("444555666", "Host", "hello from browser", System.currentTimeMillis()))));
        Packet chat = viewerQueue.poll(5, TimeUnit.SECONDS);
        assertNotNull(chat, "TLS viewer should receive chat from WebSocket host");
        assertEquals("hello from browser", JsonPayloadUtil.deserialize(chat.getPayload(), ChatMessage.class).getText());

        viewer.writeAndFlush(Packet.create(PacketType.CHAT_MESSAGE, JsonPayloadUtil.serialize(
                new ChatMessage("viewer", "Viewer", "hello from java", System.currentTimeMillis()))));
        Packet reply = wsQueue.poll(5, TimeUnit.SECONDS);
        assertNotNull(reply, "WebSocket host should receive chat from TLS viewer");
        assertEquals("hello from java", JsonPayloadUtil.deserialize(reply.getPayload(), ChatMessage.class).getText());

        String bigText = "x".repeat(200_000);
        sendWsFragmented(ws, Packet.create(PacketType.CHAT_MESSAGE, JsonPayloadUtil.serialize(
                new ChatMessage("444555666", "Host", bigText, System.currentTimeMillis()))), 3);
        Packet fragmented = viewerQueue.poll(5, TimeUnit.SECONDS);
        assertNotNull(fragmented, "TLS viewer should receive a packet sent as WebSocket continuation frames");
        assertEquals(bigText, JsonPayloadUtil.deserialize(fragmented.getPayload(), ChatMessage.class).getText());

        sendWs(ws, Packet.create(PacketType.CHAT_MESSAGE, JsonPayloadUtil.serialize(
                new ChatMessage("444555666", "Host", "after fragments", System.currentTimeMillis()))));
        Packet after = viewerQueue.poll(5, TimeUnit.SECONDS);
        assertNotNull(after, "Stream should stay aligned after a fragmented message");
        assertEquals("after fragments", JsonPayloadUtil.deserialize(after.getPayload(), ChatMessage.class).getText());

        ws.sendClose(WebSocket.NORMAL_CLOSURE, "done").join();
        viewer.close();
    }

    private static void sendWsFragmented(WebSocket ws, Packet packet, int parts) {
        byte[] bytes = encode(packet);
        int step = (bytes.length + parts - 1) / parts;
        for (int off = 0; off < bytes.length; off += step) {
            int len = Math.min(step, bytes.length - off);
            ws.sendBinary(ByteBuffer.wrap(bytes, off, len), off + len >= bytes.length).join();
        }
    }

    private static byte[] encode(Packet packet) {
        io.netty.channel.embedded.EmbeddedChannel encoder = new io.netty.channel.embedded.EmbeddedChannel(new PacketEncoder());
        encoder.writeOutbound(packet);
        io.netty.buffer.ByteBuf buf = encoder.readOutbound();
        byte[] bytes = new byte[buf.readableBytes()];
        buf.readBytes(bytes);
        buf.release();
        return bytes;
    }

    private static void sendWs(WebSocket ws, Packet packet) {
        ws.sendBinary(ByteBuffer.wrap(encode(packet)), true).join();
    }

    private Channel connectClient(String host, int port, SslContext sslContext, BlockingQueue<Packet> queue) throws Exception {
        Bootstrap b = new Bootstrap();
        b.group(clientGroup)
                .channel(NioSocketChannel.class)
                .handler(new ChannelInitializer<SocketChannel>() {
                    @Override
                    protected void initChannel(SocketChannel ch) {
                        ch.pipeline().addLast("ssl", sslContext.newHandler(ch.alloc(), host, port));
                        ch.pipeline().addLast("decoder", new PacketDecoder());
                        ch.pipeline().addLast("encoder", new PacketEncoder());
                        ch.pipeline().addLast("handler", new SimpleChannelInboundHandler<Packet>() {
                            @Override
                            protected void channelRead0(ChannelHandlerContext ctx, Packet msg) {
                                queue.offer(msg);
                            }
                        });
                    }
                });
        return b.connect(host, port).sync().channel();
    }
}

