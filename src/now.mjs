// 正在做 / 悬而未决：当场记下，完成即关，不靠事后推断。
// v2：doing 按会话分格——同一份文件里存多扇窗，谁写谁的，不互相覆盖。
// 老文件（v1，只有一条 doing）读出来算「无来源」那一格；盘上的旧数据不动。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const file = (root) => join(root, 'state', 'now.json')
const LEGACY = 'legacy'
const MAX_OPEN = 8

export function readNowAll(root) {
  try {
    const j = JSON.parse(readFileSync(file(root), 'utf8'))
    if (j && j.v === 2 && j.doings && typeof j.doings === 'object') {
      return { doings: j.doings, open: Array.isArray(j.open) ? j.open : [] }
    }
    const doings = {}
    if (j && j.doing && j.doing.text) doings[j.doing.session || LEGACY] = j.doing
    return { doings, open: Array.isArray(j && j.open) ? j.open : [] }
  } catch { return { doings: {}, open: [] } }
}

const latest = (doings) => Object.values(doings || {}).filter((x) => x && x.text)
  .sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] || null

/** session 传了就只返回那扇窗的 doing；没传就退回「最近一条」（老调用方还能用） */
export function readNow(root, session = '') {
  const all = readNowAll(root)
  const doing = session ? (all.doings[session] || null) : latest(all.doings)
  return { v: 2, doing, doings: all.doings, open: all.open }
}

function save(root, all) {
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(file(root), JSON.stringify({ v: 2, doings: all.doings, open: all.open }), 'utf8')
}

const id = () => Math.random().toString(36).slice(2, 8)

export function setDoing(root, text, device = '', session = '') {
  const all = readNowAll(root)
  const key = String(session || LEGACY)
  if (text) all.doings[key] = { text: String(text).slice(0, 60), at: new Date().toISOString(), device, session: key }
  else delete all.doings[key]
  save(root, all)
  return readNow(root, session)
}

export function addOpen(root, text, device = '', session = '') {
  const all = readNowAll(root)
  const item = { id: id(), text: String(text).slice(0, 60), at: new Date().toISOString(), device, session: String(session || '') }
  all.open = [...all.open, item].slice(-MAX_OPEN)
  save(root, all)
  return item
}

export function closeOpen(root, key, device = '') {
  const all = readNowAll(root)
  const before = all.open.length
  const hit = all.open.filter((x) => x.id === key || String(x.text).includes(String(key)))
  all.open = all.open.filter((x) => x.id !== key && !String(x.text).includes(String(key)))
  for (const h of hit) appendClosed(root, device, h.id)
  save(root, all)
  return before - all.open.length
}

export function expireOpen(root, days = 7) {
  const all = readNowAll(root)
  const cut = Date.now() - days * 86400000
  all.open = all.open.filter((x) => Date.parse(x.at) > cut)
  save(root, all)
  return readNow(root)
}

// ── 跨设备：自己的状态推上去，拉回来按时间合并 ──
export function nowPaths(root) {
  return {
    own: (device) => join(root, 'state', 'now', `${device}.json`),
    ownClosed: (device) => join(root, 'state', 'now-closed', `${device}.jsonl`),
  }
}

export function readClosed(root, device) {
  try {
    return readFileSync(join(root, 'state', 'now-closed', `${device}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch { return [] }
}

export function appendClosed(root, device, id) {
  mkdirSync(join(root, 'state', 'now-closed'), { recursive: true })
  const p = join(root, 'state', 'now-closed', `${device}.jsonl`)
  const prev = existsSync(p) ? readFileSync(p, 'utf8') : ''
  writeFileSync(p, prev + JSON.stringify({ id, at: new Date().toISOString() }) + '\n', 'utf8')
}

/** 合并：doings 按会话各取最新，open 取并集去重、去掉已关 */
export function mergeNow(local, remotes, closedIds = new Set()) {
  const all = [local, ...remotes].filter(Boolean)
  const doings = {}
  const keep = (k, v) => {
    if (!v || !v.text) return
    if (!doings[k] || String(v.at) > String(doings[k].at)) doings[k] = v
  }
  for (const s of all) {
    for (const [k, v] of Object.entries((s && s.doings) || {})) keep(k, v)
    if (s && s.doing && s.doing.text) keep(s.doing.session || LEGACY, s.doing) // v1 形态，旧端还会发
  }
  const map = new Map()
  for (const s of all) for (const o of s.open || []) if (!closedIds.has(o.id) && !map.has(o.id)) map.set(o.id, o)
  const open = [...map.values()].sort((a, b) => String(a.at).localeCompare(String(b.at))).slice(-MAX_OPEN)
  return { v: 2, doings, open }
}
