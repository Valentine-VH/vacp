package space.vacp.mobile;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import androidx.core.content.FileProvider;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.security.MessageDigest;
import java.util.Arrays;
import org.json.JSONObject;

final class AndroidUpdate {
    private static final String PATH = "/api/v1/mobile/updates/android";
    private static final long MAX_BYTES = 100L * 1024 * 1024;

    private static String installedDigest(Context context) throws Exception {
        File installed=new File(context.getApplicationInfo().sourceDir);
        android.content.SharedPreferences prefs=context.getSharedPreferences("apk-digest",0);
        String key=installed.getPath()+":"+installed.lastModified()+":"+installed.length();
        String cached=prefs.getString(key,null);
        if (cached!=null) return cached;
        MessageDigest digest=MessageDigest.getInstance("SHA-256");
        try(InputStream in=new java.io.FileInputStream(installed)) {
            byte[] bytes=new byte[32768]; int n;
            while((n=in.read(bytes))!=-1) digest.update(bytes,0,n);
        }
        StringBuilder hex=new StringBuilder();
        for(byte b:digest.digest()) hex.append(String.format(java.util.Locale.ROOT,"%02x",b & 255));
        String value=hex.toString();
        prefs.edit().clear().putString(key,value).apply();
        return value;
    }

    static Object check(Context context, MobileSession session) throws Exception {
        JSONObject result = (JSONObject) session.json(PATH, "GET", null, null);
        JSONObject release = result.optJSONObject("release");
        result.put("published",release!=null);
        if (release == null || release.optLong("versionCode") <= WebBundle.current(context)) {
            result.put("release",JSONObject.NULL);
        } else if (release.optJSONArray("compatibleApks")!=null) {
            org.json.JSONArray hashes=release.getJSONArray("compatibleApks");
            boolean compatible=false;
            if(hashes.length()>0) {
                String digest=installedDigest(context);
                for(int i=0;i<hashes.length();i++) if(digest.equals(hashes.optString(i))) compatible=true;
            }
            release.put("updateMode",compatible?"web":"apk");
        }
        return result;
    }

    static File download(Context context, MobileSession session, String filename, String sha256, int versionCode) throws Exception {
        if (filename == null || !filename.matches("vacp-android-[0-9]{1,6}\\.[0-9]{1,6}\\.[0-9]{1,6}(-b[1-9][0-9]{0,9})?\\.apk") ||
            sha256 == null || !sha256.matches("[a-f0-9]{64}") || versionCode < 1) throw new IOException("更新信息无效");
        PackageManager manager = context.getPackageManager();
        PackageInfo installed = manager.getPackageInfo(context.getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES);
        if (versionCode <= installed.getLongVersionCode()) throw new IOException("当前 App 已是此版本或更新版本");
        File folder = new File(context.getCacheDir(), "android-updates");
        if (!folder.isDirectory() && !folder.mkdirs() && !folder.isDirectory()) throw new IOException("无法创建更新目录");
        File[] oldFiles = folder.listFiles();
        if (oldFiles != null) {
            long cutoff = System.currentTimeMillis() - 24 * 60 * 60_000L;
            for (File old : oldFiles) if (old.lastModified() < cutoff) old.delete();
        }
        File apk = File.createTempFile("update-", ".apk", folder);
        boolean verified = false;
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            HttpURLConnection response = session.open(PATH + "/" + filename, "GET", null, false);
            try {
                MobileEndpoint.check(response);
                if (response.getContentLengthLong() > MAX_BYTES) throw new IOException("更新包过大");
                try (InputStream input = response.getInputStream(); FileOutputStream output = new FileOutputStream(apk)) {
                    long total = 0;
                    byte[] buffer = new byte[32768];
                    int length;
                    while ((length = input.read(buffer)) != -1) {
                        total += length;
                        if (total > MAX_BYTES) throw new IOException("更新包过大");
                        digest.update(buffer, 0, length);
                        output.write(buffer, 0, length);
                    }
                }
            } finally { session.release(response); }
            byte[] expected = new byte[32];
            for (int i=0; i<expected.length; i++) expected[i] = (byte) Integer.parseInt(sha256.substring(2*i,2*i+2),16);
            if (!MessageDigest.isEqual(expected,digest.digest())) throw new IOException("更新包 SHA-256 校验失败");
            PackageInfo candidate = manager.getPackageArchiveInfo(apk.getPath(), PackageManager.GET_SIGNING_CERTIFICATES);
            String base = candidate == null ? "" : "vacp-android-" + candidate.versionName;
            if (candidate == null || !installed.packageName.equals(candidate.packageName) ||
                (!filename.equals(base + ".apk") && !filename.equals(base + "-b" + versionCode + ".apk")) ||
                candidate.getLongVersionCode() != versionCode || candidate.signingInfo == null || installed.signingInfo == null ||
                !Arrays.equals(candidate.signingInfo.getApkContentsSigners(), installed.signingInfo.getApkContentsSigners())) {
                throw new IOException("更新包的签名、包名或版本与当前 App 不匹配");
            }
            verified = true;
            return apk;
        } finally { if (!verified) apk.delete(); }
    }
}
