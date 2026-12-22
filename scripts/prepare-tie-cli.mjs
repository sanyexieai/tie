#!/usr/bin/env node
/**
 * Build tie-cli and stage Tauri externalBin sidecars:
 *   src-tauri/binaries/tie-cli-<target-triple>[.exe]
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { isWindowsCrossBuild, windowsBuildEnvironment } from './windows-build-env.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tauriDir = path.join(root, 'src-tauri')
const binariesDir = path.join(tauriDir, 'binaries')
const { values } = parseArgs({ options: { target: { type: 'string' }, runner: { type: 'string' } } })
const target = values.target || process.env.CARGO_BUILD_TARGET
const env = { ...windowsBuildEnvironment(target) }

function run(cmd, args, inherit = false) {
  const result = spawnSync(cmd, args, {
    cwd: root,
    env,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : 'pipe',
    shell: process.platform === 'win32',
  })
  if (result.status !== 0) {
    console.error(result.stderr || result.stdout || `${cmd} failed`)
    process.exit(result.status ?? 1)
  }
  return String(result.stdout || '').trim()
}

const triple = target || run('rustc', ['-vV'])
  .split(/\r?\n/)
  .map((line) => line.trim())
  .find((line) => line.startsWith('host:'))
  ?.slice('host:'.length)
  .trim()

if (!triple) {
  console.error('无法从 rustc -vV 解析 host triple')
  process.exit(1)
}

// Tauri statically links its own Windows CRT. The separately built CLI needs
// the same setting so MCP also works without a Visual C++ runtime install.
if (triple.endsWith('-pc-windows-msvc')) {
  const flag = '-Ctarget-feature=+crt-static'
  if (env.CARGO_ENCODED_RUSTFLAGS) env.CARGO_ENCODED_RUSTFLAGS += `\x1f${flag}`
  else env.RUSTFLAGS = `${env.RUSTFLAGS || ''} ${flag}`.trim()
}

console.log(`[prepare-tie-cli] building tie-cli for ${triple}`)
const runner = values.runner || (isWindowsCrossBuild(triple) ? 'cargo-xwin' : 'cargo')
const manifest = path.join(tauriDir, 'Cargo.toml')
const buildArgs = ['build', '-p', 'tie-cli', '--bin', 'tie-cli', '--release', '--locked', '--manifest-path', manifest]
if (target) buildArgs.push('--target', target)
run(runner, buildArgs, true)

const { target_directory: targetDirectory } = JSON.parse(run('cargo', ['metadata', '--no-deps', '--format-version', '1', '--manifest-path', manifest]))
const extension = triple.includes('-windows-') ? '.exe' : ''
const built = path.join(targetDirectory, ...(target ? [target] : []), 'release', `tie-cli${extension}`)
if (!fs.existsSync(built)) {
  console.error(`未找到构建产物: ${built}`)
  process.exit(1)
}

fs.mkdirSync(binariesDir, { recursive: true })
const stagedName = `tie-cli-${triple}${extension}`
const staged = path.join(binariesDir, stagedName)
// Replace the file so a running CLI can keep its existing executable open.
const staging = `${staged}.tmp-${process.pid}`
fs.copyFileSync(built, staging)
try {
  fs.chmodSync(staging, 0o755)
} catch {
  /* windows */
}
fs.renameSync(staging, staged)
console.log(`[prepare-tie-cli] staged ${staged}`)
