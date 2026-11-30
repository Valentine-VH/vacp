package space.vacp.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.*;
import javax.crypto.spec.GCMParameterSpec;

/** Origin and certificate scope the encrypted refresh credential and pending login proof. */
final class MobileVault {
    private static final String ALIAS = "space.vacp.mobile.session.v1";
    private final SharedPreferences preferences;
    MobileVault(Context context) { preferences=context.getSharedPreferences(ALIAS,Context.MODE_PRIVATE); }
    private static synchronized SecretKey key() throws Exception {
        KeyStore store=KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(ALIAS)) return (SecretKey)store.getKey(ALIAS,null);
        KeyGenerator generator=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }
    String account(String service) { return preferences.getString("active/"+service,null); }
    private String slot(String service,String account) { return "grant/"+service+"/"+account; }
    String read(String service) throws Exception {
        String account=account(service);
        if (account==null) return null;
        String slot=slot(service,account);
        String encoded=preferences.getString(slot,null);
        if (encoded==null) return null;
        String[] parts=encoded.split("\\.",2);
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,Base64.decode(parts[0],Base64.NO_WRAP)));
        cipher.updateAAD(slot.getBytes(StandardCharsets.UTF_8));
        return new String(cipher.doFinal(Base64.decode(parts[1],Base64.NO_WRAP)),StandardCharsets.UTF_8);
    }
    void save(String service,String account,String credential) throws Exception {
        String slot=slot(service,account);
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE,key());
        cipher.updateAAD(slot.getBytes(StandardCharsets.UTF_8));
        String value=Base64.encodeToString(cipher.getIV(),Base64.NO_WRAP)+"."+
            Base64.encodeToString(cipher.doFinal(credential.getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP);
        String previous=account(service);
        SharedPreferences.Editor editor=preferences.edit().putString(slot,value).putString("active/"+service,account);
        if (previous!=null && !previous.equals(account)) editor.remove(slot(service,previous));
        if (!editor.commit()) throw new java.io.IOException("保存登录失败");
    }
    void clear(String service) {
        String account=account(service);
        SharedPreferences.Editor editor=preferences.edit().remove("active/"+service);
        if (account!=null) editor.remove(slot(service,account));
        editor.commit();
    }
}
