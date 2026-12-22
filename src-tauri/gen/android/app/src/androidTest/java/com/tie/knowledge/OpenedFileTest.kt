package com.tie.knowledge

import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class OpenedFileTest {
  private val context = InstrumentationRegistry.getInstrumentation().targetContext

  @Test
  fun sharesTheOriginalNameThroughAReadableContentUri() {
    val source = File(context.cacheDir, "sample-source.pdf")
    val bytes = byteArrayOf(0x25, 0x50, 0x44, 0x46, 1, 2)
    source.writeBytes(bytes)
    try {
      val cached = OpenedFile.copyIntoCache(context, source, "手机打不开.pdf")
      assertEquals("手机打不开.pdf", cached.name)
      assertTrue(cached.path.contains("/open-files/"))
      val intent = OpenedFile.chooser(context, cached)
      assertEquals(Intent.ACTION_CHOOSER, intent.action)
      @Suppress("DEPRECATION")
      val view = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
      assertEquals(Intent.ACTION_VIEW, view!!.action)
      assertEquals("content", view.data!!.scheme)
      assertEquals("${context.packageName}.fileprovider", view.data!!.authority)
      assertEquals("application/pdf", view.type)
      assertEquals(Intent.FLAG_GRANT_READ_URI_PERMISSION, intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION)
      assertEquals(view.data, intent.clipData!!.getItemAt(0).uri)
      context.contentResolver.openInputStream(view.data!!)!!.use { assertArrayEquals(bytes, it.readBytes()) }
      @Suppress("DEPRECATION")
      val extras = intent.getParcelableArrayExtra(Intent.EXTRA_INITIAL_INTENTS)
      assertEquals(Intent.ACTION_SEND, (extras!![0] as Intent).action)
    } finally {
      source.delete()
      File(context.cacheDir, "open-files").deleteRecursively()
    }
  }

  @Test
  fun refusesToPublishFilesOutsideTheOpenCache() {
    val outside = File(context.cacheDir, "outside.pdf")
    outside.writeBytes(byteArrayOf(1))
    try {
      OpenedFile.chooser(context, outside)
      fail("Should refuse files outside the open cache")
    } catch (_: IllegalArgumentException) {
      // Only the cache copy is shared with other apps.
    } finally {
      outside.delete()
    }
  }
}
