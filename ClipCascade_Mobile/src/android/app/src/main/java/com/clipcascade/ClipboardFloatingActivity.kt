// android\app\src\main\java\com\clipcascade\ClipboardFloatingActivity.kt
package com.darkaxt.clipcascade

import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.util.Log
import android.view.LayoutInflater
import android.view.View
import android.view.ViewTreeObserver
import android.view.WindowManager
import androidx.appcompat.app.AppCompatActivity
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.ReactInstanceManager
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.WritableMap

class ClipboardFloatingActivity : AppCompatActivity() {

    private lateinit var windowManager: WindowManager
    private lateinit var floatingView: View
    private lateinit var clipboardManager: ClipboardManager
    private var reactContext: ReactContext? = null
    private var isViewAttached = false
    private lateinit var globalLayoutListener: ViewTreeObserver.OnGlobalLayoutListener

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        clipboardManager = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        reactContext = getReactContext()

        // Overlay calls throw when the overlay permission was revoked or the
        // window token is gone; on the main thread that would kill the whole
        // process, sync service included.
        try {
            createFloatingView()
            makeFloatingViewInFocus()
        } catch (e: Exception) {
            Log.w(TAG, "Floating clipboard reader unavailable", e)
            removeFloatingView()
            return
        }

        globalLayoutListener = object : ViewTreeObserver.OnGlobalLayoutListener {
            override fun onGlobalLayout() {
                try {
                    floatingView.viewTreeObserver.removeOnGlobalLayoutListener(this)
                    getClipboardContent()
                } catch (e: Exception) {
                    Log.w(TAG, "Floating clipboard read failed", e)
                } finally {
                    try {
                        makeFloatingViewOutOfFocus()
                    } catch (e: Exception) {
                        Log.w(TAG, "Unable to release overlay focus", e)
                    }
                    removeFloatingView()
                }
            }
        }

        floatingView.viewTreeObserver.addOnGlobalLayoutListener(globalLayoutListener)
    }

    private fun createFloatingView() {
        val inflater = getSystemService(Context.LAYOUT_INFLATER_SERVICE) as LayoutInflater
        floatingView = inflater.inflate(R.layout.floating_view_layout, null)
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH,
            android.graphics.PixelFormat.TRANSLUCENT
        ).apply {
            x = 0
            y = 0
        }
        windowManager.addView(floatingView, params)
        isViewAttached = true
    }

    private fun getClipboardContent() {
        val clip = clipboardManager.primaryClip
        // Our own writes (received items) carry the local marker: never echo them back.
        if (clip != null && clip.itemCount > 0 && !ClipboardWriteOrigin.isLocal(
                clip.description?.extras?.getString(ClipboardWriteOrigin.EXTRA))) {

            val description = clip.description
            if (description == null) {
                return
            }

            val mimeType = description.getMimeType(0)
            if (mimeType == null) {
                return
            }

            val item = clip.getItemAt(0)
            val params: WritableMap = Arguments.createMap()
            
            if (mimeType.startsWith("text/") && item.text != null) {
                // Text
                params.putString("content", item.text.toString())
                params.putString("type", "text")
            }
            else if (mimeType.startsWith("image/") && item.uri != null) {
                // Image
                params.putString("content", item.uri.toString())
                params.putString("type", "image")
            }
            else if (item.uri != null) {
                // Files
                params.putString("content", item.uri.toString())
                params.putString("type", "files")
            }

            // Emit event to JS
            reactContext
                ?.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                ?.emit("onClipboardChange", params) 
        }
    }

    private fun makeFloatingViewInFocus() {
        if (isViewAttached) {
            val params = floatingView.layoutParams as WindowManager.LayoutParams
            params.flags = params.flags and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE.inv()
            windowManager.updateViewLayout(floatingView, params)
        }
    }

    private fun makeFloatingViewOutOfFocus() {
        if (isViewAttached) {
            val params = floatingView.layoutParams as WindowManager.LayoutParams
            params.flags = params.flags or WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
            windowManager.updateViewLayout(floatingView, params)
        }
    }

    private fun getReactContext(): ReactContext? =
        try {
            val reactInstanceManager: ReactInstanceManager =
                (applicationContext as MainApplication).reactNativeHost.reactInstanceManager
            reactInstanceManager.currentReactContext
        } catch (e: Exception) {
            Log.w(TAG, "React context unavailable", e)
            null
        }

    private fun removeFloatingView() {
        if (isViewAttached) {
            try {
                floatingView.viewTreeObserver.removeOnGlobalLayoutListener(globalLayoutListener)
            } catch (_: Exception) {}

            try {
                windowManager.removeViewImmediate(floatingView)
            } catch (e: Exception) {
                Log.w(TAG, "Unable to remove floating view", e)
            }
            isViewAttached = false
        }
        if (!isFinishing) {
            finish()
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        removeFloatingView()
    }

    companion object {
        private const val TAG = "ClipboardFloating"

        fun getIntent(context: Context): Intent {
            return Intent(context.applicationContext, ClipboardFloatingActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_CLEAR_TASK or
                        Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS
            }
        }
    }
}
