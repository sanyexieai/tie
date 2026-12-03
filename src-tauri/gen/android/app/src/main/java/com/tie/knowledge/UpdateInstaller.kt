package com.tie.knowledge

import android.content.ClipData
import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import java.io.File

object UpdateInstaller {
  fun intent(context: Context, path: String): Intent {
    val file = File(path).canonicalFile
    val directory = File(context.cacheDir, "updates").canonicalFile
    require(file.parentFile == directory && file.extension.equals("apk", ignoreCase = true)) {
      "请选择已下载的 APK 更新包"
    }
    require(file.isFile) { "找不到已下载的安装包，请重新下载" }
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
    return Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(uri, "application/vnd.android.package-archive")
      clipData = ClipData.newRawUri("Tie update", uri)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
  }
}
