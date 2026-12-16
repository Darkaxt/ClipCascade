// android\app\src\main\java\com\clipcascade\SyncForegroundService.kt
package com.darkaxt.clipcascade

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.facebook.react.jstasks.HeadlessJsTaskEventListener
import java.util.concurrent.CopyOnWriteArraySet

/**
 * Owns the clipboard sync foreground service and the long-running JS runner.
 *
 * START_STICKY lets Android recreate the service after it kills the process
 * (for example for low memory); the recreated service starts the JS runner
 * itself from the persisted "wsIsRunning" preference, so no Activity, broadcast
 * or background service start is needed for recovery. When the JS runner ends
 * while sync is still enabled (a runtime failure rather than Stop), the runner
 * is started again with backoff.
 *
 * React Native's HeadlessJsTaskService is not used because its startTask holds
 * a partial wake lock until the service is destroyed, which for a service that
 * runs for days would keep the CPU awake permanently.
 */
class SyncForegroundService : Service(), HeadlessJsTaskEventListener {
    companion object {
        private const val TAG = "SyncForegroundService"
        const val TASK_NAME = "SyncForegroundService"
        const val EXTRA_LAUNCH_REASON = "launchReason"
        const val CHANNEL_ID = "ClipCascade_Foreground_Service"
        const val NOTIFICATION_ID = 0x0C1C
        private const val STARTUP_WAKE_LOCK_MS = 60_000L
        private const val MIN_RETRY_DELAY_MS = 15_000L
        private const val MAX_RETRY_DELAY_MS = 300_000L
        private const val HEALTHY_RUN_MS = 300_000L

        fun start(context: Context, reason: String): Boolean {
            return try {
                val intent = Intent(context, SyncForegroundService::class.java)
                    .putExtra(EXTRA_LAUNCH_REASON, reason)
                ContextCompat.startForegroundService(context, intent)
                Log.i(TAG, "Sync service start requested reason=$reason")
                true
            } catch (e: Exception) {
                // Android 12+ refuses foreground starts from the background
                // unless the app is exempt (battery optimisation off, boot,
                // package replaced, sticky restart).
                Log.e(TAG, "Sync service start refused reason=$reason", e)
                false
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, SyncForegroundService::class.java))
        }

