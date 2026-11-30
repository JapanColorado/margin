package dev.russell.crucible

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Log

/**
 * Android's SpeechRecognizer behind the page's speech input (web/src/lib/native.ts,
 * NativeRecognition). One listening session at a time, identified by the page's id. Like the
 * Web Speech API with `continuous = true`, it keeps listening across pauses until the page stops
 * it: Android's recogniser ends each utterance, so a new one is started after every result.
 * Errors use the Web Speech API's codes, which the page already words.
 *
 * Main thread only.
 */
class Speech(private val context: Context, private val send: (type: String, id: String, extra: Map<String, Any?>) -> Unit) {
    private var recognizer: SpeechRecognizer? = null
    private var id: String? = null
    private var lang: String = ""
    private var stopping = false
    private var heard = false
    private var silentRounds = 0
    private val handler = Handler(Looper.getMainLooper())

    val available: Boolean get() = SpeechRecognizer.isRecognitionAvailable(context)

    fun start(sessionId: String, language: String) {
        if (id != null) finish()
        id = sessionId
        lang = language
        stopping = false
        heard = false
        silentRounds = 0
        if (!available) {
            fail("service-not-allowed")
            return
        }
        val r = try {
            SpeechRecognizer.createSpeechRecognizer(context)
        } catch (e: Exception) {
            Log.w(TAG, "no recogniser: $e")
            fail("service-not-allowed")
            return
        }
        recognizer = r
        r.setRecognitionListener(listener)
        send("speech.started", sessionId, emptyMap())
        listen()
    }

    /** Refused before it began (no permission): the page shows why and ends. */
    fun refuse(sessionId: String, error: String) {
        if (id != null && id != sessionId) finish()
        id = sessionId
        fail(error)
    }

    fun stop(sessionId: String) {
        if (sessionId != id) return
        stopping = true
        recognizer?.stopListening()
        // The last result normally arrives within a second; do not wait for ever.
        handler.postDelayed({ if (stopping && id == sessionId) finish() }, 2500)
    }

    fun abort(sessionId: String) {
        if (sessionId == id) finish()
    }

    /** The page went away (navigation, reload): end any session quietly. */
    fun release() {
        recognizer?.destroy()
        recognizer = null
        id = null
        handler.removeCallbacksAndMessages(null)
    }

    private fun listen() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            .putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
        if (lang.isNotEmpty()) intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang)
        try {
            recognizer?.startListening(intent)
        } catch (e: Exception) {
            Log.w(TAG, "startListening: $e")
            fail("audio-capture")
        }
    }

    private fun fail(error: String) {
        val sid = id ?: return
        send("speech.error", sid, mapOf("error" to error))
        finish()
    }

    /** End the current session, if any, telling the page. */
    fun end() = finish()

    private fun finish() {
        val sid = id ?: return
        recognizer?.destroy()
        recognizer = null
        id = null
        stopping = false
        handler.removeCallbacksAndMessages(null)
        send("speech.end", sid, emptyMap())
    }

    private fun best(results: Bundle?): String =
        results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()

    private val listener = object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) {}
        override fun onBeginningOfSpeech() {
            silentRounds = 0
            if (!heard) {
                heard = true
                id?.let { send("speech.speech", it, emptyMap()) }
            }
        }
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onEvent(eventType: Int, params: Bundle?) {}

        override fun onPartialResults(partialResults: Bundle?) {
            val text = best(partialResults)
            if (text.isNotEmpty()) id?.let { send("speech.partial", it, mapOf("text" to text)) }
        }

        override fun onResults(results: Bundle?) {
            val sid = id ?: return
            val text = best(results)
            if (text.isNotEmpty()) {
                heard = true
                send("speech.final", sid, mapOf("text" to text))
            }
            if (stopping) finish() else listen()
        }

        override fun onError(error: Int) {
            if (id == null) return
            if (stopping) {
                finish()
                return
            }
            when (error) {
                SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                    // A pause. Keep listening as a browser does, but not through a long silence.
                    silentRounds++
                    when {
                        !heard -> fail("no-speech")
                        silentRounds >= 3 -> finish()
                        else -> listen()
                    }
                }
                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> fail("not-allowed")
                SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT, SpeechRecognizer.ERROR_SERVER -> fail("network")
                SpeechRecognizer.ERROR_AUDIO -> fail("audio-capture")
                SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> fail("language-not-supported")
                SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> fail("busy")
                else -> fail("error-$error")
            }
        }
    }

    private companion object {
        const val TAG = "CrucibleSpeech"
    }
}
