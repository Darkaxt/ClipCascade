package com.darkaxt.clipcascade

import android.content.ClipData
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.IBinder
import android.os.Parcel
import android.os.SystemClock
import android.os.UserHandle
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import rikka.shizuku.Shizuku
import rikka.shizuku.ShizukuBinderWrapper
import rikka.shizuku.SystemServiceHelper
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Method
import java.util.concurrent.atomic.AtomicBoolean

class ShizukuClipboardModule(
    reactContext: ReactApplicationContext
) : ReactContextBaseJavaModule(reactContext) {

    companion object {
        private const val TAG = "ShizukuClipboard"
        private const val REQUEST_CODE = 4217
        private const val POLL_INTERVAL_MS = 750L
        private const val STARTUP_READ_ATTEMPTS = 3
        private const val STARTUP_RETRY_DELAY_MS = 500L
        private const val MAX_CONSECUTIVE_POLL_FAILURES = 5
        private const val MIN_READ_BACKOFF_MS = 5_000L
        private const val MAX_READ_BACKOFF_MS = 300_000L

        private const val STATUS_PERMISSION_PENDING = "permission_pending"
        private const val STATUS_NOT_AUTHORIZED = "not_authorized"
        private const val STATUS_CONNECTED = "connected"
        private const val STATUS_DISCONNECTED = "disconnected"
        private const val STATUS_UNSUPPORTED = "unsupported"

        private const val ICLIPBOARD_DESCRIPTOR = "android.content.IClipboard"
        private const val TRANSACTION_GET_PRIMARY_CLIP = IBinder.FIRST_CALL_TRANSACTION + 3
        private const val SHELL_PACKAGE = "com.android.shell"
    }

    private val listening = AtomicBoolean(false)
    @Volatile private var pollThread: Thread? = null
    private val observations = ClipboardObservationTracker()
    private data class Snapshot(val event: WritableMap, val timestamp: Long)
    @Volatile private var lastStatus: String = STATUS_DISCONNECTED
    @Volatile private var permissionRequestPending: Boolean = false
    // After a transient read failure the backend reports "disconnected" until
    // this time, so the JS side retries once per backoff step instead of
    // every loop tick.
    @Volatile private var transientReadFailures = 0
    @Volatile private var readRetryAtMs = 0L

    private val binderReceivedListener = Shizuku.OnBinderReceivedListener {
        emitStatusIfChanged(resolveStatus())
    }

    private val binderDeadListener = Shizuku.OnBinderDeadListener {
        permissionRequestPending = false
        emitStatusIfChanged(STATUS_DISCONNECTED)
        stopListeningInternal(joinThread = false)
    }

    private val permissionResultListener =
        Shizuku.OnRequestPermissionResultListener { requestCode, grantResult ->
            if (requestCode == REQUEST_CODE) {
                permissionRequestPending = false
                val status = if (grantResult == PackageManager.PERMISSION_GRANTED) {
                    STATUS_CONNECTED
                } else {
                    STATUS_NOT_AUTHORIZED
                }
                emitStatusIfChanged(status)
            }
        }

    init {
        try {
            Shizuku.addBinderReceivedListenerSticky(binderReceivedListener)
            Shizuku.addBinderDeadListener(binderDeadListener)
            Shizuku.addRequestPermissionResultListener(permissionResultListener)
        } catch (e: Throwable) {
            Log.w(TAG, "Unable to register Shizuku listeners", e)
        }
    }

    override fun getName(): String {
        return "ShizukuClipboard"
    }

    @ReactMethod
    fun getStatus(promise: Promise) {
        promise.resolve(buildStatusMap(resolveStatus()))
    }

    @ReactMethod
    fun requestPermission(promise: Promise) {
        val status = resolveStatus()
        if (status == STATUS_CONNECTED) {
            promise.resolve(buildStatusMap(status))
            return
        }

        if (status != STATUS_NOT_AUTHORIZED) {
            promise.resolve(buildStatusMap(status))
            return
        }

        try {
            permissionRequestPending = true
            Shizuku.requestPermission(REQUEST_CODE)
            val result = buildStatusMap(STATUS_PERMISSION_PENDING)
            result.putBoolean("requested", true)
            promise.resolve(result)
        } catch (e: Throwable) {
            permissionRequestPending = false
            promise.reject("SHIZUKU_PERMISSION_ERROR", "Unable to request Shizuku permission", e)
        }
    }

    @ReactMethod
    fun startListening(promise: Promise) {
        val status = resolveStatus()
        if (status != STATUS_CONNECTED) {
            val result = buildStatusMap(status)
            result.putBoolean("started", false)
            promise.resolve(result)
            return
        }

        if (listening.getAndSet(true)) {
            val result = buildStatusMap(STATUS_CONNECTED)
            result.putBoolean("started", true)
            promise.resolve(result)
            return
        }

        val initialEvent = try {
            readClipboardEventWithRetry()
        } catch (e: Throwable) {
            val failureStatus = readFailureStatus(e)
            Log.w(TAG, "Shizuku clipboard startup read failed status=$failureStatus", e)
            listening.set(false)
            emitStatusIfChanged(failureStatus)
            val result = buildStatusMap(failureStatus)
            result.putBoolean("started", false)
            promise.resolve(result)
            return
        }
        noteReadSuccess()

        // A binder death during the startup read cleared `listening`. A binder
        // that has come back since reports "connected", but nothing is polling:
        // reject this start so the caller starts afresh.
        if (!listening.get()) {
            Log.w(TAG, "Shizuku clipboard start invalidated by a binder death during startup")
            val result = buildStatusMap(STATUS_DISCONNECTED)
            result.putBoolean("started", false)
            promise.resolve(result)
            return
        }

        observations.seed(initialEvent?.let { buildEventSignature(it.event) }, initialEvent?.timestamp ?: 0)
        lastStatus = STATUS_CONNECTED
        pollThread = Thread {
            pollClipboardLoop()
        }.apply {
            name = "ClipCascade-ShizukuClipboard"
            isDaemon = true
            start()
        }

        val result = buildStatusMap(STATUS_CONNECTED)
        result.putBoolean("started", true)
        promise.resolve(result)
    }

    @ReactMethod
    fun stopListening(promise: Promise) {
        stopListeningInternal()
        promise.resolve(true)
    }

    @ReactMethod
    fun addListener(type: String?) {
        // Required for React Native NativeEventEmitter.
    }

    @ReactMethod
    fun removeListeners(type: Int?) {
        // Required for React Native NativeEventEmitter.
    }

    override fun invalidate() {
        super.invalidate()
        stopListeningInternal()
        try {
            Shizuku.removeBinderReceivedListener(binderReceivedListener)
            Shizuku.removeBinderDeadListener(binderDeadListener)
            Shizuku.removeRequestPermissionResultListener(permissionResultListener)
        } catch (e: Throwable) {
            Log.w(TAG, "Unable to unregister Shizuku listeners", e)
        }
    }

    // One failed binder call (a busy system_server, a transient Shizuku
    // restart) must not disable capture for the rest of the run.
    private fun readClipboardEventWithRetry(): Snapshot? {
        var lastError: Throwable? = null
        repeat(STARTUP_READ_ATTEMPTS) { attempt ->
            try {
                return readClipboardEvent()
            } catch (e: Throwable) {
                lastError = e
                Log.w(TAG, "Shizuku clipboard startup read failed attempt=${attempt + 1}", e)
                if (attempt + 1 < STARTUP_READ_ATTEMPTS) {
                    Thread.sleep(STARTUP_RETRY_DELAY_MS)
                }
            }
        }
        throw lastError ?: IllegalStateException("Shizuku clipboard read failed")
    }

    private fun pollClipboardLoop() {
        var consecutiveFailures = 0
        while (listening.get()) {
            val status = resolveStatus()
            if (status != STATUS_CONNECTED) {
                emitStatusIfChanged(status)
                stopListeningInternal(joinThread = false)
                return
            }

            try {
                val snapshot = readClipboardEvent()
                consecutiveFailures = 0
                noteReadSuccess()
                if (observations.observe(snapshot?.let { buildEventSignature(it.event) }, snapshot?.timestamp ?: 0)) {
                    sendEventToJS("onClipboardChange", snapshot!!.event)
                }
            } catch (e: Throwable) {
                consecutiveFailures += 1
                Log.w(TAG, "Shizuku clipboard polling failed consecutive=$consecutiveFailures", e)
                if (consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
                    emitStatusIfChanged(readFailureStatus(e))
                    stopListeningInternal(joinThread = false)
                    return
                }
            }

            try {
                Thread.sleep(POLL_INTERVAL_MS)
            } catch (_: InterruptedException) {
                return
            }
        }
    }

    // Only a missing clipboard API means this device can never be read through
    // Shizuku. Anything else (a dead or busy binder, a restarting Shizuku, a
    // refused call) is transient: report "disconnected" and back off, so
    // capture resumes once reads work again.
    private fun isIncompatible(error: Throwable): Boolean {
        val cause = if (error is InvocationTargetException) error.targetException ?: error else error
        return cause is NoSuchMethodException ||
            cause is NoSuchFieldException ||
            cause is ClassNotFoundException ||
            cause is UnsupportedOperationException ||
            cause is LinkageError
    }

    private fun readFailureStatus(error: Throwable): String {
        if (isIncompatible(error)) {
            return STATUS_UNSUPPORTED
        }
        transientReadFailures += 1
        val step = (transientReadFailures - 1).coerceIn(0, 6)
        val delay = (MIN_READ_BACKOFF_MS shl step).coerceAtMost(MAX_READ_BACKOFF_MS)
        readRetryAtMs = SystemClock.elapsedRealtime() + delay
        Log.w(TAG, "Transient Shizuku clipboard read failure; retry in ${delay}ms")
        return STATUS_DISCONNECTED
    }

    private fun noteReadSuccess() {
        transientReadFailures = 0
        readRetryAtMs = 0L
    }

    private fun stopListeningInternal(joinThread: Boolean = true) {
        listening.set(false)
        val thread = pollThread
        if (joinThread && thread != null && thread != Thread.currentThread()) {
            try {
                thread.interrupt()
                thread.join(250)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        } else {
            thread?.interrupt()
        }
        pollThread = null
    }

    private fun resolveStatus(): String {
        return try {
            if (!Shizuku.pingBinder()) {
                STATUS_DISCONNECTED
            } else if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
                if (permissionRequestPending) STATUS_PERMISSION_PENDING else STATUS_NOT_AUTHORIZED
            } else {
                permissionRequestPending = false
                if (SystemClock.elapsedRealtime() < readRetryAtMs) STATUS_DISCONNECTED else STATUS_CONNECTED
            }
        } catch (e: SecurityException) {
            if (permissionRequestPending) STATUS_PERMISSION_PENDING else STATUS_NOT_AUTHORIZED
        } catch (e: UnsupportedOperationException) {
            STATUS_UNSUPPORTED
        } catch (e: Throwable) {
            STATUS_DISCONNECTED
        }
    }

    private fun buildStatusMap(status: String): WritableMap {
        val result = Arguments.createMap()
        result.putString("status", status)
        try {
            if (Shizuku.pingBinder()) {
                result.putInt("version", Shizuku.getVersion())
                result.putInt("uid", Shizuku.getUid())
            }
        } catch (_: Throwable) {
            // Optional metadata only.
        }
        return result
    }

    private fun readClipboardEvent(): Snapshot? {
        val rawBinder = SystemServiceHelper.getSystemService(Context.CLIPBOARD_SERVICE)
            ?: throw IllegalStateException("Clipboard service unavailable")
        val clip = invokeGetPrimaryClip(rawBinder) ?: return null
        if (ClipboardWriteOrigin.isLocal(clip.description.extras?.getString(ClipboardWriteOrigin.EXTRA))) {
            return null
        }
        return clipDataToEvent(clip)?.let { Snapshot(it, clip.description.timestamp) }
    }

    private fun invokeGetPrimaryClip(rawBinder: IBinder): ClipData? {
        val binder = ShizukuBinderWrapper(rawBinder)
        return try {
            invokeGetPrimaryClipViaBinder(binder)
        } catch (binderError: Throwable) {
            Log.w(TAG, "Direct Shizuku clipboard binder call failed; trying reflective fallback", binderError)
            try {
                invokeGetPrimaryClipReflectively(binder)
            } catch (reflectiveError: Throwable) {
                // Unsupported only when both paths lack the API; a transient
                // failure of either path is reported as transient.
                if (isIncompatible(binderError)) throw reflectiveError
                binderError.addSuppressed(reflectiveError)
                throw binderError
            }
        }
    }

    private fun invokeGetPrimaryClipViaBinder(binder: IBinder): ClipData? {
        val data = Parcel.obtain()
        val reply = Parcel.obtain()
        return try {
            data.writeInterfaceToken(ICLIPBOARD_DESCRIPTOR)
            data.writeString(SHELL_PACKAGE)
            data.writeString(null)
            ShizukuClipboardBinderContract.getPrimaryClipIntArguments(
                sdkInt = Build.VERSION.SDK_INT,
                userId = currentUserId()
            ).forEach(data::writeInt)

            if (!binder.transact(TRANSACTION_GET_PRIMARY_CLIP, data, reply, 0)) {
                throw NoSuchMethodException("IClipboard.getPrimaryClip transaction unavailable")
            }
            reply.readException()
            readClipDataFromReply(reply)
        } finally {
            reply.recycle()
            data.recycle()
        }
    }

    private fun readClipDataFromReply(reply: Parcel): ClipData? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            reply.readTypedObject(ClipData.CREATOR)
        } else {
            @Suppress("DEPRECATION")
            if (reply.readInt() != 0) ClipData.CREATOR.createFromParcel(reply) else null
        }
    }

    private fun invokeGetPrimaryClipReflectively(binder: IBinder): ClipData? {
        val stubClass = Class.forName("android.content.IClipboard\$Stub")
        val asInterface = stubClass.getMethod("asInterface", IBinder::class.java)
        val clipboardService = asInterface.invoke(null, binder)
            ?: throw IllegalStateException("Clipboard interface unavailable")
        return invokeGetPrimaryClipReflectively(clipboardService)
    }

    private fun invokeGetPrimaryClipReflectively(clipboardService: Any): ClipData? {
        val clipboardClass = Class.forName("android.content.IClipboard")
        val methods = clipboardMethods(clipboardService, clipboardClass)
            .filter { it.name == "getPrimaryClip" }
            .sortedByDescending { it.parameterTypes.size }
        var lastError: Throwable? = null

        for (method in methods) {
            try {
                method.isAccessible = true
                val args = buildGetPrimaryClipArgs(method.parameterTypes)
                return method.invoke(clipboardService, *args) as? ClipData
            } catch (e: InvocationTargetException) {
                lastError = e.targetException ?: e
            } catch (e: Throwable) {
                lastError = e
            }
        }

        throw lastError ?: NoSuchMethodException("IClipboard.getPrimaryClip")
    }

    private fun clipboardMethods(clipboardService: Any, clipboardClass: Class<*>): List<Method> {
        val allMethods = mutableListOf<Method>()
        allMethods.addAll(clipboardService.javaClass.methods)
        allMethods.addAll(clipboardService.javaClass.declaredMethods)
        allMethods.addAll(clipboardClass.methods)
        allMethods.addAll(clipboardClass.declaredMethods)
        return allMethods.distinctBy { method ->
            method.name + method.parameterTypes.joinToString(prefix = "(", postfix = ")") { it.name }
        }
    }

    private fun buildGetPrimaryClipArgs(parameterTypes: Array<Class<*>>): Array<Any?> {
        var stringIndex = 0
        var intIndex = 0
        return Array(parameterTypes.size) { index ->
            val type = parameterTypes[index]
            when {
                type == String::class.java -> {
                    if (stringIndex++ == 0) {
                        "com.android.shell"
                    } else {
                        null
                    }
                }
                type == Int::class.javaPrimitiveType || type == java.lang.Integer::class.java -> {
                    if (intIndex++ == 0) {
                        currentUserId()
                    } else {
                        0
                    }
                }
                type == Boolean::class.javaPrimitiveType || type == java.lang.Boolean::class.java -> false
                type.name == "android.content.AttributionSource" -> buildAttributionSource()
                else -> null
            }
        }
    }

    private fun buildAttributionSource(): Any? {
        return try {
            val builderClass = Class.forName("android.content.AttributionSource\$Builder")
            val builder = builderClass
                .getConstructor(Int::class.javaPrimitiveType)
                .newInstance(android.os.Process.SHELL_UID)
            builderClass
                .getMethod("setPackageName", String::class.java)
                .invoke(builder, "com.android.shell")
            builderClass.getMethod("build").invoke(builder)
        } catch (e: Throwable) {
            Log.w(TAG, "Unable to build AttributionSource for clipboard call", e)
            null
        }
    }

    private fun clipDataToEvent(clip: ClipData): WritableMap? {
        if (clip.itemCount <= 0) {
            return null
        }

        val description = clip.description
        val mimeTypes = mutableListOf<String>()
        for (i in 0 until description.mimeTypeCount) {
            mimeTypes.add(description.getMimeType(i) ?: "")
        }

        val firstItem = clip.getItemAt(0)
        val text = firstItem.text?.toString()
        if (text != null && (mimeTypes.any { it.startsWith("text/") } || firstItem.uri == null)) {
            return buildClipboardEvent("text", text)
        }

        val uris = mutableListOf<String>()
        for (i in 0 until clip.itemCount) {
            clip.getItemAt(i).uri?.let { uri ->
                uris.add(uri.toString())
            }
        }

        if (uris.isEmpty()) {
            return null
        }

        val type = if (
            uris.size == 1 &&
            mimeTypes.any { it.startsWith("image/") }
        ) {
            "image"
        } else {
            "files"
        }
        return buildClipboardEvent(type, uris.joinToString(","))
    }

    private fun buildClipboardEvent(type: String, content: String): WritableMap {
        val params = Arguments.createMap()
        params.putString("content", content)
        params.putString("type", type)
        params.putString("backend", "shizuku")
        return params
    }

    private fun buildEventSignature(event: WritableMap?): String {
        if (event == null) {
            return ""
        }
        return "${event.getString("type")}:${event.getString("content")}"
    }

    private fun currentUserId(): Int {
        return try {
            val method = UserHandle::class.java.getDeclaredMethod("myUserId")
            method.isAccessible = true
            method.invoke(null) as Int
        } catch (_: Throwable) {
            0
        }
    }

    private fun emitStatusIfChanged(status: String) {
        if (status == lastStatus) {
            return
        }
        lastStatus = status
        val params = Arguments.createMap()
        params.putString("status", status)
        sendEventToJS("onShizukuStatusChange", params)
    }

    private fun sendEventToJS(eventName: String, params: WritableMap) {
        if (!reactApplicationContext.hasActiveCatalystInstance()) {
            return
        }
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(eventName, params)
    }
}
