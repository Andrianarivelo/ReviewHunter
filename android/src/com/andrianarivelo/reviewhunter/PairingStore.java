package com.andrianarivelo.reviewhunter;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Store the desktop credential encrypted, with a non-exportable key unique to this install. */
final class PairingStore {
    private static final String ALIAS = "ReviewHunter.pair.v1";
    private final SharedPreferences storage;

    PairingStore(Context context) {
        storage = context.getSharedPreferences("desktop", Context.MODE_PRIVATE);
    }

    private KeyStore keys() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        return store;
    }

    boolean save(String code) {
        if (code == null || code.isEmpty() || code.length() > 1500) return false;
        try {
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, generator.generateKey());
            byte[] data = cipher.doFinal(code.getBytes(StandardCharsets.UTF_8));
            return storage.edit().putString("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                    .putString("pair", Base64.encodeToString(data, Base64.NO_WRAP)).commit();
        } catch (Exception e) { return false; }
    }

    String load() {
        if (!storage.contains("pair")) return "";
        try {
            SecretKey key = (SecretKey) keys().getKey(ALIAS, null);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            byte[] iv = Base64.decode(storage.getString("iv", ""), Base64.NO_WRAP);
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
            byte[] data = Base64.decode(storage.getString("pair", ""), Base64.NO_WRAP);
            return new String(cipher.doFinal(data), StandardCharsets.UTF_8);
        } catch (Exception e) { return ""; }
    }

    void forget() {
        storage.edit().clear().commit();
        try { keys().deleteEntry(ALIAS); } catch (Exception ignored) { }
    }
}
