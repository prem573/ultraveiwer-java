package com.cleanroom.remotedesktop.nativehost;

import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

/**
 * Chrome/Edge native messaging framing: a 32-bit length in native (little-endian) byte order
 * followed by that many bytes of UTF-8 JSON.
 */
public class NativeMessagingChannel {
    /** Browsers reject messages from the host larger than 1 MB. */
    public static final int MAX_OUTGOING_BYTES = 1024 * 1024;
    /** Browsers send at most 64 MiB to the host. */
    public static final int MAX_INCOMING_BYTES = 64 * 1024 * 1024;

    private final InputStream in;
    private final OutputStream out;

    public NativeMessagingChannel(InputStream in, OutputStream out) {
        this.in = in;
        this.out = out;
    }

    /** Returns the next message, or null when the browser closed the pipe. */
    public String read() throws IOException {
        byte[] lengthBytes = in.readNBytes(4);
        if (lengthBytes.length == 0) {
            return null;
        }
        if (lengthBytes.length < 4) {
            throw new EOFException("Truncated native message length");
        }
        int length = ByteBuffer.wrap(lengthBytes).order(ByteOrder.LITTLE_ENDIAN).getInt();
        if (length < 0 || length > MAX_INCOMING_BYTES) {
            throw new IOException("Invalid native message length: " + length);
        }
        byte[] body = in.readNBytes(length);
        if (body.length < length) {
            throw new EOFException("Truncated native message body");
        }
        return new String(body, StandardCharsets.UTF_8);
    }

    public synchronized void write(String json) throws IOException {
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        if (body.length > MAX_OUTGOING_BYTES) {
            throw new IOException("Native message exceeds 1 MB: " + body.length + " bytes");
        }
        out.write(ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(body.length).array());
        out.write(body);
        out.flush();
    }
}
