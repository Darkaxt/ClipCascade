// android\app\src\main\java\com\clipcascade\BootReceiver.kt
package com.darkaxt.clipcascade

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

// Boot and app update are exempt from Android's background foreground-service
// start limits, so the sync service is started directly from here.
class BootReceiver : BroadcastReceiver() {
    companion object {
        private const val TAG = "BootReceiver"
    }

    override fun onReceive(context: Context, intent: Intent) {
        try {
            when (intent.action) {
                Intent.ACTION_BOOT_COMPLETED -> {
                    val bridge = AsyncStorageBridge(context)
                    if (bridge.getValue("relaunch_on_boot") == "true" &&
                        bridge.getValue("wsIsRunning") == "true") {
                        SyncForegroundService.start(context, "BOOT_COMPLETED")
                    } else {
                        Log.i(TAG, "Boot relaunch disabled or sync stopped")
                    }
                }
                Intent.ACTION_MY_PACKAGE_REPLACED -> {
                    if (AsyncStorageBridge(context).getValue("wsIsRunning") == "true") {
                        SyncForegroundService.start(context, "PACKAGE_REPLACED")
                    } else {
                        Log.i(TAG, "Sync stopped; not restarting after update")
                    }
                }
            }
        } catch (e: Exception) {
            // A receiver exception would crash the process; the watchdog
            // retries later.
            Log.e(TAG, "Unable to restart sync for ${intent.action}", e)
        }
    }
}
