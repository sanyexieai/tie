export const containsDeviceValue = (value: string) =>
  /(?:(?:^|[^a-z0-9])[a-z]:[\\/]|\\\\[^\s\\]+\\|~[/\\]|file:\/|content:\/\/|%[a-z0-9_]+%[\\/]|(?:^|[^a-z0-9])\/(?:users|home|root|media|usr|storage|etc|opt|mnt|srv|var|private|tmp|data|volumes|applications|library|system|windows)\/|\blocalhost\b|\[::1\]|(?:^|[^\d])(?:10\.\d+|127\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+)/im.test(value)

export const containsCredential = (value: string) =>
  /(?:-----BEGIN [\w ]*PRIVATE KEY-----|(?:password|passwd|密码|密钥|令牌|secret|(?:access[_-]?|refresh[_-]?)?token|api[_-]?key)["']?\s*[:=：]\s*["']?\S+|bearer\s+\S{6,}|(?:sk-|gh[pousr]_|github_pat_)[\w-]{8,}|:\/\/[^\s/:]+:[^\s/@]+@)/i.test(value)

export function unsafeMetadata(value: string) {
  return containsCredential(value) || containsDeviceValue(value)
}
