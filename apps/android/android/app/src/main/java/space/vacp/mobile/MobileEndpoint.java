package space.vacp.mobile;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.*;
import org.json.JSONObject;

/** HTTPS client shared by system TLS, pinned HTTPS and the pinned TLS-over-WebSocket carrier. */
final class MobileEndpoint {
    private static final int LIMIT = 8 * 1024 * 1024;
    private final URI service;
    private final String httpsOrigin;
    private final SSLSocketFactory factory;
    final String identity;
    final boolean tunneled;

    String authorizationPage(String challenge) {
        return service.getScheme()+"://"+service.getRawAuthority()+"/#authorize?request=android:"+challenge;
    }

    MobileEndpoint(String origin, String fingerprint) throws Exception {
        service = new URI(origin);
        String scheme = service.getScheme();
        tunneled = "http".equals(scheme);
        if ((!tunneled && !"https".equals(scheme)) || service.getHost() == null || service.getUserInfo() != null ||
            service.getRawQuery() != null || service.getFragment() != null || service.getPort() == 0 || service.getPort() > 65535 ||
            !("".equals(service.getRawPath()) || "/".equals(service.getRawPath()))) throw new IOException("服务地址无效");
        String pin = fingerprint == null ? "" : fingerprint.replaceAll("[:\\s]", "").toLowerCase(java.util.Locale.ROOT);
        if (tunneled && pin.isEmpty()) throw new IOException("HTTP 入口需要证书指纹");
        identity = scheme + "://" + service.getRawAuthority() + "/" + pin;
        int port = service.getPort() > 0 ? service.getPort() : tunneled ? 80 : 443;
        httpsOrigin = new URI("https",null,service.getHost(),port,null,null,null).toString();
        if (pin.isEmpty()) { factory = null; return; }
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(null,new TrustManager[]{new VacpTlsProbe.PinnedServer(VacpTlsProbe.parseFingerprint(pin))},null);
        factory = tunneled ? new TunnelFactory(tls.getSocketFactory(), VacpTlsProbe.probeAddress(origin)) : tls.getSocketFactory();
    }

    HttpsURLConnection open(String path, String method, String bearer, boolean stream) throws IOException {
        if (!path.startsWith("/api/v1/mobile/") && !path.equals("/health/ready")) throw new IOException("移动端操作无效");
        if (path.contains("#") || path.contains("\\") || path.contains("\r") || path.contains("\n") || path.contains("..")) throw new IOException("无效路径");
        HttpsURLConnection connection = (HttpsURLConnection) new URL(httpsOrigin + path).openConnection(Proxy.NO_PROXY);
        if (factory != null) connection.setSSLSocketFactory(factory);
        // The WS pairing binds a specific certificate to this origin, including private services without public DNS.
        if (tunneled) connection.setHostnameVerifier((name, session) -> name.equalsIgnoreCase(service.getHost()));
        connection.setRequestMethod(method);
        connection.setUseCaches(false);
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(8000);
        connection.setReadTimeout(stream ? 20000 : 45000);
        connection.setRequestProperty("Accept", stream ? "text/event-stream" : "application/json, application/octet-stream");
        connection.setRequestProperty("Connection","close");
        if (bearer != null) connection.setRequestProperty("Authorization", "Bearer " + bearer);
        return connection;
    }

    static void body(HttpURLConnection connection, JSONObject json) throws IOException {
        if (json == null) return;
        byte[] bytes = json.toString().getBytes(StandardCharsets.UTF_8);
        if (bytes.length > LIMIT) throw new IOException("请求内容过大");
        connection.setDoOutput(true);
        connection.setFixedLengthStreamingMode(bytes.length);
        connection.setRequestProperty("Content-Type","application/json");
        try (OutputStream output = connection.getOutputStream()) { output.write(bytes); }
    }
    static byte[] bytes(InputStream input) throws IOException {
        if (input == null) return new byte[0];
        try (input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16384];
            int count;
            while ((count=input.read(buffer)) != -1) {
                if (output.size()+count > LIMIT) throw new IOException("响应内容过大");
                output.write(buffer,0,count);
            }
            return output.toByteArray();
        }
    }
    static class Failure extends IOException {
        final int status;
        Failure(int status, String message) { super(message); this.status = status; }
    }
    static void check(HttpURLConnection connection) throws IOException {
        int status = connection.getResponseCode();
        if (status >= 200 && status < 300) return;
        String detail = "请求失败 (" + status + ")";
        byte[] error = bytes(connection.getErrorStream());
        try { detail = new JSONObject(new String(error,StandardCharsets.UTF_8)).optString("message",detail); }
        catch (org.json.JSONException ignored) {}
        throw new Failure(status,detail);
    }

    private static class TunnelFactory extends SSLSocketFactory {
        final SSLSocketFactory tls;
        final URI outer;
        TunnelFactory(SSLSocketFactory tls, URI outer) { this.tls=tls; this.outer=outer; }
        public String[] getDefaultCipherSuites() { return tls.getDefaultCipherSuites(); }
        public String[] getSupportedCipherSuites() { return tls.getSupportedCipherSuites(); }
        public Socket createSocket(Socket remote,String host,int port,boolean close) throws IOException {
            Socket local = new Socket();
            Socket relay = null;
            try {
                relay = VacpTlsProbe.pairLoopback(local);
                var carrier = new VacpTlsProbe.Carrier(outer,relay,remote);
                if (!carrier.connectBlocking(8,TimeUnit.SECONDS)) throw new IOException("WebSocket 握手失败");
                Thread pump = new Thread(carrier::upload,"vacp-mobile-tls");
                pump.setDaemon(true);
                pump.start();
                SSLSocket encrypted = (SSLSocket)tls.createSocket(local,host,port,true);
                encrypted.setEnabledProtocols(new String[]{"TLSv1.3"});
                encrypted.setSoTimeout(8000);
                return encrypted;
            } catch (InterruptedException error) {
                VacpTlsProbe.close(local);
                if (relay!=null) VacpTlsProbe.close(relay);
                VacpTlsProbe.close(remote);
                Thread.currentThread().interrupt();
                throw new IOException("连接已取消",error);
            } catch (IOException | RuntimeException error) {
                VacpTlsProbe.close(local);
                if (relay!=null) VacpTlsProbe.close(relay);
                VacpTlsProbe.close(remote);
                throw error;
            }
        }
        public Socket createSocket(String host,int port) throws IOException { return createSocket(new Socket(host,port),host,port,true); }
        public Socket createSocket(InetAddress host,int port) throws IOException { return createSocket(host.getHostAddress(),port); }
        public Socket createSocket(String host,int port,InetAddress local,int localPort) throws IOException { return createSocket(new Socket(host,port,local,localPort),host,port,true); }
        public Socket createSocket(InetAddress host,int port,InetAddress local,int localPort) throws IOException { return createSocket(host.getHostAddress(),port,local,localPort); }
    }
}
