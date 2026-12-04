// 冲突（v4 ⑦）：发现矛盾时两条并存、标「待证」，找机会并排问人；
// 一时问不到就带着疑问继续，同一冲突降频（隔天一次）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const DAY = 86400000
const file = (root) => join(root, 'state', 'conflicts.json')

const load = (root) => { try { return JSON.parse(readFileSync(file(root), 'utf8')) } catch { return [] } }
const save = (root, list) => { mkdirSync(join(root, 'state'), { recursive: true }); writeFileSync(file(root), JSON.stringify(list), 'utf8') }

export function recordConflict(root, { kind = 'main', local = '', remote = '', at = new Date().toISOString() }) {
  const list = load(root)
  const key = `${kind}:${String(local).slice(0, 40)}:${String(remote).slice(0, 40)}`
  if (list.some((c) => c.key === key && !c.resolved)) return { added: false }
  list.push({ key, kind, local, remote, at, resolved: false, askedAt: null })
  save(root, list)
  return { added: true }
}

export function pendingConflicts(root) {
  return load(root).filter((c) => !c.resolved)
}

/** 可以问了吗：没问过，或距上次问已过 24 小时（同一冲突不反复烦人） */
export function askable(root, { now = Date.now(), cooldownMs = DAY } = {}) {
  return pendingConflicts(root).filter((c) => !c.askedAt || now - Date.parse(c.askedAt) > cooldownMs)
}

export function markAsked(root, keys, { at = new Date().toISOString() } = {}) {
  const list = load(root)
  for (const c of list) if (keys.includes(c.key) && !c.resolved) c.askedAt = at
  save(root, list)
  return { asked: keys.length }
}

export function resolveConflict(root, key, { choice = '', at = new Date().toISOString() } = {}) {
  const list = load(root)
  const c = list.find((x) => x.key === key && !x.resolved)
  if (!c) return { ok: false, reason: '没有这个待证冲突' }
  c.resolved = true
  c.choice = choice
  c.resolvedAt = at
  save(root, list)
  return { ok: true, key }
}
