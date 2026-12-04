package dev.russell.margin

import android.content.Context
import android.media.AudioAttributes
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import java.util.Locale

/**
 * The read-aloud fallback's voice, for a section with no audio rendered on Colab: Android's own
 * text-to-speech, since a WebView has no speechSynthesis. The page asks once whether there is an
 * engine (`tts.check`, answered `tts.ready`), then sends one sentence at a time (`tts.speak`) and
 * moves its highlight on what comes back (`tts.event`): `start`, `range` (the word being said, as
 * character offsets into the sentence, from engines that give them), then `done` or `error`.
 * The engine starts on the first ask and stays until the activity goes.
 */
class Speech(context: Context, private val send: (type: String, fields: Map<String, Any?>) -> Unit) {
    private val app = context.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private var tts: TextToSpeech? = null
    private var ready: Boolean? = null // null: not started, or starting
    private var pending: Triple<String, String, Float>? = null // a sentence asked for while the engine was starting

    fun check() {
        if (ready != null) sendReady() else start() // start() answers once the engine is up
    }

    fun speak(id: String, text: String, rate: Float) {
        when (ready) {
            true -> say(id, text, rate)
            false -> event(id, "error")
            null -> {
                pending = Triple(id, text, rate)
                start()
            }
        }
    }

    fun stop() {
        pending = null
        tts?.stop()
    }

    fun shutdown() {
        pending = null
        tts?.shutdown()
        tts = null
        ready = null
    }

    private fun start() {
        if (tts != null) return
        tts = TextToSpeech(app) { status -> main.post { started(status == TextToSpeech.SUCCESS) } }
    }

    private fun started(ok: Boolean) {
        val engine = tts ?: return
        ready = ok
        if (ok) {
            val lang = speechLanguage(Locale.getDefault())
            if (engine.setLanguage(lang) < TextToSpeech.LANG_AVAILABLE) Log.i("MarginSpeech", "no voice for $lang: the engine's own language")
            // The media stream, as the rendered audio: the volume keys and audio focus treat both alike.
            engine.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            engine.setOnUtteranceProgressListener(
                object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String) = event(utteranceId, "start")
                    override fun onDone(utteranceId: String) = event(utteranceId, "done")

                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String) = event(utteranceId, "error") // onError(id, code) comes here too

                    override fun onRangeStart(utteranceId: String, start: Int, end: Int, frame: Int) = event(utteranceId, "range", start, end)
                },
            )
        }
        sendReady()
        pending?.let { (id, text, rate) ->
            pending = null
            if (ok) say(id, text, rate) else event(id, "error")
        }
    }

    private fun say(id: String, text: String, rate: Float) {
        val engine = tts ?: return event(id, "error")
        engine.setSpeechRate(rate)
        if (engine.speak(text, TextToSpeech.QUEUE_FLUSH, Bundle(), id) != TextToSpeech.SUCCESS) event(id, "error")
    }

    private fun sendReady() {
        val voices = try {
            tts?.voices?.size ?: 0
        } catch (_: Exception) {
            0 // some engines throw before their voices are loaded
        }
        send("tts.ready", mapOf("ok" to (ready == true), "voices" to voices))
    }

    /** The engine calls back on its own thread; the Bridge answers on the main one. */
    private fun event(id: String, kind: String, start: Int? = null, end: Int? = null) {
        val fields = buildMap<String, Any?> {
            put("id", id)
            put("kind", kind)
            if (start != null && end != null) {
                put("start", start)
                put("end", end)
            }
        }
        main.post { send("tts.event", fields) }
    }
}
