// android\app\src\main\java\com\clipcascade\PeriodicRecovery.kt
package com.darkaxt.clipcascade

import android.content.Context
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import java.util.concurrent.TimeUnit

// The one place that schedules or cancels the 15-minute ScheduleService probe.
// UPDATE keeps an enqueued or running probe (and its timing) and only refreshes
// its definition, so app start and settings saves never interrupt a probe and
// nothing blocks the caller's thread.
object PeriodicRecovery {
    const val WORK_NAME = "schedule_work"

    fun ensureScheduled(context: Context) {
        val request = PeriodicWorkRequestBuilder<ScheduleService>(15, TimeUnit.MINUTES)
            .addTag(WORK_NAME)
            .build()
        WorkManager.getInstance(context.applicationContext)
            .enqueueUniquePeriodicWork(WORK_NAME, ExistingPeriodicWorkPolicy.UPDATE, request)
    }

    fun cancel(context: Context) {
        WorkManager.getInstance(context.applicationContext).cancelUniqueWork(WORK_NAME)
    }
}
