package com.cleanroom.remotedesktop.nativehost;

import org.junit.jupiter.api.Test;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;

import static org.junit.jupiter.api.Assertions.*;

public class NativeMessagingChannelTest {

    @Test
    public void testRoundTripUsesLittleEndianLength() throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        new NativeMessagingChannel(new ByteArrayInputStream(new byte[0]), out).write("{\"a\":\"é\"}");
        byte[] bytes = out.toByteArray();
        assertEquals(10, bytes[0]);
        assertEquals(0, bytes[3]);

        NativeMessagingChannel reader = new NativeMessagingChannel(new ByteArrayInputStream(bytes), new ByteArrayOutputStream());
        assertEquals("{\"a\":\"é\"}", reader.read());
        assertNull(reader.read());
    }

    @Test
    public void testRejectsOversizedOutgoingMessage() {
        NativeMessagingChannel channel = new NativeMessagingChannel(new ByteArrayInputStream(new byte[0]), new ByteArrayOutputStream());
        String big = "x".repeat(NativeMessagingChannel.MAX_OUTGOING_BYTES + 1);
        assertThrows(IOException.class, () -> channel.write(big));
    }
}