        // An unreadable preference keeps the runner going; the JS runner reads
        // the same preference and stops itself when sync is really disabled.
        fun syncEnabled(context: Context): Boolean =
            try {
                AsyncStorageBridge(context).getValue("wsIsRunning") == "true"
            } catch (e: Exception) {
                Log.e(TAG, "Unable to read sync preference; assuming enabled", e)
                true
            }
    }

    private val handler = Handler(Looper.getMainLooper())
    private val activeTasks = CopyOnWriteArraySet<Int>()
    private var taskContext: HeadlessJsTaskContext? = null
    private var retryDelayMs = MIN_RETRY_DELAY_MS
    private var lastTaskStartedAt = 0L
    private var destroyed = false
    private val retryRunner = Runnable { retryOrStop() }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            enterForeground()
        } catch (e: Exception) {
            Log.e(TAG, "Unable to enter the foreground", e)
            stopSelf()
            return START_NOT_STICKY
        }
        val reason = intent?.getStringExtra(EXTRA_LAUNCH_REASON) ?: "STICKY_RESTART"
        if (!syncEnabled(this)) {
            Log.i(TAG, "Sync is disabled; not starting runner reason=$reason")
            stopSelf()
            return START_NOT_STICKY
        }
        handler.removeCallbacks(retryRunner)
        startRunner(reason)
        return START_STICKY
    }

    private fun enterForeground() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(CHANNEL_ID, "ClipCascade Monitor", NotificationManager.IMPORTANCE_DEFAULT)
            channel.setSound(null, null)
            manager.createNotificationChannel(channel)
        }
        val openApp = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val contentIntent = PendingIntent.getActivity(
            this, 0, openApp, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notification: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_small_icon)
            .setContentTitle("ClipCascade")
            .setContentText("Monitoring clipboard sync")
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(contentIntent)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
        } else {
            0
        }
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, type)
    }

    private fun startRunner(reason: String) {
        // Short, bounded wake lock: enough to bring up React Native on a cold
        // start; the runner itself waits on native timers, not a wake lock.
        try {
            val power = getSystemService(Context.POWER_SERVICE) as PowerManager
            power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ClipCascade:SyncStartup")
                .apply { setReferenceCounted(false) }
                .acquire(STARTUP_WAKE_LOCK_MS)
        } catch (e: Exception) {
            Log.w(TAG, "Startup wake lock unavailable", e)
        }
        val app = application as ReactApplication
        val config = HeadlessJsTaskConfig(
            TASK_NAME,
            Arguments.createMap().apply { putString(EXTRA_LAUNCH_REASON, reason) },
            0, // no timeout: the runner lives until Stop
            true
        )
        val current = currentReactContext(app)
        if (current != null) {
            invokeTask(current, config)
            return
        }
        val listener = object : ReactInstanceEventListener {
            override fun onReactContextInitialized(context: ReactContext) {
                removeListener(app, this)
                if (!destroyed) {
                    invokeTask(context, config)
                }
            }
        }
        if (BuildConfig.IS_NEW_ARCHITECTURE_ENABLED) {
            app.reactHost?.let { host ->
                host.addReactInstanceEventListener(listener)
                host.start()
            }
        } else {
            val manager = app.reactNativeHost.reactInstanceManager
            manager.addReactInstanceEventListener(listener)
            manager.createReactContextInBackground()
        }
    }

    private fun currentReactContext(app: ReactApplication): ReactContext? =
        if (BuildConfig.IS_NEW_ARCHITECTURE_ENABLED) {
            app.reactHost?.currentReactContext
        } else {
            app.reactNativeHost.reactInstanceManager.currentReactContext
        }

    private fun removeListener(app: ReactApplication, listener: ReactInstanceEventListener) {
        if (BuildConfig.IS_NEW_ARCHITECTURE_ENABLED) {
            app.reactHost?.removeReactInstanceEventListener(listener)
        } else {
            app.reactNativeHost.reactInstanceManager.removeReactInstanceEventListener(listener)
        }
    }

    private fun invokeTask(context: ReactContext, config: HeadlessJsTaskConfig) {
        handler.post {
            if (destroyed) return@post
            try {
                val tasks = HeadlessJsTaskContext.getInstance(context)
                if (taskContext !== tasks) {
                    taskContext?.removeTaskEventListener(this)
                    tasks.addTaskEventListener(this)
                    taskContext = tasks
                }
                val taskId = tasks.startTask(config)
                activeTasks.add(taskId)
                lastTaskStartedAt = SystemClock.elapsedRealtime()
                Log.i(TAG, "Sync runner started taskId=$taskId")
            } catch (e: Exception) {
                Log.e(TAG, "Unable to start sync runner", e)
                scheduleRetry()
            }
        }
    }

    override fun onHeadlessJsTaskStart(taskId: Int) = Unit

    override fun onHeadlessJsTaskFinish(taskId: Int) {
        if (!activeTasks.remove(taskId) || activeTasks.isNotEmpty()) {
            return
        }
        handler.post {
            if (destroyed || activeTasks.isNotEmpty()) return@post
            if (syncEnabled(this)) {
                // The runner ended without Stop: a runtime failure.
                Log.w(TAG, "Sync runner ended while sync is enabled; retrying")
                scheduleRetry()
            } else {
                Log.i(TAG, "Sync runner ended after Stop")
                stopSelf()
            }
        }
    }

    private fun scheduleRetry() {
        if (SystemClock.elapsedRealtime() - lastTaskStartedAt >= HEALTHY_RUN_MS) {
            retryDelayMs = MIN_RETRY_DELAY_MS
        }
        val delay = retryDelayMs
        retryDelayMs = (retryDelayMs * 2).coerceAtMost(MAX_RETRY_DELAY_MS)
        handler.removeCallbacks(retryRunner)
        handler.postDelayed(retryRunner, delay)
        Log.w(TAG, "Sync runner retry in ${delay}ms")
    }

    private fun retryOrStop() {
        if (destroyed) return
        if (syncEnabled(this)) {
            startRunner("RUNNER_RETRY")
        } else {
            stopSelf()
        }
    }

    override fun onDestroy() {
        destroyed = true
        handler.removeCallbacks(retryRunner)
        taskContext?.removeTaskEventListener(this)
        taskContext = null
        super.onDestroy()
    }
}
