package dev.russell.crucible

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * What the app keeps on the device: the server's origin, its access token (encrypted with a key
 * that never leaves the Android Keystore), whether to notify, and which notification slots have
 * been shown. App backup is off (manifest), so none of it leaves the phone.
 */
class Config(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences("crucible", Context.MODE_PRIVATE)

    /** "https://machine.tailnet.ts.net", or null before setup. */
    var server: String?
        get() = prefs.getString("server", null)
        set(v) = prefs.edit().putString("server", v).apply()

    var token: String
        get() = prefs.getString("token", null)?.let(Secrets::decrypt) ?: ""
        set(v) = prefs.edit().putString("token", if (v.isEmpty()) null else Secrets.encrypt(v)).apply()

    var notify: Boolean
        get() = prefs.getBoolean("notify", true)
        set(v) = prefs.edit().putBoolean("notify", v).apply()

    var shownSlots: List<String>
        get() = prefs.getString("shown_slots", "")!!.split('\n').filter { it.isNotEmpty() }
        set(v) = prefs.edit().putString("shown_slots", v.joinToString("\n")).commit().let { }

    val configured get() = server != null
}

/** AES-GCM with a non-exportable Keystore key: what EncryptedSharedPreferences did, without the deprecated library. */
object Secrets {
    private const val ALIAS = "crucible-token"

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return gen.generateKey()
    }

    fun encrypt(plain: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        val out = cipher.iv + cipher.doFinal(plain.toByteArray())
        return Base64.encodeToString(out, Base64.NO_WRAP)
    }

    /** Null when it cannot be read (e.g. the key was lost): the app then asks for the token again. */
    fun decrypt(stored: String): String? = try {
        val bytes = Base64.decode(stored, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12))
        String(cipher.doFinal(bytes, 12, bytes.size - 12))
    } catch (_: Exception) {
        null
    }
}
