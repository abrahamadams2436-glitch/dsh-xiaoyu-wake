// 读档：从主档里取出「醒来要说得出」的两样东西——我是谁、最近的约定。
// 只读，不改档案。
import { existsSync, readFileSync } from 'node:fs'

const IDENT_HEAD = /^##\s*(一|1)[、.]/
const LOG_HEAD = /^###\s*更新记录/

export function readArchive(file) {
  if (!existsSync(file)) return { ok: false, reason: '档案不存在' }
  const lines = readFileSync(file, 'utf8').split('\n')
  // 身份段：第一个二级标题节，取前若干条非空行
  let i = lines.findIndex((l) => IDENT_HEAD.test(l))
  if (i < 0) i = lines.findIndex((l) => /^##\s/.test(l))
  const identity = []
  for (let j = i + 1; j < lines.length && identity.length < 6; j += 1) {
    const t = lines[j].trim()
    if (/^##\s/.test(t)) break
    if (!t || t.startsWith('|') || t.startsWith('---') || t.startsWith('#')) continue
    identity.push(t.replace(/^[-*>]\s*/, '').slice(0, 60))
  }
  // 最近的约定：更新记录节里最后 3 条
  let h = lines.findIndex((l) => LOG_HEAD.test(l))
  const recent = []
  if (h >= 0) {
    for (let j = h + 1; j < lines.length; j += 1) {
      const t = lines[j]
      if (/^##\s/.test(t) || /^###\s/.test(t)) break
      if (t.startsWith('- ')) recent.push(t.replace(/^-\s*/, '').slice(0, 70))
    }
  }
  return { ok: true, identity, recent: recent.slice(-3), bytes: readFileSync(file).length }
}
