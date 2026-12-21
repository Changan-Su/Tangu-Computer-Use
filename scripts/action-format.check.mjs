import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const { build } = createRequire(join(root, 'package.json'))('esbuild')
const out = join(root, '.tmp-action-format-check.mjs')
await build({
  entryPoints: [join(root, 'src/actionFormat.ts')],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: true,
})
const mod = await import(pathToFileURL(out) + `?${Date.now()}`)
const expectCode = (args, code) => assert.equal(mod.classifyActArgs(args)?.code, code)
expectCode({ actions: [{ action: 'click', x: 1, y: 1 }] }, 'missing_state_id')
expectCode({ stateId: 's', actions: [{ action: 'click', x: 1 }] }, 'coordinate_out_of_range')
expectCode({ stateId: 's', actions: [{ action: 'teleport', x: 1, y: 1 }] }, 'unsupported_action')
expectCode({ stateId: 's', actions: [{ action: 'click', x: -1, y: 1 }] }, 'coordinate_out_of_range')
expectCode({ stateId: 's', actions: [{ action: 'click', x: 1, y: 1 }, { action: 'click', x: 2, y: 2 }].concat(Array.from({ length: 19 }, () => ({ action: 'click', x: 3, y: 3 }))) }, 'multiple_actions')
expectCode({ stateId: 's', actions: [{ action: 'click', x: 1, y: 1 }], complete: false }, 'incomplete_stream')
assert.equal(mod.classifyActArgs({ stateId: 's', actions: [{ action: 'click', x: 1, y: 1 }] }), undefined)
const error = new mod.ActionFormatError('wrong_action_shape', 'test')
assert.equal(mod.isActionFormatError(error), true)
rmSync(out, { force: true })
console.log('ACTION FORMAT CHECK PASSED')
