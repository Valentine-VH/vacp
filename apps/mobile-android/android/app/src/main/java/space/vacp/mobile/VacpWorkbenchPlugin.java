package space.vacp.mobile;

import android.app.Activity;
import android.content.Intent;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.*;
import com.getcapacitor.annotation.*;
import java.io.*;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.*;
import org.json.*;

@CapacitorPlugin(name="VacpWorkbench")
public final class VacpWorkbenchPlugin extends Plugin {
    private final ExecutorService workers=Executors.newCachedThreadPool();
    private final Map<String,Watch> watches=new ConcurrentHashMap<>();
    private volatile MobileSession active;
    private final ScheduledExecutorService monitor=Executors.newSingleThreadScheduledExecutor();
    private final android.os.Handler lifecycle=new android.os.Handler(android.os.Looper.getMainLooper());
    private static final long BACKGROUND_LIMIT=TimeUnit.MINUTES.toMillis(10);
    private long backgroundAt=-1;
    private ScheduledFuture<?> nextCheck;
    private String state="online";
    private long lastVerifiedAt;
    private int attempt;
    private long generation;
    private boolean verifyingLoss;
    private static boolean certificateFailure(Throwable error) {
        for (Throwable cause=error; cause!=null; cause=cause.getCause()) {
            if (cause instanceof java.security.cert.CertificateException ||
                cause instanceof javax.net.ssl.SSLPeerUnverifiedException) return true;
        }
        return false;
    }
    private JSObject status() {
        JSObject value=new JSObject();
        value.put("contextId",active==null ? "" : active.contextId);
        value.put("state",state);
        value.put("attempt",attempt);
        value.put("verifiedAt",lastVerifiedAt);
        return value;
    }
    private void publishState(String next) {
        state=next;
        notifyListeners("connection",status());
    }
    private void cancelCheck() {
        generation++;
        if (nextCheck!=null) nextCheck.cancel(false);
    }
    private void schedule(long delay) {
        cancelCheck();
        MobileSession session=active;
        long epoch=generation;
        nextCheck=monitor.schedule(()->check(session,epoch),delay,TimeUnit.MILLISECONDS);
    }
    private void check(MobileSession session,long epoch) {
        synchronized(this){
            sleepIfDue();
            if(active!=session || generation!=epoch)return;
        }
        try {
            if (session.accountId()==null) session.json("/health/ready","GET",null,null);
            else session.authorized(token->session.json("/api/v1/mobile/app/auth/me","GET",token,null));
        } catch(Exception error) {
            synchronized(this) {
                if(active!=session || generation!=epoch)return;
                if (!(error instanceof MobileEndpoint.Failure && ((MobileEndpoint.Failure)error).status==401)) {
                    if(certificateFailure(error)){publishState("certificate");return;}
                    if(attempt>=3){publishState("stopped");return;}
                    attempt++;
                    publishState("reconnecting");
                    schedule(3000L << (attempt-1));
                    return;
                }
            }
        }
        synchronized(this) {
            if(active!=session || generation!=epoch)return;
            verifyingLoss=false;
            attempt=0;
            lastVerifiedAt=System.currentTimeMillis();
            publishState("online");
            schedule(20000);
        }
    }
    private synchronized void connectionLost(MobileSession session,Exception error) {
        if(active!=session || !state.equals("online") || !(error instanceof IOException))return;
        if(error instanceof MobileEndpoint.Failure && ((MobileEndpoint.Failure)error).status<500)return;
        if(certificateFailure(error)){cancelCheck();publishState("certificate");return;}
        if (verifyingLoss) return;
        verifyingLoss=true;
        attempt=1;
        publishState("reconnecting");
        schedule(2000);
    }
    private synchronized void sleepIfDue() {
        if(active==null || backgroundAt<0 || android.os.SystemClock.elapsedRealtime()-backgroundAt<BACKGROUND_LIMIT || state.equals("sleeping"))return;
        cancelCheck();
        if(state.equals("stopped") || state.equals("certificate")) {
            active.suspend(workers);
            return;
        }
        publishState("sleeping");
        active.suspend(workers);
    }
    private final Runnable sleepCheck=this::sleepIfDue;
    @Override protected synchronized void handleOnStop() {
        if(backgroundAt>=0)return;
        backgroundAt=android.os.SystemClock.elapsedRealtime();
        lifecycle.removeCallbacks(sleepCheck);
        lifecycle.postDelayed(sleepCheck,BACKGROUND_LIMIT);
    }
    @Override protected synchronized void handleOnStart() {
        lifecycle.removeCallbacks(sleepCheck);
        sleepIfDue();
        backgroundAt=-1;
        if(active!=null && (state.equals("stopped") || state.equals("certificate"))) active.resume();
        if(active!=null && state.equals("sleeping")) {
            active.resume();
            attempt=1;
            publishState("reconnecting");
            schedule(0);
        }
    }
    @PluginMethod public synchronized void connectionStatus(PluginCall call) {call.resolve(status());}
    @PluginMethod public synchronized void reconnect(PluginCall call) {
        if(active!=null && active.contextId.equals(call.getString("contextId")) && !state.equals("sleeping")){
            attempt=1;publishState("reconnecting");schedule(0);
        }
        call.resolve();
    }
    private interface Task {Object run(MobileSession session) throws Exception;}
    private static final class Watch {
        volatile boolean stopped;
        volatile HttpURLConnection connection;
        void stop() { stopped=true; if (connection!=null) connection.disconnect(); }
    }
    private synchronized void clearActive() {
        cancelCheck();
        for (Watch watch:watches.values()) watch.stop();
        watches.clear();
        if (active!=null) active.close();
        active=null;
    }
    @Override protected void handleOnDestroy() { lifecycle.removeCallbacks(sleepCheck); clearActive(); monitor.shutdownNow(); workers.shutdownNow(); }
    private synchronized MobileSession session(PluginCall call) throws IOException {
        sleepIfDue();
        MobileSession current=active;
        if (current==null || !current.contextId.equals(call.getString("contextId"))) throw new IOException("连接已切换");
        if(!state.equals("online"))throw new IOException("连接正在恢复");
        return current;
    }
    private void fail(PluginCall call,Exception error) {
        String code=error instanceof MobileEndpoint.Failure ? "HTTP_"+((MobileEndpoint.Failure)error).status :
            certificateFailure(error) ? "CERTIFICATE_REJECTED" : "CONNECTION_FAILED";
        call.reject(certificateFailure(error) ? "服务证书校验失败，请核对指纹和有效期" :
            error instanceof IOException && error.getMessage()!=null ? error.getMessage() : "请求失败，请核对服务配置",code);
    }
    private void run(PluginCall call,Task work) {
        workers.execute(()->{MobileSession current=null;try {
            current=session(call);
            Object result=work.run(current);
            if (active!=current) throw new IOException("连接已切换");
            JSObject response=new JSObject();
            response.put("data",result);
            call.resolve(response);
        } catch(Exception error) { if(current!=null)connectionLost(current,error);fail(call,error); }});
    }
    @PluginMethod public synchronized void configure(PluginCall call) {
        try {
            MobileEndpoint endpoint=new MobileEndpoint(call.getString("origin"),call.getString("fingerprint",""));
            clearActive();
            active=new MobileSession(endpoint,new MobileVault(getContext()));
            verifyingLoss=false; attempt=0; lastVerifiedAt=0; state="online"; schedule(0); sleepIfDue();
            JSObject response=new JSObject();
            response.put("contextId",active.contextId);
            android.content.pm.PackageInfo info=getContext().getPackageManager().getPackageInfo(getContext().getPackageName(),0);
            response.put("version",info.versionName);
            response.put("nativeVersionCode",info.getLongVersionCode());
            response.put("versionCode",WebBundle.current(getContext()));
            call.resolve(response);
        } catch(Exception error) {fail(call,error);}
    }
    @PluginMethod public void close(PluginCall call) {
        synchronized(this){ if (active!=null && active.contextId.equals(call.getString("contextId"))) clearActive(); }
        call.resolve();
    }
    @PluginMethod public void setWindowTheme(PluginCall call) {
        MainActivity activity = (MainActivity) getActivity();
        activity.runOnUiThread(() -> {
            activity.setWindowTheme(Boolean.TRUE.equals(call.getBoolean("night")));
            call.resolve();
        });
    }
    @PluginMethod public void setPasswordAutofill(PluginCall call) {
        MainActivity activity = (MainActivity) getActivity();
        activity.runOnUiThread(() -> {
            activity.setPasswordAutofill(Boolean.TRUE.equals(call.getBoolean("enabled")));
            call.resolve();
        });
    }

