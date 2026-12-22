#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { argumentValue, isWindowsCrossBuild, windowsBuildEnvironment } from './windows-build-env.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function defaultBundles(target) {
  if (target?.includes('-windows-')) return 'nsis'
  switch (process.platform) {
    case 'win32':
      return 'msi,nsis'
    case 'darwin':
      return 'dmg,app'
    default:
      return 'deb,rpm'
  }
}

function applyLocalUpdaterKey(env) {
  if (env.TAURI_SIGNING_PRIVATE_KEY) return env
  const keyPath = env.TAURI_SIGNING_PRIVATE_KEY_PATH || path.join(os.homedir(), '.tauri', 'tie.key')
  if (!fs.existsSync(keyPath)) return env
  return {
    ...env,
    TAURI_SIGNING_PRIVATE_KEY: fs.readFileSync(keyPath, 'utf8').trim(),
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '',
  }
}

const args = process.argv.slice(2)
const requestedTarget = argumentValue(args, '--target')
const requestedRunner = argumentValue(args, '--runner')
const bundles = argumentValue(args, '--bundles')
const target = requestedTarget || process.env.CARGO_BUILD_TARGET
const runner = requestedRunner || (isWindowsCrossBuild(target) ? 'cargo-xwin' : undefined)
const env = applyLocalUpdaterKey(windowsBuildEnvironment(target))
if (isWindowsCrossBuild(target)) {
  if (bundles?.split(',').includes('msi')) {
    throw new Error('MSI 需要 Windows 本机构建；交叉构建请使用 --bundles nsis')
  }
  for (const command of ['cargo-xwin', 'clang', 'lld-link', 'llvm-rc', 'makensis']) {
    const check = spawnSync(command, [command === 'makensis' ? '-VERSION' : '--version'], { env, encoding: 'utf8' })
    if (check.error) {
      throw new Error(`Windows 交叉构建缺少 ${command}；安装 cargo-xwin、clang、lld、llvm、nsis 后加入 PATH，或设置 TIE_WINDOWS_TOOLCHAIN_DIR`)
    }
  }
}
const tauriArgs = ['tauri', 'build']
if (!bundles) tauriArgs.push('--bundles', defaultBundles(target))
if (runner && !requestedRunner) tauriArgs.push('--runner', runner)
if (target && !requestedTarget) tauriArgs.push('--target', target)
tauriArgs.push(...args)

// Stage Rust `tie` CLI as Tauri externalBin sidecar for MCP (TIE_CLI).
const prepareArgs = [path.join(root, 'scripts', 'prepare-tie-cli.mjs')]
if (target) prepareArgs.push('--target', target)
if (runner) prepareArgs.push('--runner', runner)
const prepare = spawnSync(process.execPath, prepareArgs, {
  cwd: root,
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
})
if ((prepare.status ?? 1) !== 0) process.exit(prepare.status ?? 1)

const result = spawnSync('npx', tauriArgs, {
  cwd: root,
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
})
process.exit(result.status ?? 1)
