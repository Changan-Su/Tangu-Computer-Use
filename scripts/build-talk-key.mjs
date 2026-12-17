import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
export function buildTalkKey(arch, signing) {
  const cpu = { arm64: 'arm64', x64: 'x86_64' }[arch]
  if (!cpu) throw new Error('Unsupported talk key architecture')
  const output = join(root, 'prebuilt/macos', arch, 'talk-key')
  mkdirSync(dirname(output), { recursive: true })
  const native = join(root, 'native/macos')
  const tmp = mkdtempSync(join(tmpdir(), 'cu-talk-'))
  try {
    copyFileSync(join(native, 'talk_key.swift'), join(tmp, 'main.swift'))
    const info = ['-sectcreate', '__TEXT', '__info_plist', join(native, 'talk_key.plist')]
    execFileSync('xcrun', ['swiftc', '-target', cpu + '-apple-macosx14.0', '-O', join(tmp, 'main.swift'),
      join(native, 'duplex.swift'), ...info.flatMap(opt => ['-Xlinker', opt]), '-o', output], { stdio: 'inherit' })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  const args = [...signing]
  const identity = args.indexOf('-i')
  if (identity < 0 || !args[identity + 1]) throw Error('Missing signing identifier')
  args[identity + 1] += '.talk-key'
  execFileSync('/usr/bin/codesign', [...args, '--entitlements', join(native, 'talk_key.entitlements'), output], { stdio: 'inherit' })
}
