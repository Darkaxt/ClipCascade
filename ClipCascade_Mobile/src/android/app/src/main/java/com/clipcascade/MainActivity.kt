// android\app\src\main\java\com\clipcascade\MainActivity.kt
package com.darkaxt.clipcascade

import android.content.Intent
import android.os.Bundle
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.bridge.ReactContext
import com.facebook.react.ReactInstanceManager
import com.facebook.react.devsupport.interfaces.DevSupportManager
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.defaults.DefaultReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import android.widget.Toast
import android.util.Log
import android.net.Uri
import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat


class MainActivity : ReactActivity() {
    companion object {
        const val TAG = "ClipCascade"
        const val WORK_NAME = PeriodicRecovery.WORK_NAME
    }

    /**
    * Returns the name of the main component registered from JavaScript. This is used to schedule
    * rendering of the component.
    */
    override fun getMainComponentName(): String = "ClipCascade"

    /**
    * Returns the instance of the [ReactActivityDelegate]. We use [DefaultReactActivityDelegate]
    * which allows you to enable New Architecture with a single boolean flags [fabricEnabled]
    */
    override fun createReactActivityDelegate(): ReactActivityDelegate =
      DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Android 15 draws edge-to-edge; reserve navigation/cutout space for controls.
        // Status-bar space is already reserved by the React Native root.
        val content = findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val safe = insets.getInsets(WindowInsetsCompat.Type.navigationBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(safe.left, 0, safe.right, safe.bottom)
            insets
        }
        ViewCompat.requestApplyInsets(content)
        // A recreated activity (fold/unfold, rotation) gets the same intent
        // again; only a fresh launch carries a new share.
        if (savedInstanceState == null) {
            intent?.let { handleIntent(it) }
        }

        try{
            val bridgeData = AsyncStorageBridge(applicationContext)
            val enablePeriodicChecks = bridgeData.getValue("enable_periodic_checks")?.toBoolean() ?: true
            if(enablePeriodicChecks) { 
                PeriodicRecovery.ensureScheduled(applicationContext)
                if(ScheduleService.hasNotificationPermission(applicationContext) == true) {
                    ScheduleService.removeNotificationIfPresent(applicationContext)
                }
            } else {
                PeriodicRecovery.cancel(applicationContext)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error scheduling job", e)
        }
    }

    override fun onPause() {
        super.onPause()
        val rm: ReactInstanceManager = reactNativeHost.reactInstanceManager
        val dsm: DevSupportManager = rm.devSupportManager
        if (dsm.devSupportEnabled) {
          dsm.hideRedboxDialog()
        }
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        setIntent(intent)
        intent?.let { handleIntent(it) }
    }

    private fun handleIntent(intent: Intent) {
        // Handle single shared text
        if (Intent.ACTION_SEND == intent.action && "text/plain" == intent.type) {
            val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT)
            sharedText?.let {
                enqueueShare("SHARED_TEXT", "text", it)
            }
        }

        // Handle text via text-selection popup (PROCESS_TEXT)
        else if (Intent.ACTION_PROCESS_TEXT == intent.action && "text/plain" == intent.type) {
            val sharedText = intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)
            sharedText?.let {
                enqueueShare("SHARED_TEXT", "text", it.toString())
            }
        }

        // Handle single image
        else if (Intent.ACTION_SEND == intent.action && intent.type?.startsWith("image/") == true) {
            val imageUri = intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
            imageUri?.let {
                enqueueShare("SHARED_IMAGE", "image", it.toString())
            }
        }
        
        // Handle single file (any type)
        else if (Intent.ACTION_SEND == intent.action && intent.type != null) {
            val fileUri = intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
            fileUri?.let {
                enqueueShare("SHARED_FILES", "files", it.toString())
            }
        }

        // Handle multiple files (any type)
        else if (Intent.ACTION_SEND_MULTIPLE == intent.action && intent.type != null) {
            val fileUris = intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
            fileUris?.let {
                val uriList = it.map(Uri::toString).joinToString(",")
                enqueueShare("SHARED_FILES", "files", uriList)
            }
        }

        // custom notification action
        if ("com.darkaxt.clipcascade.NOTIFICATION_ACTION" == intent.action) {
            val action = intent.getStringExtra("action")
            if (action == "foreground_service_stopped_running") {
                try {
                    AsyncStorageBridge(applicationContext)
                        .setValue("foreground_service_stopped_running", "true")
                } catch (e: Exception) {
                    Log.e(TAG, "Error connecting/initializing values to AsyncStorageBridge", e)
                }
            }
        }
    }

    // Queue a share for the sync runner, which takes it once its listeners are
    // ready (cold start included). With sync off nothing would send it, so say
    // so instead of dropping it silently.
    private fun enqueueShare(eventName: String, key: String, value: String) {
        if (!SyncForegroundService.syncEnabled(applicationContext)) {
            Toast.makeText(applicationContext, "ClipCascade sync is off: share not sent", Toast.LENGTH_LONG).show()
            return
        }
        PendingShares.add(eventName, key, value)
        val reactContext = reactInstanceManager.currentReactContext
        try {
            reactContext
                ?.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                ?.emit("SHARED_PENDING", null)
        } catch (e: Exception) {
            // The runner takes the queue when it starts.
            Log.w(TAG, "Unable to signal a pending share", e)
        }
    }
}
