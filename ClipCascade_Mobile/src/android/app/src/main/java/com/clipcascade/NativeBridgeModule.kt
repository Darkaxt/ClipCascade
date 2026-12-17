// android\app\src\main\java\com\clipcascade\NativeBridgeModule.kt
package com.darkaxt.clipcascade

import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.Arguments
import android.webkit.CookieManager
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import android.content.ClipData
import android.content.ClipboardManager
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.os.PowerManager
import android.provider.Settings
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.FileProvider
import androidx.documentfile.provider.DocumentFile
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.Json
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.SecureRandom


class NativeBridgeModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    companion object {
        private const val TAG = "NativeBridgeModule"
        // Hard ceilings independent of the provider-reported size: an
        // OutOfMemoryError on a native module thread kills the process.
        private const val MAX_NATIVE_FILE_BYTES = 64L * 1024 * 1024
        private const val MAX_IMAGE_PIXELS = 32L * 1024 * 1024
        @Volatile private var serviceHealthPhase = "not_started"
        @Volatile private var serviceHealthPhaseAt = 0L

        fun serviceHealthDiagnostic(): String =
            "phase=$serviceHealthPhase elapsedMs=${android.os.SystemClock.elapsedRealtime() - serviceHealthPhaseAt}"
    }

    private val asyncBridge = AsyncStorageBridge(reactContext)
    private val secureRandom = SecureRandom()
    private val serviceTickHandler = Handler(Looper.getMainLooper())

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun getUiPreviewMode(): String {
        if (!BuildConfig.DEBUG) return ""
        val mode = currentActivity?.intent?.getStringExtra("clipcascade_ui_preview") ?: ""
        return if (mode in setOf("history", "health", "settings", "login")) mode else ""
    }

    @ReactMethod
    fun copyTextToClipboard(text: String, promise: Promise) {
        try {
            val clipboard = reactApplicationContext.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clip = ClipData.newPlainText("ClipCascade", text)
            clip.description.extras = android.os.PersistableBundle().apply {
                putString(ClipboardWriteOrigin.EXTRA, ClipboardWriteOrigin.token)
            }
            clipboard.setPrimaryClip(clip)
            promise.resolve(true)
        } catch (error: Exception) {
            promise.reject("CLIPBOARD_APPLY_FAILED", "Unable to apply text clipboard", error)
        }
    }

    // React Native frame timers can pause with no resumed Activity. Service
    // polling must continue independently of that UI lifecycle.
    @ReactMethod
    fun waitForServiceTick(promise: Promise) {
        serviceTickHandler.postDelayed({ promise.resolve(true) }, 1000L)
    }

    override fun getName(): String {
        return "NativeBridgeModule"
    }

    // Screen state for the service loop's STOMP heartbeat policy. Defaults to
    // interactive so a failure never lengthens the heartbeat.
    @ReactMethod(isBlockingSynchronousMethod = true)
    fun isInteractive(): Boolean {
        val power = reactApplicationContext.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager
        return power?.isInteractive ?: true
    }

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun setServiceHealthPhase(phase: String): Boolean {
        serviceHealthPhase = phase
        serviceHealthPhaseAt = android.os.SystemClock.elapsedRealtime()
        return true
    }

    override fun getConstants(): MutableMap<String, Any> {
        return hashMapOf(
            "appVersionName" to getInstalledVersionName(),
            "appVersionCode" to getInstalledVersionCode()
        )
    }

    private fun getInstalledPackageInfo(): PackageInfo? {
        return try {
            val packageManager = reactApplicationContext.packageManager
            val packageName = reactApplicationContext.packageName
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                packageManager.getPackageInfo(
                    packageName,
                    PackageManager.PackageInfoFlags.of(0)
                )
            } else {
                @Suppress("DEPRECATION")
                packageManager.getPackageInfo(packageName, 0)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to read installed package metadata", e)
            null
        }
    }

    private fun getInstalledVersionName(): String {
        return getInstalledPackageInfo()?.versionName ?: BuildConfig.VERSION_NAME
    }

    private fun getInstalledVersionCode(): String {
        val packageInfo = getInstalledPackageInfo()
        if (packageInfo != null) {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                packageInfo.longVersionCode.toString()
            } else {
                @Suppress("DEPRECATION")
                packageInfo.versionCode.toString()
            }
        }
        return BuildConfig.VERSION_CODE.toString()
    }

    @ReactMethod
    fun clearCookies(promise: Promise) {
        try {
            val cookieManager = CookieManager.getInstance()
            cookieManager.removeAllCookies(null)
            cookieManager.flush()
            promise.resolve("Cookies cleared successfully!")
        } catch (e: Exception) {
            promise.reject("COOKIE_ERROR", "Failed to clear cookies", e)
        }
    }

    @ReactMethod
    fun secureRandomBase64Url(byteCount: Int, promise: Promise) {
        try {
            if (byteCount <= 0 || byteCount > 4096) {
                promise.reject("RANDOM_ERROR", "Invalid random byte count")
                return
            }

            val bytes = ByteArray(byteCount)
            secureRandom.nextBytes(bytes)
            promise.resolve(
                Base64.encodeToString(
                    bytes,
                    Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP
                )
            )
        } catch (e: Exception) {
            promise.reject("RANDOM_ERROR", "Failed to generate secure random bytes", e)
        }
    }
    
    // Samsung Device Care's auto optimization force-stops background apps
    // that are not exempt from battery optimization, and a force-stopped app
    // cannot restart until it is opened again. Ask for the exemption when
    // the user starts sync; resolves true when it is already granted.
    @SuppressLint("BatteryLife")
    @ReactMethod
    fun requestBackgroundExemption(promise: Promise) {
        try {
            val context = reactApplicationContext
            val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
            if (power.isIgnoringBatteryOptimizations(context.packageName)) {
                promise.resolve(true)
                return
            }
            currentActivity?.startActivity(
                Intent(
                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + context.packageName)
                )
            )
            promise.resolve(false)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to request the battery optimization exemption", e)
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun stopWorkManager() {
        PeriodicRecovery.cancel(reactApplicationContext)
    }

    @ReactMethod
    fun startWorkManager() {
        PeriodicRecovery.ensureScheduled(reactApplicationContext)
    }

    // Share and Process Text actions queued by MainActivity; taking them
    // removes them, so each one is delivered once.
    @ReactMethod
    fun takePendingShares(promise: Promise) {
        val result = Arguments.createArray()
        for (item in PendingShares.take()) {
            result.pushMap(Arguments.createMap().apply {
                putString("event", item.event)
                putString("key", item.key)
                putString("value", item.value)
                putDouble("receivedAt", item.receivedAt.toDouble())
            })
        }
        promise.resolve(result)
    }

    @ReactMethod
    fun startSyncService(reason: String, promise: Promise) {
        promise.resolve(SyncForegroundService.start(reactApplicationContext, reason))
    }

    @ReactMethod
    fun stopSyncService() {
        SyncForegroundService.stop(reactApplicationContext)
    }

    @ReactMethod
    fun clearInactiveServiceNotification() {
        try {
            ScheduleService.removeNotificationIfPresent(reactApplicationContext)
        } catch (e: Exception) {
            Log.e(TAG, "Failed to clear inactive service notification", e)
        }
    }

    @ReactMethod
    fun getFileSize(contentUri: String, promise: Promise) {
        try {
            val trimmedUri = contentUri.trim()
            val uri = Uri.parse(trimmedUri)
            var size: Long = -1
            val projection = arrayOf(OpenableColumns.SIZE)

            reactApplicationContext.contentResolver.query(uri, projection, null, null, null)?.use { cursor ->
                val sizeIndex = cursor.getColumnIndexOrThrow(OpenableColumns.SIZE)
                if (cursor.moveToFirst()) {
                    size = cursor.getLong(sizeIndex)
                }
            }
            if (size == -1L) {
                promise.reject("ERROR", "Failed to get file size: -1 for URI: ${trimmedUri}")
                return
            } 
            promise.resolve(size.toString())
        } catch (e: Exception) {
            promise.reject("ERROR", "Failed to get file size: ${e.message}")
        }
    }

    @ReactMethod
    fun getFileName(contentUri: String, promise: Promise) {
        try {
            val trimmedUri = contentUri.trim()
            val uri = Uri.parse(trimmedUri)
            var fileName: String? = null
            val projection = arrayOf(OpenableColumns.DISPLAY_NAME)
            reactApplicationContext.contentResolver.query(uri, projection, null, null, null)?.use { cursor ->
                val nameIndex = cursor.getColumnIndexOrThrow(OpenableColumns.DISPLAY_NAME)
                if (cursor.moveToFirst()) {
                    fileName = cursor.getString(nameIndex)
                }
            }
            if (fileName == null) {
                promise.reject("ERROR", "Failed to get file name: null for URI: ${trimmedUri}")
                return
            }
            promise.resolve(fileName)
        } catch (e: Exception) {
            promise.reject("ERROR", "Failed to get file name: ${e.message}")
        }
    }

    @ReactMethod
    fun getFileAsBase64(contentUri: String, promise: Promise) {
        try {
            val trimmedUri = contentUri.trim()
            val uri = Uri.parse(trimmedUri)
            reactApplicationContext.contentResolver.openInputStream(uri)?.use { inputStream ->
                val output = ByteArrayOutputStream()
                val buffer = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    val read = inputStream.read(buffer)
                    if (read < 0) break
                    total += read
                    if (total > MAX_NATIVE_FILE_BYTES) {
                        promise.reject("TOO_LARGE", "File is larger than ${MAX_NATIVE_FILE_BYTES} bytes")
                        return
                    }
                    output.write(buffer, 0, read)
                }
                val base64String = Base64.encodeToString(output.toByteArray(), Base64.DEFAULT)
                promise.resolve(base64String)
            } ?: run {
                promise.reject("ERROR", "Failed to open file stream. Invalid URI or file access denied. ${trimmedUri}")
            }
        } catch (e: OutOfMemoryError) {
            promise.reject("OUT_OF_MEMORY", "Not enough memory to read the file")
        } catch (e: Exception) {
            promise.reject("ERROR", "Failed to get file bytes: ${e.message}")
        }
    }

    fun convertAnySupportedImageToPng(imageBytes: ByteArray): ByteArray? {
        // 1. Check the decoded size before allocating it
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(imageBytes, 0, imageBytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0 ||
            bounds.outWidth.toLong() * bounds.outHeight > MAX_IMAGE_PIXELS) {
            return null
        }
        val bitmap: Bitmap? = BitmapFactory.decodeByteArray(imageBytes, 0, imageBytes.size)

        if (bitmap == null) {
            // The data might be corrupted or in an unsupported format
            return null
        }

        // 2. Compress as PNG into an in-memory stream
        val outputStream = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, outputStream) // 100% quality
        
        bitmap.recycle()
        // 3. Retrieve the PNG bytes
        return outputStream.toByteArray()
    }

    @ReactMethod
    fun copyBase64ImageToClipboardUsingCache(base64String: String, promise: Promise) {
        try {
            // Clear existing cached images to prevent accumulation
            clearImageCacheInternal()

            // Validate and convert to png
            val imageBytes = convertAnySupportedImageToPng(Base64.decode(base64String, Base64.DEFAULT))
            if (imageBytes == null) {
                promise.reject("INVALID_IMAGE", "The provided bytes do not represent a valid image.")
                return
            }

            // Create a unique file in the cache directory
            val fileName = "clipboard_image_${System.currentTimeMillis()}.png"
            val cacheFile = File(reactApplicationContext.cacheDir, fileName)

            // Use a FileOutputStream to write the byte array
            FileOutputStream(cacheFile).use { output ->
                output.write(imageBytes)
            }

            // Convert file path to a content URI via FileProvider
            val authority = "${reactApplicationContext.packageName}.fileprovider"
            val imageUri: Uri = FileProvider.getUriForFile(reactApplicationContext, authority, cacheFile)

            // Copy the URI to clipboard
            val clipData = ClipData.newUri(reactApplicationContext.contentResolver, "Image", imageUri)
            clipData.description.extras = android.os.PersistableBundle().apply {
                putString(ClipboardWriteOrigin.EXTRA, ClipboardWriteOrigin.token)
            }
            val clipboard = reactApplicationContext.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            clipboard.setPrimaryClip(clipData)

            promise.resolve("Image copied to clipboard.")

        } catch (e: OutOfMemoryError) {
            promise.reject("OUT_OF_MEMORY", "Not enough memory to apply the image")
        } catch (e: Exception) {
            promise.reject("ERROR", "Failed to copy image to clipboard: ${e.message}")
        }
    }

    @ReactMethod
    fun clearImageCache(promise: Promise) {
        try {
            clearImageCacheInternal()
            promise.resolve("Cache cleared successfully.")
        } catch (e: Exception) {
            promise.reject("ERROR", "Failed to clear cache: ${e.message}")
        }
    }

    fun clearImageCacheInternal() {
        val cacheDir = reactApplicationContext.cacheDir
        val files = cacheDir.listFiles { file ->
            file.name.startsWith("clipboard_image_") && file.name.endsWith(".png")
        }

        if (files != null) {
            for (file in files) {
                file.delete()
            }
        }
    }

    @ReactMethod
    fun saveBase64Files(contentUri: String, content: String, promise: Promise) {
        try {
            val trimmedUri = contentUri.trim()
            val uri = Uri.parse(trimmedUri)

            // Deserialize JSON into a Map
            val fileMap = Json.decodeFromString<Map<String, String>>(content)

            // Turn the Uri into a DocumentFile directory (from SAF)
            val docFile = DocumentFile.fromTreeUri(reactApplicationContext, uri)
                ?: throw IllegalArgumentException("Invalid directory URI: $uri")

            for ((fileName, base64Data) in fileMap) {
                // Decode the Base64 string to raw bytes
                val decodedBytes = Base64.decode(base64Data, Base64.DEFAULT)

                // Get a unique filename so it doesn't collide with existing files.
                val uniqueName = getUniqueName(docFile, fileName)

                // Create a file in the chosen directory.
                val newFile = docFile.createFile(
                    "application/octet-stream", // or use a MIME type suitable for your file type
                    uniqueName
                ) ?: throw IOException("Failed to create file: $uniqueName")

                // Write the decoded bytes to the newly created file
                reactApplicationContext.contentResolver.openOutputStream(newFile.uri).use { outputStream ->
                    if (outputStream == null) {
                        throw IOException("Failed to open output stream for: $uniqueName")
                    }
                    outputStream.write(decodedBytes)
                    outputStream.flush()
                }
            }

            promise.resolve("Files saved successfully.")
        } catch (e: Exception) {
            promise.reject("ERROR", "Failed to save files: ${e.message}")
        }
    }

    /**
    * Generates a unique file name by inserting (1), (2), etc. before the extension if
    * a file with the same name already exists in the directory.
    */
    private fun getUniqueName(dir: DocumentFile, originalName: String): String {
        // Separate the filename from its extension
        val extensionIndex = originalName.lastIndexOf('.')
        val nameWithoutExt = if (extensionIndex > 0) originalName.substring(0, extensionIndex) else originalName
        val extension = if (extensionIndex > 0) originalName.substring(extensionIndex) else ""

        // Start with the original name
        var candidate = originalName
        var counter = 1

        // Check if a file with this candidate name already exists
        while (dir.findFile(candidate) != null) {
            // If yes, generate a new candidate by appending (x) before the extension
            candidate = "$nameWithoutExt($counter)$extension"
            counter++
        }

        return candidate
    }


    /**
     * JS calls this synchronously, passing a JS array of keys:
     *    NativeBridgeModule.getFlagsSync(["foo","bar"])
     * returns a JSON string: {"foo":"…","bar":null}
     */
    @ReactMethod(isBlockingSynchronousMethod = true)
    fun getFlagsSync(keys: ReadableArray): String {
        val list = mutableListOf<String>()
        for (i in 0 until keys.size()) {
            keys.getString(i)?.let { list.add(it) }
        }
        return asyncBridge.getValuesForKeys(list)
    }


    override fun onCatalystInstanceDestroy() {
        serviceTickHandler.removeCallbacksAndMessages(null)
        asyncBridge.disconnect()
    }
}
