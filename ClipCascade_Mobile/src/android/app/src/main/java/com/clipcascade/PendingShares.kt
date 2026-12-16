// android\app\src\main\java\com\clipcascade\PendingShares.kt
package com.darkaxt.clipcascade

// Share and Process Text actions wait here until the sync runner takes them.
// MainActivity used to emit them straight to React and dropped them when React
// (or the runner's listeners) was not ready yet, as on a cold start. take()
// removes what it returns, so each share is delivered once.
object PendingShares {
    data class Item(val event: String, val key: String, val value: String, val receivedAt: Long)

    private const val MAX_ITEMS = 20
    private val items = ArrayDeque<Item>()

    @Synchronized
    fun add(event: String, key: String, value: String, receivedAt: Long = System.currentTimeMillis()) {
        while (items.size >= MAX_ITEMS) {
            items.removeFirst()
        }
        items.addLast(Item(event, key, value, receivedAt))
    }

    @Synchronized
    fun take(): List<Item> {
        val taken = items.toList()
        items.clear()
        return taken
    }
}
