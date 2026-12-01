package space.vacp.mobile;

import android.os.Build;
import java.io.*;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import android.util.Base64;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;

final class MobileSession {
    final MobileEndpoint endpoint;
    final String contextId=UUID.randomUUID().toString();
    private final MobileVault vault;
    private final Set<HttpURLConnection> calls=ConcurrentHashMap.newKeySet();
    private volatile boolean closed;
    private volatile boolean suspended;
    private volatile String access;
    MobileSession(MobileEndpoint endpoint,MobileVault vault) { this.endpoint=endpoint; this.vault=vault; }
    HttpsURLConnection open(String path,String method,String token,boolean stream) throws IOException {
        HttpsURLConnection connection=endpoint.open(path,method,token,stream);
        calls.add(connection);
        if (closed || suspended) { release(connection); throw new IOException("服务已切换"); }
        return connection;
    }
    void release(HttpURLConnection connection) { calls.remove(connection); connection.disconnect(); }
    void suspend(java.util.concurrent.Executor worker) {
        suspended=true;
        HttpURLConnection[] pending=calls.toArray(new HttpURLConnection[0]);
        worker.execute(()->{for(HttpURLConnection c:pending)release(c);});
    }
    void resume() { suspended=false; }
    void close() {
        closed=true;
        for (HttpURLConnection c : calls) release(c);
    }
    static JSONObject object(String key,String value) throws JSONException {return new JSONObject().put(key,value);}
    Object json(String path,String method,String token,JSONObject body) throws Exception {
        HttpURLConnection c=open(path,method,token,false);
        try {
            MobileEndpoint.body(c,body);
            MobileEndpoint.check(c);
            if (c.getResponseCode()==204) return JSONObject.NULL;
            return new JSONTokener(new String(MobileEndpoint.bytes(c.getInputStream()),StandardCharsets.UTF_8)).nextValue();
        } finally {release(c);}
    }
    private void save(JSONObject grant) throws Exception {
        if (closed) throw new IOException("服务已切换");
        JSONObject user=grant.optJSONObject("user");
        String account=user==null ? vault.account(endpoint.identity) : user.getString("id");
        if (account==null) throw new IOException("请重新登录");
        vault.save(endpoint.identity,account,grant.getString("refresh"));
        access=grant.getString("access");
    }
    synchronized String accountId() { return vault.account(endpoint.identity); }
    synchronized JSONObject login(String email,String password) throws Exception {
        return finishLogin(object("email",email).put("password",password));
    }
    private String proofSlot() {return "authorization/"+endpoint.identity;}
    private String verifier(boolean create) throws Exception {
        String saved=vault.read(proofSlot());
        if (saved!=null) {
            JSONObject pending=new JSONObject(saved);
            if (pending.getLong("expires")>System.currentTimeMillis()) return pending.getString("verifier");
        }
        if (!create) throw new IOException("授权请求已过期，请重新打开授权页。");
        byte[] bytes=new byte[32];
        new SecureRandom().nextBytes(bytes);
        String value=Base64.encodeToString(bytes,Base64.URL_SAFE|Base64.NO_PADDING|Base64.NO_WRAP);
        vault.save(proofSlot(),"pending",object("verifier",value).put("expires",System.currentTimeMillis()+30*60_000L).toString());
        return value;
    }
    private static String challenge(String verifier) throws Exception {
        byte[] digest=MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII));
        StringBuilder hex=new StringBuilder(64);
        for (byte b:digest) hex.append(Character.forDigit((b & 255) >>> 4,16)).append(Character.forDigit(b & 15,16));
        return hex.toString();
    }
    synchronized String authorizationRequest() throws Exception {return challenge(verifier(true));}
    synchronized JSONObject loginWithCode(String code,String expected) throws Exception {
        String value=verifier(false);
        if (!challenge(value).equals(expected)) throw new IOException("授权请求已变更，请重新打开授权页。");
        return finishLogin(object("code",code).put("verifier",value));
    }
    private JSONObject finishLogin(JSONObject body) throws Exception {
        body.put("device",Build.MANUFACTURER+" "+Build.MODEL);
        JSONObject grant=(JSONObject)json("/api/v1/mobile/auth/login","POST",null,body);
        save(grant);
        vault.clear(proofSlot());
        return grant.getJSONObject("user");
    }
    synchronized String token(String rejected) throws Exception {
        if (access!=null && !access.equals(rejected)) return access;
        String refresh=vault.read(endpoint.identity);
        if (refresh==null) throw new MobileEndpoint.Failure(401,"请登录 VACP");
        try {
            save((JSONObject)json("/api/v1/mobile/auth/refresh","POST",null,object("refresh",refresh)));
        } catch (MobileEndpoint.Failure failure) {
            if (failure.status==401) {access=null; vault.clear(endpoint.identity);}
            throw failure;
        }
        return access;
    }
    synchronized void logout() throws Exception {
        String refresh=vault.read(endpoint.identity);
        try {
            if (refresh!=null) json("/api/v1/mobile/auth/logout","POST",null,object("refresh",refresh));
        } finally {access=null; vault.clear(endpoint.identity); vault.clear(proofSlot());}
    }
    interface Authorized<T> {T run(String token) throws Exception;}
    <T> T authorized(Authorized<T> operation) throws Exception {
        String first=token(null);
        try {return operation.run(first);}
        catch (MobileEndpoint.Failure failure) {
            if (failure.status!=401) throw failure;
            return operation.run(token(first));
        }
    }
    static String path(String relative) throws IOException {
        if (relative==null || relative.length()>1550 || !relative.matches("[A-Za-z0-9_~%./:?=&+\\-]+") ||
            relative.startsWith("/") || relative.contains("..") || relative.contains("//")) throw new IOException("无效移动端操作");
        if (relative.equals("mobile-devices") || relative.matches("mobile-devices/[0-9a-fA-F-]{36}"))
            return "/api/v1/mobile/auth/devices"+relative.substring("mobile-devices".length());
        return "/api/v1/mobile/app/"+relative;
    }
}
