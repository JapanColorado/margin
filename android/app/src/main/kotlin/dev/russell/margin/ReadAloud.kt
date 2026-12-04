package dev.russell.margin

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Reading aloud with the screen off: the Reader's read-aloud bar (web/src/reader/) plays the
 * audio itself, an <audio> element or the speech fallback (Speech.kt), so the same player runs in
 * the app and in a browser. A WebView cannot do two things a browser can: keep playing while
 * Android puts a hidden app to sleep, and show controls on the lock screen and in the notification
 * shade (navigator.mediaSession does nothing in a WebView). So the page reports what it is doing
 * (`media.state`, on every change and every few seconds while it plays) and the app:
 *
 *  - runs ReadAloudService in the foreground (type mediaPlayback) while it plays, so Android keeps
 *    the app, and the WebView's renderer bound to it, alive, with a partial wake lock that each
 *    report renews: a page that stops reporting cannot keep the phone awake for long;
 *  - holds a MediaSession with the section, the book, the position and the rate (the lock screen
 *    moves the position on by itself between reports), and its media notification;
 *  - sends the buttons pressed there, on the lock screen or on a headset to the page
 *    (`media.command`), which does them and reports again. Headphones unplugged pause it.
 *
 * Paused, the service leaves the foreground and the notification stays, dismissable (dismissing it
 * stops reading aloud). `media.stop`, a new page loading in the WebView, or the activity going away
 * release everything.
 */
object ReadAloud {
    private const val TAG = "MarginReadAloud"
    const val CHANNEL = "read-aloud"
    const val NOTIFICATION_ID = 7
    const val EXTRA_COMMAND = "command"

    /** How long one report keeps the CPU awake: many reports' worth, so a late one does not cut the audio. */
    const val WAKE_MS = 10 * 60_000L

    private val main = Handler(Looper.getMainLooper())

    /** The page's last report; null while read-aloud is closed. */
    var state: MediaState? = null
        private set

    /** The running service (main thread only). */
    internal var service: ReadAloudService? = null

    /** Where the buttons go: the activity's Bridge, set while the activity lives. */
    var onCommand: ((action: String, positionMs: Long?) -> Unit)? = null

    /** The page's report (main thread): start the service, or bring it up to date. */
    fun update(context: Context, s: MediaState) {
        state = s
        val running = service
        if (running != null) {
            running.show(s)
            return
        }
        val intent = Intent(context, ReadAloudService::class.java)
        try {
            if (s.playing) ContextCompat.startForegroundService(context, intent) else context.startService(intent)
        } catch (e: IllegalStateException) {
            // Android refuses to start a service from the background unless the user just pressed
            // one of its controls; then the page plays on without the notification.
            Log.w(TAG, "could not start the read-aloud service: $e")
        }
    }

    /** Read-aloud closed (main thread): no service, no notification, no wake lock. */
    fun stop(context: Context) {
        state = null
        val running = service
        if (running != null) running.finish() else context.getSystemService(NotificationManager::class.java).cancel(NOTIFICATION_ID)
    }

    /** A control pressed outside the page, to the page. With no page to take it, nothing can be playing: stop. */
    fun command(context: Context, action: String, positionMs: Long? = null) {
        val app = context.applicationContext
        main.post {
            val to = onCommand
            if (to != null) to(action, positionMs)
            if (to == null || action == "stop") stop(app)
        }
    }

    fun ensureChannel(context: Context) {
        context.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, context.getString(R.string.read_aloud_channel), NotificationManager.IMPORTANCE_LOW).apply {
                description = context.getString(R.string.read_aloud_channel_description)
                setShowBadge(false)
                setSound(null, null)
            },
        )
    }
}

/** The foreground service that keeps the app playing with the screen off; see ReadAloud. */
class ReadAloudService : Service() {
    private lateinit var session: MediaSession
    private lateinit var wake: PowerManager.WakeLock
    private var noisyHeard = false

