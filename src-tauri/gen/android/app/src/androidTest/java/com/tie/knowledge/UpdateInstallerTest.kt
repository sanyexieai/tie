package com.tie.knowledge

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class UpdateInstallerTest {
  private val context = InstrumentationRegistry.getInstrumentation().targetContext

  @Test
  fun installerReceivesReadableContentUriAndApkMime() {
    val file = File(context.cacheDir, "updates/installer-test.apk")
    file.parentFile!!.mkdirs()
    val bytes = byteArrayOf(0x50, 0x4b, 0x03, 0x04, 0, 1)
    file.writeBytes(bytes)
    try {
      val intent = UpdateInstaller.intent(context, file.path)
      assertEquals(Intent.ACTION_VIEW, intent.action)
      assertEquals("content", intent.data!!.scheme)
      assertEquals("${context.packageName}.fileprovider", intent.data!!.authority)
      assertEquals("application/vnd.android.package-archive", intent.type)
      assertEquals(Intent.FLAG_GRANT_READ_URI_PERMISSION, intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION)
      assertEquals(intent.data, intent.clipData!!.getItemAt(0).uri)
      context.contentResolver.openInputStream(intent.data!!)!!.use { assertArrayEquals(bytes, it.readBytes()) }
      val permissions = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS).requestedPermissions
      assertTrue(permissions?.contains(Manifest.permission.REQUEST_INSTALL_PACKAGES) == true)
    } finally {
      file.delete()
    }
  }

  @Test
  fun refusesMissingPackagesAndFilesOutsideTheUpdateDirectory() {
    for (path in listOf(
      File(context.cacheDir, "updates/missing.apk").path,
      File(context.cacheDir, "outside.apk").path,
      File(context.cacheDir, "updates/notes.txt").path,
    )) {
      try {
        UpdateInstaller.intent(context, path)
        fail("Should refuse $path")
      } catch (_: IllegalArgumentException) {
        // The native command must not publish unrelated private files through the installer URI.
      }
    }
  }
}
