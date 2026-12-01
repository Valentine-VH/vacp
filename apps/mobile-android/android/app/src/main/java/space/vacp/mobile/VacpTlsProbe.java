package space.vacp.mobile;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.net.URISyntaxException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Arrays;
import java.util.Collections;
import java.util.Locale;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLException;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;
import org.java_websocket.client.WebSocketClient;
import org.java_websocket.drafts.Draft_6455;
import org.java_websocket.handshake.ServerHandshake;

final class VacpTlsProbe {
    private static final String PATH = "/api/v1/mobile/secure";
    private static final int CONNECT_MS = 5000;
    private static final int DEADLINE_MS = 12000;
    private static final int FRAME_LIMIT = 128 * 1024;
    private static final int HTTP_LIMIT = 4096;
    private static final ScheduledExecutorService DEADLINES = Executors.newSingleThreadScheduledExecutor(task -> {
        Thread thread = new Thread(task, "vacp-probe-deadline");
        thread.setDaemon(true);
        return thread;
    });

    static class ProbeException extends Exception {
        final String code;

        ProbeException(String code) {
            super(code);
            this.code = code;
        }
    }

    private VacpTlsProbe() {}

    static int probe(String address, String fingerprint) throws ProbeException {
        URI outer = probeAddress(address);
        byte[] pin = parseFingerprint(fingerprint);
        AtomicBoolean expired = new AtomicBoolean();
        try (Socket tlsSide = new Socket(); Socket relaySide = pairLoopback(tlsSide);
             Socket remote = new Socket()) {
            // This raw socket is the explicit cleartext exception. It sends only the
            // WebSocket Upgrade and TLS records. WebView and normal HTTP stay blocked.
            Carrier carrier = new Carrier(outer, relaySide, remote);
            var deadline = DEADLINES.schedule(() -> {
                expired.set(true);
                close(remote);
                close(relaySide);
                close(tlsSide);
            }, DEADLINE_MS, TimeUnit.MILLISECONDS);
            try {
                if (!carrier.connectBlocking(CONNECT_MS, TimeUnit.MILLISECONDS)) {
                    throw new ProbeException("CONNECTION_FAILED");
                }
                Thread upload = new Thread(carrier::upload, "vacp-probe-upload");
                upload.setDaemon(true);
                upload.start();
                return readyStatus(tlsSide, outer, pin);
            } finally {
                deadline.cancel(false);
                close(remote);
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new ProbeException("CONNECTION_FAILED");
        } catch (SocketTimeoutException error) {
            throw new ProbeException("TIMEOUT");
        } catch (SSLException error) {
            throw new ProbeException(expired.get() ? "TIMEOUT" : "CERTIFICATE_REJECTED");
        } catch (IOException | GeneralSecurityException error) {
            throw new ProbeException(expired.get() ? "TIMEOUT" : "CONNECTION_FAILED");
        }
    }

    static URI probeAddress(String address) throws ProbeException {
        if (address == null || address.length() > 512) throw new ProbeException("INVALID_ADDRESS");
        try {
            URI uri = new URI(address.trim());
            String path = uri.getRawPath();
            int port = uri.getPort();
            if (!"http".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getRawUserInfo() != null
                || uri.getRawQuery() != null || uri.getRawFragment() != null || port == 0 || port > 65535
                || !(path.isEmpty() || "/".equals(path))) throw new ProbeException("INVALID_ADDRESS");
            return new URI("ws", null, uri.getHost(), port, PATH, null, null);
        } catch (URISyntaxException error) {
            throw new ProbeException("INVALID_ADDRESS");
        }
    }

    static byte[] parseFingerprint(String fingerprint) throws ProbeException {
        if (fingerprint == null || fingerprint.length() > 128) throw new ProbeException("INVALID_FINGERPRINT");
        String clean = fingerprint.replaceAll("[:\\s]", "");
        if (!clean.matches("[0-9a-fA-F]{64}")) throw new ProbeException("INVALID_FINGERPRINT");
        byte[] bytes = new byte[32];
        for (int i = 0; i < bytes.length; i++) {
            bytes[i] = (byte) Integer.parseInt(clean.substring(i * 2, i * 2 + 2), 16);
        }
        return bytes;
    }

    static Socket pairLoopback(Socket tlsSide) throws IOException {
        InetAddress local = InetAddress.getByAddress(new byte[] {127, 0, 0, 1});
        try (ServerSocket listener = new ServerSocket(0, 1, local)) {
            listener.setSoTimeout(CONNECT_MS);
            tlsSide.connect(listener.getLocalSocketAddress(), CONNECT_MS);
            Socket relay = listener.accept();
            if (relay.getPort() != tlsSide.getLocalPort() || !local.equals(relay.getInetAddress())) {
                close(relay);
                throw new IOException("Unexpected local relay peer");
            }
            return relay;
        }
    }

    private static int readyStatus(Socket tlsSide, URI origin, byte[] pin)
        throws GeneralSecurityException, IOException, ProbeException {
        SSLContext context = SSLContext.getInstance("TLSv1.3");
        context.init(null, new TrustManager[] {new PinnedServer(pin)}, null);
        int port = origin.getPort() < 0 ? 80 : origin.getPort();
        try (SSLSocket tls = (SSLSocket) context.getSocketFactory().createSocket(tlsSide, origin.getHost(), port, true)) {
            tls.setSoTimeout(CONNECT_MS);
            SSLParameters parameters = tls.getSSLParameters();
            parameters.setProtocols(new String[] {"TLSv1.3"});
            tls.setSSLParameters(parameters);
            tls.startHandshake();

            String request = "GET /health/ready HTTP/1.1\r\nHost: " + origin.getRawAuthority()
                + "\r\nConnection: close\r\n\r\n";
            tls.getOutputStream().write(request.getBytes(StandardCharsets.US_ASCII));
            tls.getOutputStream().flush();
            return readReadyResponse(new DataInputStream(new BufferedInputStream(tls.getInputStream())));
        }
    }

    private static int readReadyResponse(DataInputStream input) throws IOException, ProbeException {
        String line = readLine(input, HTTP_LIMIT);
        int remaining = HTTP_LIMIT - line.length() - 2;
        int status = line.startsWith("HTTP/1.1 200 ") ? 200 : line.startsWith("HTTP/1.1 503 ") ? 503 : 0;
        if (status == 0) throw new ProbeException("INVALID_RESPONSE");
        int length = -1;
        boolean json = false;
        while (!(line = readLine(input, remaining)).isEmpty()) {
            remaining -= line.length() + 2;
            String lower = line.toLowerCase(Locale.ROOT);
            if (lower.startsWith("content-type:")) json = lower.substring(13).trim().equals("application/json");
            if (lower.startsWith("content-length:")) {
                try {
                    length = Integer.parseInt(lower.substring(15).trim());
                } catch (NumberFormatException error) {
                    throw new ProbeException("INVALID_RESPONSE");
                }
            }
        }
        if (!json || length <= 0 || length > 128) throw new ProbeException("INVALID_RESPONSE");
        byte[] bytes = new byte[length];
        input.readFully(bytes);
        String expected = status == 200 ? "{\"status\":\"ok\"}" : "{\"status\":\"unavailable\"}";
        if (!expected.equals(new String(bytes, StandardCharsets.UTF_8))) throw new ProbeException("INVALID_RESPONSE");
        return status;
    }

    private static String readLine(DataInputStream input, int limit) throws IOException, ProbeException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        for (int index = 0; index < limit; index++) {
            int value = input.read();
            if (value < 0) break;
            if (value == '\r' && input.read() == '\n') return new String(bytes.toByteArray(), StandardCharsets.US_ASCII);
            if (value < 32 || value > 126) break;
            bytes.write(value);
        }
        throw new ProbeException("INVALID_RESPONSE");
    }

