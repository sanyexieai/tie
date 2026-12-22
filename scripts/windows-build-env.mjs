import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function isWindowsCrossBuild(target) {
  return process.platform !== 'win32' && target?.endsWith('-pc-windows-msvc')
}

export function windowsBuildEnvironment(target, env = process.env) {
  if (!isWindowsCrossBuild(target)) return env

  const toolchain = env.TIE_WINDOWS_TOOLCHAIN_DIR || path.join(os.homedir(), '.local', 'share', 'tie-cross')
  const cache = env.XWIN_CACHE_DIR || path.join(os.homedir(), '.cache', 'tie-xwin')
  const directories = [path.join(toolchain, 'bin')]
  // Debian/Ubuntu keep the unversioned LLVM tools outside PATH; user-local
  // extracted packages use the same layout and do not need a system install.
  for (const lib of [path.join(toolchain, 'usr', 'lib'), '/usr/lib']) {
    if (!fs.existsSync(lib)) continue
    const versions = fs.readdirSync(lib).filter((name) => /^llvm-\d+$/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const name of versions) {
      directories.push(path.join(lib, name, 'bin'))
    }
  }
  return {
    ...env,
    PATH: [...directories.filter((directory) => fs.existsSync(directory)), env.PATH || ''].join(path.delimiter),
    XWIN_CACHE_DIR: cache,
  }
}

export function argumentValue(args, name) {
  const index = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`))
  if (index === -1) return undefined
  const value = args[index].startsWith(`${name}=`) ? args[index].slice(name.length + 1) : args[index + 1]
  if (!value || value.startsWith('-')) throw new Error(`${name} 需要一个值`)
  return value
}
