package space.vacp.mobile;

import java.io.*;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.*;
import java.util.zip.*;

final class NativeCompatibility {
    // The publisher uses the same comparison as the install-time check.
    public static void main(String[] args) throws Exception {
        try (ZipFile update=new ZipFile(args[2])) {
            System.out.println(compatible(new File(args[0]),Integer.parseInt(args[1]),update,Integer.parseInt(args[3])));
        }
    }
    private static Map<String,ZipEntry> nativeEntries(ZipFile zip) {
        Map<String,ZipEntry> entries=new HashMap<>();
        for (Enumeration<? extends ZipEntry> items=zip.entries();items.hasMoreElements();) {
            ZipEntry e=items.nextElement();
            String name=e.getName();
            if (!e.isDirectory() && !name.startsWith("assets/public/") &&
                !name.matches("META-INF/(MANIFEST[.]MF|[^/]+[.](SF|RSA|DSA|EC))")) entries.put(name,e);
        }
        return entries;
    }
    static boolean compatible(File installed,int nativeCode,ZipFile update,int code) throws Exception {
        try (ZipFile base=new ZipFile(installed)) {
            Map<String,ZipEntry> old=nativeEntries(base), next=nativeEntries(update);
            if (!next.keySet().equals(old.keySet())) return false;
            for (String name:old.keySet()) {
                ZipEntry a=old.get(name), b=next.get(name);
                if (a.getSize()!=b.getSize()) return false;
                if (!name.equals("AndroidManifest.xml")) {
                    if (a.getCrc()!=b.getCrc()) return false;
                    continue;
                }
                // Android binary XML encodes versionCode as a little-endian integer.
                // Any other manifest difference requires PackageInstaller.
                if (a.getSize()>1024*1024) return false;
                try (InputStream x=base.getInputStream(a); InputStream y=update.getInputStream(b)) {
                    byte[] before=new byte[(int)a.getSize()], after=new byte[before.length];
                    new DataInputStream(x).readFully(before); new DataInputStream(y).readFully(after);
                    ByteBuffer u=ByteBuffer.wrap(before).order(ByteOrder.LITTLE_ENDIAN);
                    ByteBuffer v=ByteBuffer.wrap(after).order(ByteOrder.LITTLE_ENDIAN);
                    int changes=0;
                    for(int i=0;i+4<=before.length;i+=4) if(u.getInt(i)!=v.getInt(i)){
                        if(++changes>1 || u.getInt(i)!=nativeCode || v.getInt(i)!=code) return false;
                        u.putInt(i,code);
                    }
                    if(changes!=1 || !Arrays.equals(before,after)) return false;
                }
            }
            return true;
        }
    }
}
