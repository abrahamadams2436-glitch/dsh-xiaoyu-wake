// 遗忘（v4）：确认使用才续命；30 天未被用 → 待沉清单；24 小时不干预才真沉；
// 高显著（雷点/承诺/人格）不沉，转锚点。沉 = 立墓碑 + 从索引移除。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const DAY = 86400000
export const SINK_AFTER_DAYS = 30
export const COOLING_MS = 24 * 60 * 60 * 1000
const KEEP_CATEGORIES = /雷点|承诺|人格|重要时刻/

const statePath = (root, f) => join(root, 'state', f)

function readJsonl(p) {
  if (!existsSync(p)) return []
  const out = []
  for (const l of readFileSync(p, 'utf8').split('\n')) {
    if (!l.trim()) continue
    try { out.push(JSON.parse(l)) } catch { /* 坏行忽略 */ }
  }
  return out
}

export function recordUse(root, ids, { at = new Date().toISOString(), kind = 'confirmed' } = {}) {
  mkdirSync(join(root, 'state'), { recursive: true })
  const lines = ids.map((id) => JSON.stringify({ id, at, kind }) + '\n').join('')
  appendFileSync(statePath(root, 'usages.jsonl'), lines, 'utf8')
  return { recorded: ids.length }
}

export function revokeUse(root, id, { at = new Date().toISOString() } = {}) {
  mkdirSync(join(root, 'state'), { recursive: true })
  appendFileSync(statePath(root, 'usages.jsonl'), JSON.stringify({ id, at, kind: 'revoked' }) + '\n', 'utf8')
  return { revoked: id }
}

/** 每条内容最近一次「确认使用」的时间；撤销也算一条记录，以后来的为准 */
export function lastUsedMap(root) {
  const map = new Map()
  for (const r of readJsonl(statePath(root, 'usages.jsonl'))) {
    if (r.kind === 'self-claim') continue // 自报不算续命
    if (r.kind === 'revoked') { map.delete(r.id); continue } // 撤销 = 没被用过
    map.set(r.id, r.at)
  }
  return map
}

/**
 * 提取时间序列（ACT-R base-level 的输入）。
 *
 * 判据（2026-12-19 定，用语料量的）：
 * - 按「天」去重：同一天被召回 390 次和 1 次是一回事。
 * - **只算「用上」，不算「被召回」**：召回 3208 次里只有 71 次真写进了回复（2.2%），
 *   其余 97.8% 是白召回。把召回当提取，等于给噪音发强度。
 */
export function buildHits(root) {
  const hits = new Map()
  const seen = new Set()
  for (const r of readJsonl(statePath(root, 'usages.jsonl'))) {
    // 只认 acted-on（MemUse 的 Influence 顶档）。referenced / none 都不算加固。
    if (r.kind !== 'acted-on') continue
    if (!r.id || !r.at) continue
    const n = Date.parse(r.at)
    if (!Number.isFinite(n)) continue
    const day = String(r.at).slice(0, 10)
    const key = `${r.id}|${day}`
    if (seen.has(key)) continue // 同一天只算一次
    seen.add(key)
    if (!hits.has(r.id)) hits.set(r.id, { times: [] })
    hits.get(r.id).times.push(r.at)
  }
  return hits
}

/** 待沉候选：超 30 天没被确认使用，且不是高显著 */
export function planSink(items, lastUsed, { now = Date.now(), days = SINK_AFTER_DAYS } = {}) {
  const out = []
  for (const it of items) {
    if (KEEP_CATEGORIES.test(String(it.category || '')) || it.salience === 'high') continue
    const last = lastUsed.get(it.id) || it.from
    const age = now - Date.parse(last)
    if (Number.isFinite(age) && age > days * DAY) out.push({ id: it.id, title: it.title, last, days: Math.floor(age / DAY) })
  }
  return out
}

/** 冷静期：第一次上榜只登记时间；满 24 小时仍在榜上才执行 */
export function coolingGate(root, candidates, { now = Date.now(), coolingMs = COOLING_MS } = {}) {
  const p = statePath(root, 'pending-sink.json')
  let prev = {}
  try { prev = JSON.parse(readFileSync(p, 'utf8')) } catch { prev = {} }
  const next = {}
  const ready = []
  const listed = []
  for (const c of candidates) {
    const since = prev[c.id] ? Date.parse(prev[c.id]) : now
    next[c.id] = new Date(since).toISOString()
    if (now - since >= coolingMs) ready.push(c)
    else listed.push({ ...c, since: new Date(since).toISOString() })
  }
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(p, JSON.stringify(next), 'utf8')
  return { ready, listed }
}

export function listPendingSink(root) {
  try { return Object.entries(JSON.parse(readFileSync(statePath(root, 'pending-sink.json'), 'utf8'))).map(([id, since]) => ({ id, since })) } catch { return [] }
}

/** 执行沉档：立墓碑（why=sink），交由同步传播。
 *  第二道闸：即使上游算错，身份/雷点/承诺/高显著也一律拒绝沉。 */
export function applySink(root, ids, { at = new Date().toISOString(), items = [] } = {}) {
  if (!ids.length) return { sunk: 0, refused: [] }
  const protectedIds = new Set((items || [])
    .filter((x) => KEEP_CATEGORIES.test(String(x.category || '')) || x.salience === 'high')
    .map((x) => x.id))
  const safe = ids.filter((id) => !protectedIds.has(id))
  const refused = ids.filter((id) => protectedIds.has(id))
  if (!safe.length) return { sunk: 0, refused }
  mkdirSync(join(root, 'state'), { recursive: true })
  appendFileSync(statePath(root, 'tombstones.jsonl'), safe.map((id) => JSON.stringify({ id, why: 'sink', at }) + '\n').join(''), 'utf8')
  return { sunk: safe.length, refused }
}