    @PluginMethod public void login(PluginCall call) { run(call,s->s.login(call.getString("email"),call.getString("password"))); }
    @PluginMethod public void authorizationRequest(PluginCall call) { run(call,MobileSession::authorizationRequest); }
    @PluginMethod public void openAuthorization(PluginCall call) {
        run(call,s->{
            String challenge=s.authorizationRequest();
            if (!challenge.equals(call.getString("challenge"))) throw new IOException("请重新打开授权码登录。");
            Intent browser=new Intent(Intent.ACTION_VIEW,android.net.Uri.parse(s.endpoint.authorizationPage(challenge)));
            getActivity().startActivity(browser);
            return JSONObject.NULL;
        });
    }
    @PluginMethod public void loginWithCode(PluginCall call) { run(call,s->s.loginWithCode(call.getString("code"),call.getString("challenge"))); }
    @PluginMethod public void logout(PluginCall call) { run(call,s->{s.logout();return JSONObject.NULL;}); }
    @PluginMethod public void probe(PluginCall call) { run(call,s->s.json("/health/ready","GET",null,null)); }
    @PluginMethod public void checkAndroidUpdate(PluginCall call) {
        run(call,s->AndroidUpdate.check(getContext(),s));
    }
    @PluginMethod public void installAndroidUpdate(PluginCall call) {
        run(call,s->{
            int code=call.getInt("versionCode",0);
            java.io.File apk=AndroidUpdate.download(getContext(),s,call.getString("filename"),call.getString("sha256"),code);
            if(active!=s) {apk.delete();throw new IOException("连接已切换");}
            java.io.File bundle;
            try {bundle=WebBundle.stage(getContext(),apk,code);}
            catch(IOException unavailable){bundle=null;}
            if(bundle!=null) {
                final java.io.File ready=bundle;
                apk.delete();
                getActivity().runOnUiThread(()->{
                    if(active==s) WebBundle.activate((MainActivity)getActivity(),ready,code);
                });
                return "web";
            }
            if (!getContext().getPackageManager().canRequestPackageInstalls()) {
                apk.delete();
                Intent settings=new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    android.net.Uri.parse("package:"+getContext().getPackageName()));
                getActivity().startActivity(settings);
                return "permission";
            }
            Intent installer=new Intent(Intent.ACTION_VIEW)
                .setDataAndType(androidx.core.content.FileProvider.getUriForFile(getContext(),getContext().getPackageName()+".fileprovider",apk),"application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().startActivity(installer);
            return "installer";
        });
    }
    @PluginMethod public void request(PluginCall call) { run(call,s->{
        String path=MobileSession.path(call.getString("path"));
        String method=call.getString("method","GET");
        if (!method.matches("GET|POST|PUT|PATCH|DELETE")) throw new IOException("不支持的操作");
        return s.authorized(token->s.json(path,method,token,call.getObject("body")));
    });}
    @PluginMethod public void subscribe(PluginCall call) {
        String id=call.getString("id","");
        try {
            MobileSession current=session(call);
            String path=MobileSession.path(call.getString("path"));
            if (!id.matches("[a-zA-Z0-9-]{1,80}") || !(path.endsWith("/stream") || path.matches(".*/stream[?]known=[a-f0-9]{24}(-[a-f0-9]{24}){0,31}") || path.endsWith("/updates"))) throw new IOException("订阅无效");
            Watch watch=new Watch();
            if (watches.putIfAbsent(id,watch)!=null) throw new IOException("重复订阅");
            call.resolve();
            workers.execute(()->{
                try {
                    current.authorized(token->{
                        if (watch.stopped) return null;
                        HttpURLConnection c=current.open(path,"GET",token,true);
                        watch.connection=c;
                        try {
                            if (watch.stopped) return null;
                            MobileEndpoint.check(c);
                            if (c.getContentType()==null || !c.getContentType().startsWith("text/event-stream")) throw new IOException("事件流格式无效");
                            try (BufferedReader reader=new BufferedReader(new InputStreamReader(c.getInputStream(),StandardCharsets.UTF_8))) {
                                String line;
                                StringBuilder data=new StringBuilder();
                                while (!watch.stopped && (line=reader.readLine())!=null) {
                                    if (line.isEmpty() && data.length()>0) {
                                        emit(id,current,"message",data.substring(0,data.length()-1));
                                        data.setLength(0);
                                    } else if (line.startsWith("data:")) {
                                        int index=line.startsWith("data: ") ? 6 : 5;
                                        if (data.length()+line.length()>2000000) throw new IOException("事件过大");
                                        data.append(line.substring(index)).append('\n');
                                    }
                                }
                            }
                            return null;
                        } finally {watch.connection=null;current.release(c);}
                    });
                } catch(Exception error) {
                    // An individual SSE failure need not mean the service is down.
                    synchronized(this) {
                        if(!watch.stopped && current==active && state.equals("online")) {
                            if(certificateFailure(error)) connectionLost(current,error);
                            else if(!verifyingLoss) { verifyingLoss=true; schedule(0); }
                        }
                    }
                }
                finally {
                    watches.remove(id,watch);
                    if (!watch.stopped) emit(id,current,"closed","");
                }
            });
        } catch(Exception error){fail(call,error);}
    }
    private void emit(String id,MobileSession session,String type,String data) {
        if (active!=session) return;
        JSObject event=new JSObject();
        event.put("id",id); event.put("type",type); event.put("data",data);
        notifyListeners("frame",event);
    }
    @PluginMethod public void unsubscribe(PluginCall call){
        Watch watch=watches.remove(call.getString("id",""));
        if (watch!=null) watch.stop();
        call.resolve();
    }
    @PluginMethod public void download(PluginCall call){
        try {
            String owner = session(call).accountId();
            if (owner == null) throw new IOException("请重新登录");
            call.getData().put("downloadAccount", owner);
            String path=call.getString("path","");
            if (!path.matches("workspaces/[0-9a-f-]{36}/agent-teams/rooms/[0-9a-f-]{36}/files/[0-9a-f-]{36}") &&
                !path.matches("(?:workspaces/[0-9a-fA-F-]{36}/)?(?:agent|dsh)-conversations/[a-zA-Z0-9_~-]+/[a-zA-Z0-9_-]+/files/[0-9]{1,16}/(?:[0-9]|1[01])"))
                throw new IOException("无效附件");
            String name=call.getString("name","attachment").replace('/','_').replace('\\','_');
            Intent intent=new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE,name);
            startActivityForResult(call,intent,"saveDocument");
        } catch(Exception error){fail(call,error);}
    }
    @ActivityCallback private void saveDocument(PluginCall call,ActivityResult result) {
        if (call==null) return;
        if (result.getResultCode()!=Activity.RESULT_OK || result.getData()==null || result.getData().getData()==null) {
            JSObject response = new JSObject();
            response.put("data", JSONObject.NULL);
            call.resolve(response);
            return;
        }
        var destination=result.getData().getData();
        run(call,s->{
            String owner = call.getString("downloadAccount");
            if (owner == null || !owner.equals(s.accountId())) throw new IOException("账号已切换");
            java.io.File staged=java.io.File.createTempFile("vacp-download-", ".part", getContext().getCacheDir());
            try {
            s.authorized(token->{
                HttpURLConnection c=s.open(MobileSession.path(call.getString("path")),"GET",token,false);
                try {
                    MobileEndpoint.check(c);
                    long expected=c.getContentLengthLong(), count=0;
                    if(expected<0 || expected>256L*1024*1024)throw new IOException("文件大小无效");
                    try(var input=c.getInputStream();var output=new java.io.FileOutputStream(staged)){
                        byte[] buffer=new byte[65536];
                        for(int n;(n=input.read(buffer))!=-1;){
                            count+=n;
                            if(count>expected || s!=active)throw new IOException("下载已中断");
                            output.write(buffer,0,n);
                        }
                    }
                    if(count!=expected)throw new IOException("下载不完整");
                    return JSONObject.NULL;
                } finally {s.release(c);}
            });
            if (s!=active || !owner.equals(s.accountId())) throw new IOException("连接或账号已切换");
            try (OutputStream out=getContext().getContentResolver().openOutputStream(destination,"wt")) {
                if (out==null) throw new IOException("无法写入文件");
                java.nio.file.Files.copy(staged.toPath(),out);
            }
            } finally {staged.delete();}
            return JSONObject.NULL;
        });
    }
}
