package com.cleanroom.remotedesktop.nativehost;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.util.List;
import java.util.Locale;

/** Locks the workstation using the platform's own command. */
public class SystemActionExecutor {
    private static final Logger log = LoggerFactory.getLogger(SystemActionExecutor.class);

    public boolean lockScreen() {
        for (List<String> command : lockCommands(System.getProperty("os.name", ""))) {
            try {
                Process p = new ProcessBuilder(command).redirectErrorStream(true)
                        .redirectOutput(ProcessBuilder.Redirect.DISCARD).start();
                if (p.waitFor() == 0) {
                    log.info("Screen locked via {}", command.get(0));
                    return true;
                }
            } catch (Exception e) {
                log.debug("Lock command {} failed: {}", command, e.getMessage());
            }
        }
        log.warn("No lock-screen command succeeded on this platform");
        return false;
    }

    static List<List<String>> lockCommands(String osName) {
        String os = osName.toLowerCase(Locale.ROOT);
        if (os.contains("win")) {
            return List.of(List.of("rundll32.exe", "user32.dll,LockWorkStation"));
        }
        if (os.contains("mac")) {
            return List.of(
                    List.of("osascript", "-e",
                            "tell application \"System Events\" to keystroke \"q\" using {control down, command down}"),
                    List.of("pmset", "displaysleepnow"));
        }
        return List.of(
                List.of("loginctl", "lock-session"),
                List.of("xdg-screensaver", "lock"),
                List.of("gnome-screensaver-command", "-l"),
                List.of("dm-tool", "lock"),
                List.of("xflock4"));
    }
}
