package space.vacp.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import com.getcapacitor.Bridge;
import java.io.*;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.*;
import java.util.zip.*;

// Only called with an APK already verified by AndroidUpdate against the installed signer.
final class WebBundle {
    private static final String PUBLIC = "assets/public/";
    private static SharedPreferences prefs(Context c) { return c.getSharedPreferences("web-release",0); }
    private static File root(Context c) { return new File(c.getNoBackupFilesDir(),"web-releases"); }
    private static long nativeCode(Context c) throws Exception {
        return c.getPackageManager().getPackageInfo(c.getPackageName(),0).getLongVersionCode();
    }
    static long current(Context c) throws Exception {
        long base=nativeCode(c);
        return prefs(c).getLong("base",0)==base ? Math.max(base,prefs(c).getLong("active",0)) : base;
    }
    static synchronized File stage(Context c,File apk,int code) throws Exception {
        if (prefs(c).getLong("failed",0)==code) return null;
        try(ZipFile zip=new ZipFile(apk)) {
            if (!NativeCompatibility.compatible(new File(c.getApplicationInfo().sourceDir),(int)nativeCode(c),zip,code)) return null;
            File parent=root(c);
            if(!parent.isDirectory() && !parent.mkdirs()) throw new IOException("无法准备更新目录");
            File dir=Files.createTempDirectory(parent.toPath(),"stage-").toFile();
            try {
                long total=0;
                String prefix=dir.getCanonicalPath()+File.separator;
                for(Enumeration<? extends ZipEntry> items=zip.entries();items.hasMoreElements();) {
                    ZipEntry e=items.nextElement();
                    if(e.isDirectory() || !e.getName().startsWith(PUBLIC)) continue;
                    File target=new File(dir,e.getName().substring(PUBLIC.length()));
                    if(!target.getCanonicalPath().startsWith(prefix)) throw new IOException("资源路径无效");
                    File folder=target.getParentFile();
                    if(!folder.isDirectory() && !folder.mkdirs()) throw new IOException("无法写入更新");
                    try(InputStream in=zip.getInputStream(e); OutputStream out=new FileOutputStream(target)) {
                        byte[] buffer=new byte[32768]; int n;
                        while((n=in.read(buffer))!=-1) {
                            total+=n;
                            if(total>160L*1024*1024) throw new IOException("资源包过大");
                            out.write(buffer,0,n);
                        }
                    }
                }
                File index=new File(dir,"index.html");
                if(!index.isFile() || index.length()>1024*1024) return null;
                String html=new String(Files.readAllBytes(index.toPath()),StandardCharsets.UTF_8);
                if(!html.contains("<head>")) return null;
                Files.write(index.toPath(),html.replace("<head>","<head><meta name=\"vacp-web-build\" content=\""+code+"\">").getBytes(StandardCharsets.UTF_8));
                File target=new File(parent,Integer.toString(code));
                if(target.exists()) remove(target);
                if(!dir.renameTo(target)) throw new IOException("无法启用资源包");
                return target;
            } finally {remove(dir);}
        }
    }
    private static void remove(File f) {
        File[] children=f.listFiles();
        if(children!=null) for(File child:children) remove(child);
        f.delete();
    }
    static void restore(MainActivity activity) {
        try {
            long code=current(activity);
            File root=root(activity), active=new File(root,Long.toString(code));
            File[] dirs=root.listFiles();
            if(dirs!=null) for(File f:dirs) if(!f.equals(active)) remove(f);
            if(code>nativeCode(activity) && active.isDirectory()) activate(activity,active,(int)code);
        } catch(Exception ignored) {prefs(activity).edit().remove("active").apply();}
    }
    static void activate(MainActivity activity,File dir,int code) {
        Bridge bridge=activity.getBridge();
        SharedPreferences state=prefs(activity);
        // A crash or failed bootstrap returns the next launch to packaged assets.
        if (!state.edit().remove("active").putLong("failed",code).commit()) return;
        bridge.setServerBasePath(dir.getAbsolutePath());
        Handler handler=new Handler(Looper.getMainLooper());
        handler.postDelayed(new Runnable(){
            int tries=0;
            public void run(){
                if(activity.isDestroyed() || !dir.getAbsolutePath().equals(bridge.getServerBasePath())) return;
                bridge.getWebView().evaluateJavascript("window.vacpReadyBuild === '"+code+"'",value->{
                    if("true".equals(value)){
                        try {state.edit().putLong("base",nativeCode(activity)).putLong("active",code).remove("failed").apply();}
                        catch(Exception ignored){}
                    } else if(++tries<30) handler.postDelayed(this,500);
                    else bridge.setServerAssetPath("public");
                });
            }
        },500);
    }
}
