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
import javax.net.ssl.SSLException;
import org.json.*;

@CapacitorPlugin(name="VacpWorkbench")
public final class VacpWorkbenchPlugin extends Plugin {
    private final ExecutorService workers=Executors.newCachedThreadPool();
    private final Map<String,Watch> watches=new ConcurrentHashMap<>();
    private volatile MobileSession active;
    private interface Task {Object run(MobileSession session) throws Exception;}
    private static final class Watch {
        volatile boolean stopped;
        volatile HttpURLConnection connection;
        void stop() { stopped=true; if (connection!=null) connection.disconnect(); }
    }
    private synchronized void clearActive() {
        for (Watch watch:watches.values()) watch.stop();
        watches.clear();
        if (active!=null) active.close();
        active=null;
    }
    @Override protected void handleOnDestroy() { clearActive(); workers.shutdownNow(); }
    private MobileSession session(PluginCall call) throws IOException {
        MobileSession current=active;
        if (current==null || !current.contextId.equals(call.getString("contextId"))) throw new IOException("连接已切换");
        return current;
    }
    private void fail(PluginCall call,Exception error) {
        String code=error instanceof MobileEndpoint.Failure ? "HTTP_"+((MobileEndpoint.Failure)error).status :
            error instanceof SSLException ? "CERTIFICATE_REJECTED" : "CONNECTION_FAILED";
        call.reject(error instanceof SSLException ? "服务证书校验失败，请核对指纹和有效期" :
            error instanceof IOException && error.getMessage()!=null ? error.getMessage() : "请求失败，请核对服务配置",code);
    }
    private void run(PluginCall call,Task work) {
        workers.execute(()->{try {
            MobileSession current=session(call);
            Object result=work.run(current);
            if (active!=current) throw new IOException("连接已切换");
            JSObject response=new JSObject();
            response.put("data",result);
            call.resolve(response);
        } catch(Exception error) { fail(call,error); }});
    }
    @PluginMethod public synchronized void configure(PluginCall call) {
        try {
            MobileEndpoint endpoint=new MobileEndpoint(call.getString("origin"),call.getString("fingerprint",""));
            clearActive();
            active=new MobileSession(endpoint,new MobileVault(getContext()));
            JSObject response=new JSObject();
            response.put("contextId",active.contextId);
            android.content.pm.PackageInfo info=getContext().getPackageManager().getPackageInfo(getContext().getPackageName(),0);
            response.put("version",info.versionName);
            response.put("versionCode",info.getLongVersionCode());
            call.resolve(response);
        } catch(Exception error) {fail(call,error);}
    }
    @PluginMethod public void close(PluginCall call) {
        synchronized(this){ if (active!=null && active.contextId.equals(call.getString("contextId"))) clearActive(); }
        call.resolve();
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
            if (!getContext().getPackageManager().canRequestPackageInstalls()) {
                Intent settings=new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    android.net.Uri.parse("package:"+getContext().getPackageName()));
                getActivity().startActivity(settings);
                return "permission";
            }
            Intent installer=AndroidUpdate.download(getContext(),s,call.getString("filename"),
                call.getString("sha256"),call.getInt("versionCode",0));
            if (active!=s) throw new IOException("连接已切换");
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
            if (!id.matches("[a-zA-Z0-9-]{1,80}") || !(path.endsWith("/stream") || path.endsWith("/updates"))) throw new IOException("订阅无效");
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
                } catch(Exception ignored) { /* The UI resumes from the authoritative snapshot. */ }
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
            if (!call.getString("path","").matches("workspaces/[0-9a-f-]{36}/agent-teams/rooms/[0-9a-f-]{36}/files/[0-9a-f-]{36}"))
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
            byte[] file=s.authorized(token->{
                HttpURLConnection c=s.open(MobileSession.path(call.getString("path")),"GET",token,false);
                try {MobileEndpoint.check(c);return MobileEndpoint.bytes(c.getInputStream());} finally {s.release(c);}
            });
            if (s!=active || !owner.equals(s.accountId())) throw new IOException("连接或账号已切换");
            try (OutputStream out=getContext().getContentResolver().openOutputStream(destination,"wt")) {
                if (out==null) throw new IOException("无法写入文件");
                out.write(file);
            }
            return JSONObject.NULL;
        });
    }
}
