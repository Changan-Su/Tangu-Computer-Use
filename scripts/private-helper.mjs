// 真机仪器共用:起一份挂在私有 socket 上的助手。
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { connect } from 'node:net'
import path from 'node:path'
import { promisify } from 'node:util'
import { runtimeProtocolVersion } from './helper-protocol.mjs'

const execFileP = promisify(execFile)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 在 dir/name 下另起一份助手,不碰正在用的那一份。ask 发一条命令,start 要求两项授权都在,stop 只停自己这份。 */
export function privateHelper(dir, name, app) {
  const socket = path.join(dir, name, 'b.sock')
  fs.mkdirSync(path.dirname(socket))
  const ask = (cmd, args = {}) => new Promise((resolve, reject) => {
    const s = connect(socket)
    let text = ''
    const timer = setTimeout(() => { s.destroy(); reject(new Error(`${name} helper timeout: ${cmd}`)) }, 20_000)
    s.on('error', (error) => { clearTimeout(timer); reject(error) })
    s.on('data', (chunk) => {
      text += chunk
      if (!text.includes('\n')) return
      clearTimeout(timer)
      s.end()
      const reply = JSON.parse(text.split('\n')[0])
      if (reply.ok) resolve(reply.result)
      else reject(Object.assign(new Error(reply.error?.message), { code: reply.error?.code }))
    })
    s.write(`${JSON.stringify({ id: `${name}-${Date.now()}`, cmd, ...args, protocolVersion: runtimeProtocolVersion() })}\n`)
  })
  const start = async () => {
    await execFileP('open', ['-n', '-g', app, '--args', 'serve', '--socket', socket])
    for (let i = 0; i < 80 && !fs.existsSync(socket); i++) await sleep(100)
    const status = await ask('checkPermissions')
    if (!status.accessibility || !status.screenRecording) throw new Error(`${name} helper lacks permissions: ${JSON.stringify(status)}`)
  }
  const stop = async () => { await ask('shutdown').catch(() => {}) }
  return { ask, start, stop }
}
