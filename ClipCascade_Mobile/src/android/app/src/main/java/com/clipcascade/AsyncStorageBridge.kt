// android\app\src\main\java\com\clipcascade\AsyncStorageBridge.kt
package com.darkaxt.clipcascade

import android.content.Context
import android.content.ContentValues
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.util.Log
import org.json.JSONObject


/* 
 * depends on: @react-native-async-storage/async-storage
 * https://github.com/invertase/react-native-async-storage/blob/master/android/src/main/java/com/reactnativecommunity/asyncstorage/ReactDatabaseSupplier.java
 */ 
import com.reactnativecommunity.asyncstorage.ReactDatabaseSupplier

class AsyncStorageBridge(private val context: Context) {
    companion object {
        private const val TABLE_CATALYST = "catalystLocalStorage"
        private const val KEY_COLUMN = "key"
        private const val VALUE_COLUMN = "value"
        private const val TAG = "AsyncStorageBridge"
    }

    private var db: SQLiteDatabase? = null

    init {
        connect()
    }

    // Connect to the database
    fun connect()
    {
        try {
            db = ReactDatabaseSupplier.getInstance(context).get()
        } catch (e: Exception) {
            Log.e(TAG, "Error connecting to database", e)
        }
    }

    private fun ensureConnection() {
        if (db == null || !db!!.isOpen) {
            connect()
        }
    }

    // Disconnect from the database
    fun disconnect() {
        try {
            db?.close()
            db = null
        } catch (e: Exception) {
            Log.e(TAG, "Error disconnecting from database", e)
        }
    }

    fun checkConnection(): Boolean  {
        if (db == null || !db!!.isOpen) {
            Log.e(TAG, "Database is not connected.")
            return false
        }
        return true
    }

    // Returns null only for a missing key. A read error is thrown: callers must
    // not mistake an unreadable preference for "sync stopped".
    fun getValue(key: String): String? {
        ensureConnection()

        var cursor: Cursor? = null
        try {
            cursor = db?.query(
                TABLE_CATALYST,         // Table name
                arrayOf(VALUE_COLUMN),  // Columns
                "$KEY_COLUMN = ?",      // Selection (WHERE clause)
                arrayOf(key),           // Selection arguments
                null,                   // Group by
                null,                   // Having
                null                    // Order
            ) ?: throw IllegalStateException("AsyncStorage database is unavailable")

            var value: String? = null
            if (cursor.moveToFirst()) {
                value = cursor.getString(cursor.getColumnIndexOrThrow(VALUE_COLUMN))
                value = value.replace("^\"|\"$".toRegex(), "") // Remove leading and trailing double quotes 
            }
            return value
        } catch (e: Exception) {
            Log.e(TAG, "Error retrieving value for key $key", e)
            throw e
        } finally {
            cursor?.close()
        }
    }

    // Method to get values for multiple keys as a JSON object
    fun getValuesForKeys(keys: List<String>): String {
        ensureConnection()

        val map: Map<String, String?> = keys.associateWith { getValue(it) }
        return JSONObject(map).toString()
    }


    // Method to set a key-value pair
    @Synchronized
    fun setValue(key: String, value: String): Boolean {
        ensureConnection()

        try {
            val values = ContentValues().apply {
                put(KEY_COLUMN, key)
                put(VALUE_COLUMN, "\"$value\"")
            }
            val row = db?.insertWithOnConflict(
                TABLE_CATALYST,                   // Table name
                null,                             //NullColumnHack 
                values,                           // ContentValues containing the key-value pair
                SQLiteDatabase.CONFLICT_REPLACE   // Replace if key already exists
            ) ?: -1L
            if (row == -1L) {
                Log.e(TAG, "Value for key $key was not written")
            }
            return row != -1L
        } catch (e: Exception) {
            Log.e(TAG, "Error setting value for key $key", e)
            return false
        }
    }
}