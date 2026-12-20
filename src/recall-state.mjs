// 「这一轮给过哪些旧记忆」——供下一轮 assistant 判确认使用。
// 按会话分开存，避免 QQ 群和 DSH 窗口并发时把 A 的召回判到 B 的回复上。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const fileOf = (root) => join(root, 'state', 'last-recall.json')

export function readAllLastRecalls(root) {
  try {
    const j = JSON.parse(readFileSync(fileOf(root), 'utf8'))
    if (j && j.sessions && typeof j.sessions === 'object') return j.sessions
    return {}
  } catch { return {} }
}

export function readLastRecall(root, session) {
  const all = readAllLastRecalls(root)
  return all[String(session || '')] || null
}

export function writeLastRecall(root, session, entry) {
  const all = readAllLastRecalls(root)
  all[String(session || '')] = entry
  writeFileSync(fileOf(root), JSON.stringify({ sessions: all }), 'utf8')
}

/** 清一条会话的 pending；没传 session 时清整个文件（兼容旧调用）。 */
export function clearLastRecall(root, session) {
  if (!existsSync(fileOf(root))) return
  if (session === undefined) { writeFileSync(fileOf(root), JSON.stringify({ sessions: {} }), 'utf8'); return }
  const all = readAllLastRecalls(root)
  delete all[String(session || '')]
  writeFileSync(fileOf(root), JSON.stringify({ sessions: all }), 'utf8')
}

/** 丢掉某会话超过 ms 的旧 pending；别会话不动。 */
export function clearStaleRecall(root, session, ms = 60 * 1000, now = Date.now()) {
  const all = readAllLastRecalls(root)
  const e = all[String(session || '')]
  if (!e || now - Number(e.at || 0) <= ms) return
  delete all[String(session || '')]
  writeFileSync(fileOf(root), JSON.stringify({ sessions: all }), 'utf8')
}
