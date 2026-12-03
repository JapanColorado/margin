package dev.russell.margin

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * The daily reminder ("12 questions are waiting in Practice", at the time set in the web UI's
 * Settings), in place of Web Push (a WebView has none).
 *
 * The server decides, as it does for Web Push (src/margin/push.py): GET /api/push/due names the
 * slots whose time has come, with a kind, a count and a book id, and when the next slot starts.
 * It leaves out a day whose practice is already done (the daily goal met) or has nothing waiting.
 * The app wakes at that time (an alarm), asks, shows each slot once with the service worker's
 * fixed words, and sets the next alarm. A periodic job every half hour is the safety net (a
 * missed alarm, a server that was off, times changed on another device), and opening the app asks
 * again. A slot is due for 20 minutes, so a late wake-up still shows it; after that it is skipped,
 * as on the server.
 *
 * The polls carry the WebView's Cloudflare Access login. When it has expired (a month after the
 * last sign-in), polls are refused until Margin is opened and signed in again; the first refusal
 * says so in one notification, and nothing more is shown until a poll gets through.
 */
object Reminders {
    private const val TAG = "MarginReminders"
    private const val CHANNEL = "reminders"
    private const val PERIODIC = "margin-poll"
    private const val RETRY = "margin-poll-retry"

    private const val SIGNED_OUT_TAG = "margin-signed-out"

    private fun id(kind: String) = when (kind) {
        "reminder" -> 1
        "signed-out" -> 4
        else -> 3
    }

    /** Make sure the safety net runs and ask now (a background thread). Call at start and on resume. */
    fun start(context: Context) {
        val app = context.applicationContext
        val config = Config(app)
        val work = WorkManager.getInstance(app)
        if (!config.configured || !config.notify) {
            work.cancelUniqueWork(PERIODIC)
            cancelAlarm(app)
            return
        }
        work.enqueueUniquePeriodicWork(
            PERIODIC,
            ExistingPeriodicWorkPolicy.KEEP,
            PeriodicWorkRequestBuilder<PollWorker>(30, TimeUnit.MINUTES).setConstraints(online()).build(),
        )
        Thread { poll(app) }.start()
    }

    private fun online() = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    /** Ask again soon when a poll could not reach the server (once the network is up). */
    fun retryLater(context: Context) {
        WorkManager.getInstance(context).enqueueUniqueWork(
            RETRY,
            ExistingWorkPolicy.REPLACE,
            OneTimeWorkRequestBuilder<PollWorker>().setConstraints(online()).setInitialDelay(1, TimeUnit.MINUTES).build(),
        )
    }

    /**
     * Ask the server what is due, show what has not been shown, set the alarm for the next slot.
     * Returns false when the server could not be asked. Serialised, so two wake-ups at once
     * cannot show a slot twice.
     */
    @Synchronized
    fun poll(context: Context): Boolean {
        val config = Config(context)
        val server = config.server ?: return true
        if (!config.configured || !config.notify) return true // not set up (yet): a job left from an earlier version asks nothing
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return true
        val due = try {
            ServerApi(server, config.token).due()
        } catch (e: ServerApi.SignedOut) {
            Log.i(TAG, "poll refused: the Access login has expired")
            if (!config.signedOutNoticeShown) {
                showSignedOut(context)
                config.signedOutNoticeShown = true
            }
            return true // asking again soon cannot help; opening the app can
        } catch (e: Exception) {
            Log.i(TAG, "poll failed: $e")
            return false
        }
        if (config.signedOutNoticeShown) {
            config.signedOutNoticeShown = false
            NotificationManagerCompat.from(context).cancel(SIGNED_OUT_TAG, id("signed-out"))
        }
        var shown = config.shownSlots
        for (d in due.due) {
            val key = "${d.kind} ${d.slot}"
            if (key in shown) continue
            // A slot with nothing waiting is spent all the same, as on the server: it fires once.
            if (d.n > 0) show(context, d.kind, d.n)
            shown = rememberSlot(shown, key)
        }
        config.shownSlots = shown
        val next = due.nextAtMillis
        if (next == null) cancelAlarm(context) else setAlarm(context, alarmAt(next, System.currentTimeMillis()))
        return true
    }

    private fun alarmIntent(context: Context) = PendingIntent.getBroadcast(
        context, 0, Intent(context, ReminderReceiver::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun setAlarm(context: Context, at: Long) {
        val alarms = context.getSystemService(AlarmManager::class.java)
        // Within five minutes of the slot is well inside its 20-minute window, and an inexact
        // window needs no exact-alarm permission. It fires in Doze too.
        alarms.setWindow(AlarmManager.RTC_WAKEUP, at, 5 * 60_000L, alarmIntent(context))
        Log.i(TAG, "next poll at $at")
    }

    private fun cancelAlarm(context: Context) {
        context.getSystemService(AlarmManager::class.java).cancel(alarmIntent(context))
    }

    /** One notification: the fixed words for its kind and count, and where a tap goes. */
    fun show(context: Context, kind: String, n: Int) {
        val ping = wording(kind, n)
        notify(context, ping.tag, id(kind), ping.body, ping.path)
    }

    /** The reminders have stopped because the sign-in expired: one notification that opens the app (and its login). */
    private fun showSignedOut(context: Context) =
        notify(context, SIGNED_OUT_TAG, id("signed-out"), "Reminders are paused: open Margin and sign in again", "/today")

    private fun notify(context: Context, tag: String, id: Int, body: String, path: String) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "Daily reminder", NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = "Once a day, at the time set in Settings: how many questions are waiting in Practice"
            },
        )
        val open = PendingIntent.getActivity(
            context,
            id,
            Intent(context, MainActivity::class.java).setAction(MainActivity.ACTION_OPEN).putExtra(MainActivity.EXTRA_PATH, path)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val note = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("Margin")
            .setContentText(body)
            .setContentIntent(open)
            .setAutoCancel(true)
            .build()
        try {
            manager.notify(tag, id, note)
        } catch (_: SecurityException) {
            // notifications not allowed
        }
    }
}

class PollWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result = if (Reminders.poll(applicationContext)) Result.success() else Result.retry()
}

/** The alarm for a slot: ask the server now; if it cannot be reached, try again once the network is up. */
class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val pending = goAsync()
        val app = context.applicationContext
        Thread {
            try {
                if (!Reminders.poll(app)) Reminders.retryLater(app)
            } finally {
                pending.finish()
            }
        }.start()
    }
}

/** Alarms do not survive a reboot or an update of the app: set them again. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action == Intent.ACTION_BOOT_COMPLETED || intent?.action == Intent.ACTION_MY_PACKAGE_REPLACED) Reminders.start(context)
    }
}
