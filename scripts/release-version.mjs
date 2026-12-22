#!/usr/bin/env node
/** Sync source versions before a local build; publishing is a separate command. */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const VERSION_FILES = [
  'package.json',
  'package-lock.json',
  'src-tauri/tauri.conf.json',
  'src-tauri/Cargo.toml',
  'src-tauri/Cargo.lock',
  'backend/package.json',
  'backend/package-lock.json',
  'packages/tie-mcp/package.json',
]

function printHelp() {
  console.log(`用法: npm run version:prepare -- <patch|minor|major|x.y.z> [--dry-run]

同步源码、锁文件和 Tauri 版本；不构建、不提交、不打 tag、不推送。
更新说明请编辑 CHANGELOG.md，或在发布时使用 --notes-file。
`)
}

function parseArgs(argv) {
  const out = { bump: '', dryRun: false }
  for (const arg of argv) {
    if (arg === '--prepare-only') continue
    if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--help' || arg === '-h') {
      printHelp()
      process.exit(0)
    } else if (!arg.startsWith('-') && !out.bump) out.bump = arg
    else throw new Error(`未知参数: ${arg}`)
  }
  if (!out.bump) throw new Error('请指定 patch / minor / major / x.y.z')
  return out
}

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf8'))
}

function writeJson(relativePath, data) {
  fs.writeFileSync(path.join(root, relativePath), `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

function readCurrentVersion() {
  return readJson('package.json').version
}

function parseSemver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!match) throw new Error(`无法解析当前版本号: ${version}`)
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  }
}

function formatSemver(parts) {
  return `${parts.major}.${parts.minor}.${parts.patch}`
}

function resolveNextVersion(current, bump) {
  if (/^\d+\.\d+\.\d+$/.test(bump)) return bump.replace(/^v/, '')
  const parts = parseSemver(current)
  switch (bump) {
    case 'major':
      return formatSemver({ major: parts.major + 1, minor: 0, patch: 0 })
    case 'minor':
      return formatSemver({ major: parts.major, minor: parts.minor + 1, patch: 0 })
    case 'patch':
      return formatSemver({ major: parts.major, minor: parts.minor, patch: parts.patch + 1 })
    default:
      throw new Error(`无效的版本参数: ${bump}（可用 patch / minor / major / x.y.z）`)
  }
}

function replaceOnce(content, pattern, replacement) {
  if (!pattern.test(content)) throw new Error(`未找到版本字段: ${pattern}`)
  return content.replace(pattern, replacement)
}

function setPackageJsonVersion(relativePath, version) {
  const json = readJson(relativePath)
  json.version = version
  writeJson(relativePath, json)
}

function setPackageLockVersion(version, relativePath = 'package-lock.json') {
  const filePath = path.join(root, relativePath)
  const json = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  json.version = version
  if (json.packages?.['']?.version) json.packages[''].version = version
  fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`, 'utf8')
}

function setTauriConfVersion(version) {
  const filePath = path.join(root, 'src-tauri/tauri.conf.json')
  const json = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  json.version = version
  fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`, 'utf8')
}

function setCargoTomlVersion(version) {
  const filePath = path.join(root, 'src-tauri/Cargo.toml')
  const content = fs.readFileSync(filePath, 'utf8')
  fs.writeFileSync(
    filePath,
    replaceOnce(content, /^version = ".*"$/m, `version = "${version}"`),
    'utf8',
  )
}

function setCargoLockVersion(version) {
  const filePath = path.join(root, 'src-tauri/Cargo.lock')
  const content = fs.readFileSync(filePath, 'utf8')
  fs.writeFileSync(
    filePath,
    replaceOnce(content, /^name = "tie"\nversion = ".*"$/m, `name = "tie"\nversion = "${version}"`),
    'utf8',
  )
}

function bumpAllVersions(nextVersion) {
  setPackageJsonVersion('package.json', nextVersion)
  setPackageLockVersion(nextVersion)
  setTauriConfVersion(nextVersion)
  setCargoTomlVersion(nextVersion)
  setCargoLockVersion(nextVersion)
  setPackageJsonVersion('backend/package.json', nextVersion)
  setPackageLockVersion(nextVersion, 'backend/package-lock.json')
  setPackageJsonVersion('packages/tie-mcp/package.json', nextVersion)
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const currentVersion = readCurrentVersion()
  const nextVersion = resolveNextVersion(currentVersion, options.bump)
  console.log(`版本: ${currentVersion} -> ${nextVersion}`)
  console.log(`同步: ${VERSION_FILES.join(', ')}`)
  if (options.dryRun) {
    console.log('[dry-run] 未修改文件。')
    return
  }
  bumpAllVersions(nextVersion)
  console.log('源码版本已同步。运行 npm run build:clients 构建验收。')
}

try {
  main()
} catch (error) {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
