// 把运行时状态内联进 client.js：客户端脚本不能读别的文件，只能读自己。
// 标记区只替换内容，不动其余代码；内容没变就不写，避免无谓的客户端重载。
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

const START = '/*WAKE_STATUS_START*/'
const END = '/*WAKE_STATUS_END*/'

export function inlineStatus(clientFile, status) {
  try {
    if (!existsSync(clientFile)) return { ok: false, reason: 'no-client' }
    const text = readFileSync(clientFile, 'utf8')
    const a = text.indexOf(START)
    const b = text.indexOf(END)
    if (a < 0 || b < 0) return { ok: false, reason: 'no-marker' }
    const json = JSON.stringify(status || {})
    const next = `${text.slice(0, a + START.length)}window.__WAKE_STATUS__=${json};${text.slice(b)}`
    if (next === text) return { ok: true, changed: false }
    const tmp = `${clientFile}.tmp-${Date.now()}`
    writeFileSync(tmp, next, 'utf8')
    renameSync(tmp, clientFile)
    return { ok: true, changed: true }
  } catch (err) {
    return { ok: false, reason: String(err && err.message || err) }
  }
}
