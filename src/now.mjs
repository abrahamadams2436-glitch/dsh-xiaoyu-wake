// 正在进行 / 悬而未决：当场记下，完成即关，不靠事后从文本推断。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const file = (root) => join(root, 'state', 'now.json')

export function readNow(root) {
  try {
    const j = JSON.parse(readFileSync(file(root), 'utf8'))
    return { doing: j.doing || null, open: Array.isArray(j.open) ? j.open : [] }
  } catch { return { doing: null, open: [] } }
}

function save(root, s) {
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(file(root), JSON.stringify(s), 'utf8')
}

const id = () => Math.random().toString(36).slice(2, 8)

export function setDoing(root, text, device = '') {
  const s = readNow(root)
  s.doing = text ? { text: String(text).slice(0, 60), at: new Date().toISOString(), device } : null
  save(root, s)
  return s
}

export function addOpen(root, text, device = '') {
  const s = readNow(root)
  const item = { id: id(), text: String(text).slice(0, 60), at: new Date().toISOString(), device }
  s.open = [...s.open, item].slice(-5)
  save(root, s)
  return item
}

export function closeOpen(root, key, device = '') {
  const s = readNow(root)
  const before = s.open.length
  const hit = s.open.filter((x) => x.id === key || String(x.text).includes(String(key)))
  s.open = s.open.filter((x) => x.id !== key && !String(x.text).includes(String(key)))
  for (const h of hit) appendClosed(root, device, h.id)
  save(root, s)
  return before - s.open.length
}

export function expireOpen(root, days = 7) {
  const s = readNow(root)
  const cut = Date.now() - days * 86400000
  s.open = s.open.filter((x) => Date.parse(x.at) > cut)
  save(root, s)
  return s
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

export function mergeNow(local, remotes, closedIds = new Set()) {
  const all = [local, ...remotes].filter(Boolean)
  const doing = all.map((x) => x.doing).filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at)))[0] || null
  const map = new Map()
  for (const s of all) for (const o of s.open || []) if (!closedIds.has(o.id) && !map.has(o.id)) map.set(o.id, o)
  const open = [...map.values()].sort((a, b) => String(a.at).localeCompare(String(b.at))).slice(-5)
  return { doing, open }
}