    static void close(Socket socket) {
        try { socket.close(); } catch (IOException ignored) {}
    }

    static class Carrier extends WebSocketClient {
        private final Socket relay;
        private final Socket remote;

        Carrier(URI origin, Socket relay, Socket remote) {
            super(origin, new Draft_6455(Collections.emptyList(), FRAME_LIMIT), Collections.emptyMap(), CONNECT_MS);
            this.relay = relay;
            this.remote = remote;
            setSocket(remote);
        }

        void upload() {
            try {
                byte[] buffer = new byte[16 * 1024];
                int length;
                while ((length = relay.getInputStream().read(buffer)) >= 0) {
                    if (length > 0) send(Arrays.copyOf(buffer, length));
                }
            } catch (IOException | org.java_websocket.exceptions.WebsocketNotConnectedException | IllegalStateException ignored) {
                // A peer may close between reading a TLS record and sending its WS frame.
            } finally {
                closeRelay();
            }
        }

        @Override public void onOpen(ServerHandshake response) {}
        @Override public void onMessage(String text) { closeRelay(); }
        @Override public void onMessage(ByteBuffer bytes) {
            if (!isOpen() || bytes.remaining() > FRAME_LIMIT) {
                closeRelay();
                return;
            }
            byte[] payload = new byte[bytes.remaining()];
            bytes.get(payload);
            try {
                relay.getOutputStream().write(payload);
            } catch (IOException error) {
                closeRelay();
            }
        }
        @Override public void onClose(int code, String reason, boolean remotePeer) {
            try { relay.shutdownOutput(); } catch (IOException ignored) {}
        }
        @Override public void onError(Exception error) { closeRelay(); }

        private void closeRelay() {
            VacpTlsProbe.close(relay);
            VacpTlsProbe.close(remote);
        }
    }

    static class PinnedServer implements X509TrustManager {
        private final byte[] expected;

        PinnedServer(byte[] expected) { this.expected = expected; }
        @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        @Override public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
            throw new CertificateException("Client certificate verification not supported");
        }
        @Override public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
            if (chain == null || chain.length == 0) throw new CertificateException("Missing leaf certificate");
            chain[0].checkValidity();
            try {
                byte[] actual = MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                if (!MessageDigest.isEqual(expected, actual)) throw new CertificateException("Fingerprint mismatch");
            } catch (GeneralSecurityException error) {
                throw new CertificateException("Unable to verify pinned certificate", error);
            }
        }
    }
}
