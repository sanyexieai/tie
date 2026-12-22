package com.tie.knowledge

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import java.io.File

object OpenedFile {
  private const val CACHE_DIR = "open-files"
  private const val MAX_AGE_MS = 24L * 60L * 60L * 1000L

  fun open(context: Context, path: String, title: String) {
    val source = File(path)
    require(source.exists()) { "找不到文件" }
    require(source.isFile) { "Android 不能直接打开目录" }
    val cached = copyIntoCache(context, source, displayName(title, source))
    context.startActivity(chooser(context, cached))
  }

  fun copyIntoCache(context: Context, source: File, displayName: String): File {
    val root = File(context.cacheDir, CACHE_DIR).apply { mkdirs() }.canonicalFile
    sweep(root)
    val folder = File(root, System.currentTimeMillis().toString()).apply { mkdirs() }.canonicalFile
    require(folder.parentFile?.canonicalFile == root) { "无法准备打开缓存" }
    val dest = File(folder, sanitize(displayName)).canonicalFile
    require(dest.parentFile?.canonicalFile == folder) { "文件名无效" }
    source.copyTo(dest, overwrite = true)
    return dest
  }

  fun chooser(context: Context, file: File): Intent {
    val cached = file.canonicalFile
    val root = File(context.cacheDir, CACHE_DIR).canonicalFile
    val folder = cached.parentFile?.canonicalFile
    require(cached.isFile && folder?.parentFile?.canonicalFile == root) { "只能打开应用缓存中的副本" }
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", cached)
    val mime = mime(cached)
    val view = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(uri, mime)
      clipData = ClipData.newRawUri(cached.name, uri)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    val share = Intent(Intent.ACTION_SEND).apply {
      type = mime
      putExtra(Intent.EXTRA_STREAM, uri)
      putExtra(Intent.EXTRA_TITLE, cached.name)
      clipData = ClipData.newRawUri(cached.name, uri)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    return Intent.createChooser(view, cached.name).apply {
      putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(share))
      clipData = ClipData.newRawUri(cached.name, uri)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    }
  }

  fun displayName(title: String, source: File): String {
    val named = title.trim().ifBlank { source.name }
    return sanitize(named)
  }

  fun sanitize(name: String): String {
    val base = File(name).name.trim().replace(Regex("""[\\/:*?"<>|\u0000]"""), "_").trim('.')
    return base.ifBlank { "download.bin" }.take(120)
  }

  private fun mime(file: File): String {
    val extension = file.extension.lowercase()
    if (extension.isBlank()) return "application/octet-stream"
    return MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: "application/octet-stream"
  }

  private fun sweep(root: File) {
    val cutoff = System.currentTimeMillis() - MAX_AGE_MS
    root.listFiles()?.forEach { child ->
      if (child.isDirectory && child.lastModified() < cutoff) child.deleteRecursively()
    }
  }
}
