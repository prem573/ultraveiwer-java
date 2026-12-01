package com.cleanroom.remotedesktop.nativehost;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;

/**
 * Entry point launched by the browser via native messaging. stdout carries the protocol,
 * so it is captured before anything else and System.out is pointed at stderr for logging.
 */
public final class NativeHostMain {
    private NativeHostMain() {}

    public static void main(String[] args) throws Exception {
        BufferedOutputStream protocolOut = new BufferedOutputStream(new FileOutputStream(FileDescriptor.out));
        System.setOut(System.err);

        NativeMessagingChannel channel = new NativeMessagingChannel(
                new BufferedInputStream(new FileInputStream(FileDescriptor.in)), protocolOut);
        HelperService service = HelperService.createDefault(channel);
        service.run();
        System.exit(0);
    }
}
