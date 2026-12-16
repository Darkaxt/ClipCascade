// android\app\src\main\java\com\clipcascade\ClipboardListenerModule.kt
package com.darkaxt.clipcascade

import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.Manifest
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.BufferedReader
import java.io.InputStreamReader
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale


class ClipboardListenerModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
    private var clipboardManager: ClipboardManager =
        reactContext.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    private var listener: ClipboardManager.OnPrimaryClipChangedListener? = null
    private var isListening = false
    private var lastEmittedTime: Long = 0 // for clipboard listener debounce
    private var lastActivityStartTime: Long = 0 // for log cat monitoring  debounce
    private val debounceTime: Long = 0 // milliseconds (increase to debounce clipboard listener)
    private val activityDebounceTime: Long = 1000 // milliseconds (increase to debounce log cat monitoring)

    // logcat‐reader control. Each start gets its own reader, so a late
    // cleanup of an old reader can never stop or destroy its replacement.
    private class LogcatReader {
        @Volatile var stopped = false
        @Volatile var process: Process? = null
        var thread: Thread? = null

        fun stop() {
            stopped = true
            try { thread?.interrupt() } catch (_: Exception) {}
            try { process?.destroy() } catch (_: Exception) {}
        }
    }
    private var logcatReader: LogcatReader? = null
    

    override fun getName(): String {
        return "ClipboardListener"
    }

    @ReactMethod
    fun startListening() {
        if (isListening) {
            return
        }

        // 1) Clipboard listener
        listener = ClipboardManager.OnPrimaryClipChangedListener {
            val clip = clipboardManager.primaryClip
            if (clip != null && clip.itemCount > 0 && !ClipboardWriteOrigin.isLocal(
                    clip.description.extras?.getString(ClipboardWriteOrigin.EXTRA))) {

                val description = clip.description
                if (description != null) { 

                    val mimeType = description.getMimeType(0)
                    if (mimeType != null) {
                        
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

                        sendEventToJS(params)
                    }
                }
            }
        }
        clipboardManager.addPrimaryClipChangedListener(listener)
        isListening = true

        // 2) Logcat monitoring
        if (Build.VERSION.SDK_INT > Build.VERSION_CODES.P &&
            ContextCompat.checkSelfPermission(reactApplicationContext, Manifest.permission.READ_LOGS) == PackageManager.PERMISSION_GRANTED
        ) {
            logcatReader?.stop()
            val owned = LogcatReader()
            logcatReader = owned

            // Start a single dedicated thread
            owned.thread = Thread {
                try {
                    val timeStamp = SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.getDefault())
                        .format(Date())
                    val process = Runtime.getRuntime().exec(
                        arrayOf("logcat", "-T", timeStamp, "ClipboardService:E", "*:S")
                    )
                    owned.process = process
                    if (owned.stopped) {
                        process.destroy()
                        return@Thread
                    }
                    val reader = BufferedReader(InputStreamReader(process.inputStream))
                    var line: String? = null
                    reader.use { br ->
                        while (!owned.stopped && br.readLine().also { line = it } != null) {
                            if (line!!.contains(BuildConfig.APPLICATION_ID)) {
                                val currentTime = System.currentTimeMillis()
                                if (currentTime - lastActivityStartTime > activityDebounceTime) {
                                    lastActivityStartTime = currentTime
                                    // launch the floating activity
                                    reactApplicationContext.startActivity(
                                        ClipboardFloatingActivity.getIntent(reactApplicationContext)
                                    )
                                }
                            }
                        }
                    }
                } catch (e: Exception) {
                    if (!owned.stopped) e.printStackTrace()
                } finally {
                    try {
                        owned.process?.destroy()
                    } catch (_: Exception) {}
                }
            }.apply {
                isDaemon = true
                start()
            }
        }
    }

    @ReactMethod
    fun stopListening() {
        // 1) Remove clipboard listener
        listener?.let {
            clipboardManager.removePrimaryClipChangedListener(it)
            listener = null
            isListening = false
        }

        // 2) Tear down this module's current logcat reader only
        logcatReader?.stop()
        logcatReader = null
    }


    private fun sendEventToJS(params: WritableMap) {
        val currentTime = System.currentTimeMillis()
        if (currentTime - lastEmittedTime > debounceTime) {
            lastEmittedTime = currentTime
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit("onClipboardChange", params)
        }
    }

    @ReactMethod
    fun addListener(type: String?) {
        // Required for RN built-in Event Emitter Calls.
    }

    @ReactMethod
    fun removeListeners(type: Int?) {
        // Required for RN built-in Event Emitter Calls.
    }
}

