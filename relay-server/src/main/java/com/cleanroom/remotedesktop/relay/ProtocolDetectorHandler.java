package com.cleanroom.remotedesktop.relay;

import com.cleanroom.remotedesktop.protocol.codec.PacketDecoder;
import com.cleanroom.remotedesktop.protocol.codec.PacketEncoder;
import io.netty.buffer.ByteBuf;
import io.netty.channel.ChannelHandlerContext;
import io.netty.channel.ChannelPipeline;
import io.netty.handler.codec.ByteToMessageDecoder;
import io.netty.handler.codec.http.HttpObjectAggregator;
import io.netty.handler.codec.http.HttpServerCodec;
import io.netty.handler.codec.http.websocketx.WebSocketFrameAggregator;
import io.netty.handler.codec.http.websocketx.WebSocketServerProtocolHandler;
import io.netty.handler.ssl.SslContext;
import io.netty.handler.ssl.SslHandler;

import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * Serves native TLS clients and browser WebSocket clients on the same port by
 * sniffing the first bytes of each connection:
 * TLS handshake -> TLS (then sniff again inside the tunnel), "GET " -> WebSocket,
 * anything else -> raw packet framing (only when TLS is disabled or already inside TLS).
 */
public class ProtocolDetectorHandler extends ByteToMessageDecoder {
    public static final String WEBSOCKET_PATH = "/relay";
    private static final int MAX_FRAME_BYTES = 32 * 1024 * 1024;

    private final SslContext sslContext;
    private final RelaySessionManager sessionManager;
    private final boolean secured;

    public ProtocolDetectorHandler(SslContext sslContext, RelaySessionManager sessionManager) {
        this(sslContext, sessionManager, false);
    }

    private ProtocolDetectorHandler(SslContext sslContext, RelaySessionManager sessionManager, boolean secured) {
        this.sslContext = sslContext;
        this.sessionManager = sessionManager;
        this.secured = secured;
    }

    @Override
    protected void decode(ChannelHandlerContext ctx, ByteBuf in, List<Object> out) {
        if (in.readableBytes() < 5) {
            return;
        }
        ChannelPipeline p = ctx.pipeline();

        if (!secured && sslContext != null && SslHandler.isEncrypted(in)) {
            p.addAfter(ctx.name(), "ssl", sslContext.newHandler(ctx.alloc()));
            p.addAfter("ssl", "detector-tls", new ProtocolDetectorHandler(sslContext, sessionManager, true));
            p.remove(this);
            return;
        }

        if (isHttpGet(in)) {
            p.addLast("http", new HttpServerCodec());
            p.addLast("http-aggregator", new HttpObjectAggregator(65536));
            p.addLast("ws", new WebSocketServerProtocolHandler(WEBSOCKET_PATH, null, true, MAX_FRAME_BYTES));
            // Browsers split large messages into continuation frames; rebuild one message per packet.
            p.addLast("ws-aggregator", new WebSocketFrameAggregator(MAX_FRAME_BYTES));
            p.addLast("ws-frames", new WebSocketPacketFrameCodec());
            addPacketHandlers(p);
            p.remove(this);
            return;
        }

        if (sslContext != null && !secured) {
            // Native clients must use TLS when the relay runs with TLS enabled.
            in.skipBytes(in.readableBytes());
            ctx.close();
            return;
        }

        addPacketHandlers(p);
        p.remove(this);
    }

    private void addPacketHandlers(ChannelPipeline p) {
        p.addLast("decoder", new PacketDecoder(MAX_FRAME_BYTES));
        p.addLast("encoder", new PacketEncoder());
        p.addLast("handler", new RelayServerHandler(sessionManager));
    }

    private static boolean isHttpGet(ByteBuf in) {
        int i = in.readerIndex();
        return in.getCharSequence(i, 4, StandardCharsets.US_ASCII).toString().equals("GET ");
    }
}