    /** Headphones unplugged or a Bluetooth speaker gone: pause, as every player does, rather than go on aloud. */
    private val noisy = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) ReadAloud.command(context, "pause")
        }
    }

    override fun onCreate() {
        super.onCreate()
        ReadAloud.ensureChannel(this)
        session = MediaSession(this, "Margin").apply {
            setCallback(
                object : MediaSession.Callback() {
                    override fun onPlay() = ReadAloud.command(this@ReadAloudService, "play")
                    override fun onPause() = ReadAloud.command(this@ReadAloudService, "pause")
                    override fun onSkipToNext() = ReadAloud.command(this@ReadAloudService, "next")
                    override fun onSkipToPrevious() = ReadAloud.command(this@ReadAloudService, "previous")
                    override fun onStop() = ReadAloud.command(this@ReadAloudService, "stop")
                    override fun onSeekTo(pos: Long) = ReadAloud.command(this@ReadAloudService, "seek", pos)
                },
            )
            setSessionActivity(openApp())
        }
        wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "margin:read-aloud").apply {
            setReferenceCounted(false) // each report extends the one lock
        }
        ReadAloud.service = this
    }

    @SuppressLint("InlinedApi") // the type is a constant; ServiceCompat leaves it out below Android 10
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val s = ReadAloud.state
        if (s == null) {
            // Closed between the start and now. A service started for the foreground must still
            // enter it once, or Android ends the app.
            ServiceCompat.startForeground(this, ReadAloud.NOTIFICATION_ID, notification(mediaState { null }), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
            finish()
        } else {
            show(s)
        }
        return START_NOT_STICKY // after the app is killed there is no page to play: nothing to restart
    }

    override fun onBind(intent: Intent?): IBinder? = null

    /** The page's report: session, notification, foreground or not, wake lock. */
    @SuppressLint("InlinedApi") // as onStartCommand
    fun show(s: MediaState) {
        session.setMetadata(
            MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, s.title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, s.subtitle)
                .putString(MediaMetadata.METADATA_KEY_ALBUM, s.subtitle)
                .apply { if (s.durationMs > 0) putLong(MediaMetadata.METADATA_KEY_DURATION, s.durationMs) }
                .build(),
        )
        var actions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP
        if (s.durationMs > 0) actions = actions or PlaybackState.ACTION_SEEK_TO // the speech fallback has no timeline
        if (s.canNext) actions = actions or PlaybackState.ACTION_SKIP_TO_NEXT
        if (s.canPrevious) actions = actions or PlaybackState.ACTION_SKIP_TO_PREVIOUS
        session.setPlaybackState(
            PlaybackState.Builder()
                .setActions(actions)
                .setState(if (s.playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED, s.positionMs, s.rate, SystemClock.elapsedRealtime())
                .build(),
        )
        session.isActive = true
        val note = notification(s)
        if (s.playing) {
            try {
                ServiceCompat.startForeground(this, ReadAloud.NOTIFICATION_ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
            } catch (e: IllegalStateException) {
                // Resumed from the background without a press of our controls: no foreground, but the controls stay.
                Log.w("MarginReadAloud", "could not enter the foreground: $e")
                post(note)
            }
            wake.acquire(ReadAloud.WAKE_MS)
            if (!noisyHeard) {
                ContextCompat.registerReceiver(this, noisy, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY), ContextCompat.RECEIVER_NOT_EXPORTED)
                noisyHeard = true
            }
        } else {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH)
            post(note)
            release()
        }
    }

    /** Read-aloud closed: everything goes. */
    fun finish() {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        getSystemService(NotificationManager::class.java).cancel(ReadAloud.NOTIFICATION_ID)
        release()
        stopSelf()
    }

    override fun onDestroy() {
        if (ReadAloud.service === this) ReadAloud.service = null
        release()
        session.release()
        // Android stops a paused service a while after the app goes into the background; its
        // notification's controls would lead nowhere. Reporting again (playing) starts a new one.
        getSystemService(NotificationManager::class.java).cancel(ReadAloud.NOTIFICATION_ID)
        super.onDestroy()
    }

    private fun release() {
        if (wake.isHeld) wake.release()
        if (noisyHeard) {
            unregisterReceiver(noisy)
            noisyHeard = false
        }
    }

    private fun post(note: Notification) {
        try {
            getSystemService(NotificationManager::class.java).notify(ReadAloud.NOTIFICATION_ID, note)
        } catch (_: SecurityException) {
            // notifications not allowed: the lock screen's controls still come from the session
        }
    }

    private fun notification(s: MediaState): Notification {
        val buttons = mediaButtons(s)
        val b = Notification.Builder(this, ReadAloud.CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(s.title)
            .setContentText(s.subtitle)
            .setContentIntent(openApp())
            .setDeleteIntent(control("stop"))
            .setOngoing(s.playing)
            .setShowWhen(false)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_TRANSPORT)
        for (button in buttons) {
            val (icon, label) = when (button) {
                MediaButton.PREVIOUS -> R.drawable.ic_media_previous to R.string.read_aloud_previous
                MediaButton.PLAY -> R.drawable.ic_media_play to R.string.read_aloud_play
                MediaButton.PAUSE -> R.drawable.ic_media_pause to R.string.read_aloud_pause
                MediaButton.NEXT -> R.drawable.ic_media_next to R.string.read_aloud_next
            }
            b.addAction(Notification.Action.Builder(Icon.createWithResource(this, icon), getString(label), control(button.command)).build())
        }
        // Stop, in the unfolded notification (the folded one has room for three).
        b.addAction(Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_media_stop), getString(R.string.read_aloud_stop), control("stop")).build())
        b.style = Notification.MediaStyle().setMediaSession(session.sessionToken).setShowActionsInCompactView(*buttons.indices.toList().toIntArray())
        return b.build()
    }

    /** A control's tap, through ReadAloudReceiver (a broadcast: no service start, so nothing Android can refuse). */
    private fun control(command: String): PendingIntent = PendingIntent.getBroadcast(
        this,
        0,
        Intent(this, ReadAloudReceiver::class.java).setAction("dev.russell.margin.read-aloud.$command").putExtra(ReadAloud.EXTRA_COMMAND, command),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    /** Tapping the notification: back to the app, on the page that is reading. */
    private fun openApp(): PendingIntent = PendingIntent.getActivity(
        this,
        ReadAloud.NOTIFICATION_ID,
        Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
}

/** The read-aloud notification's buttons, and its dismissal (stop). */
class ReadAloudReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val command = intent?.getStringExtra(ReadAloud.EXTRA_COMMAND) ?: return
        ReadAloud.command(context, command)
    }
}
