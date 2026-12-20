// 合并（v4）：先删（墓碑）→ 再并（并集）→ 后传。
// 规则来源：锚点两边都留；主档两行都留；删除靠墓碑，先删才不会"删了又被并回来"。
import { existsSync, readFileSync, readdirSync, copyFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseIdLine } from './maindoc.mjs'

const LOG = '### 更新记录'

/** 读本机墓碑（主档行 id / 锚点文件名 / 条目 id 都有）。 */
export function readTombstones(root) {
  try {
    return readFileSync(join(root, 'state', 'tombstones.jsonl'), 'utf8')
      .split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
  } catch { return [] }
}

export function readTombstoneIds(root) {
  return new Set(readTombstones(root).map((t) => String(t && t.id || '')).filter(Boolean))
}

/** file:xxx / 路径 → 文件名；墓碑可能写的是名字，也可能写的是全路径。 */
export const baseNameOf = (s) => String(s || '').replace(/^file:/, '').split(/[\\/]/).pop()


export function parseEntries(doc) {
  const lines = String(doc).split('\n')
  const head = lines.findIndex((l) => l.trim() === LOG)
  if (head < 0) return { lines, head: -1, end: -1, entries: [] }
  let end = lines.length
  for (let i = head + 1; i < lines.length; i += 1) {
    if (/^###\s/.test(lines[i]) || /^##\s/.test(lines[i])) { end = i; break }
  }
  const entries = []
  for (let i = head + 1; i < end; i += 1) {
    const line = String(lines[i])
    if (!line.startsWith('- ')) continue
    const parsed = parseIdLine(line)
    // 没有编号的旧行也要算：它们同样是记忆，不能因为格式旧就被合并忽略
    entries.push({ line: i, id: parsed ? parsed.id : `text:${line.trim()}`, text: line, keyless: !parsed })
  }
  return { lines, head, end, entries }
}

/**
 * 主档并集：按行 id 合并。
 * 同 id 同内容 → 一条；同 id 不同内容（两边都改过）→ 两条都留，后者追加「（改口）」。
 */
/** 主档里除「更新记录」之外的节；用于判断另一台是否改过身份/规则/关系等不能静默覆盖的内容。 */
export function withoutUpdateLog(doc) {
  const lines = String(doc || '').replace(/\r\n/g, '\n').split('\n')
  const p = parseEntries(doc)
  if (p.head < 0) return lines.join('\n').trim()
  return [...lines.slice(0, p.head), ...lines.slice(p.end)].join('\n').trim()
}

export function sameNonLogSections(docA, docB) {
  return withoutUpdateLog(docA) === withoutUpdateLog(docB)
}

export function mergeMainDoc(docA, docB, { mark = '（改口）' } = {}) {
  const a = parseEntries(docA)
  const b = parseEntries(docB)
  if (a.head < 0 || b.head < 0) throw new Error('两边都必须有「### 更新记录」')
  const map = new Map()
  for (const e of a.entries) map.set(e.id, [e.text])
  for (const e of b.entries) {
    if (!map.has(e.id)) { map.set(e.id, [e.text]); continue }
    const prev = map.get(e.id)
    if (!prev.includes(e.text)) prev.push(`${e.text} ${mark}`) // 两条都留
  }
  const out = [...a.entries.map((e) => e.text)]
  for (const [, texts] of [...map.entries()]) {
    for (const t of texts) if (!out.includes(t)) out.push(t)
  }
  // 保留 A 的结构，把缺失行插到更新记录末尾
  const lines = [...a.lines.slice(0, a.end)]
  for (const t of out) if (!a.entries.some((e) => e.text === t)) lines.push(t)
  return { doc: [...lines, ...a.lines.slice(a.end)].join('\n'), added: out.length - a.entries.length, conflicts: [...map.values()].filter((v) => v.length > 1).length }
}

/** 事件并集：按 id 去重 */
export function mergeEvents(listA, listB) {
  const m = new Map()
  for (const e of listA) m.set(e.id, e)
  let added = 0
  for (const e of listB) if (!m.has(e.id)) { m.set(e.id, e); added += 1 }
  return { events: [...m.values()].sort((x, y) => Date.parse(x.ts) - Date.parse(y.ts)), added }
}

/** 锚点并集：同名不同内容 → 两条都留，后者加设备后缀 */
export function mergeAnchorDirs(dirA, dirB) {
  const a = new Set(existsSync(dirA) ? readdirSync(dirA).filter((f) => f.endsWith('.md')) : [])
  const b = existsSync(dirB) ? readdirSync(dirB).filter((f) => f.endsWith('.md')) : []
  let added = 0
  let conflicts = 0
  for (const f of b) {
    const src = join(dirB, f)
    const dst = join(dirA, f)
    if (!a.has(f)) { copyFileSync(src, dst); added += 1; continue }
    const same = readFileSync(src, 'utf8') === readFileSync(dst, 'utf8')
    if (same) continue
    const alt = join(dirA, f.replace(/\.md$/, `-${(f.match(/-(\w{2,8})\.md$/) || [])[1] || 'other'}.md`))
    writeFileSync(alt, readFileSync(src, 'utf8'))
    conflicts += 1
    added += 1
  }
  return { added, conflicts }
}

/** 墓碑：先删。tombstones = [{id, why}]，id 可以是主档行 id 或锚点文件名 */
export function applyTombstones(mainDoc, items, tombstones) {
  const dead = new Set((tombstones || []).map((t) => t.id))
  if (!dead.size) return { doc: mainDoc, removed: 0, items }
  const lines = String(mainDoc).split('\n')
  const keep = lines.filter((l) => {
    if (!l.startsWith('- ')) return true
    const parsed = parseIdLine(l)
    return !(parsed && dead.has(parsed.id))
  })
  const kept = items.filter((x) => !dead.has(x.id) && !dead.has(x.file))
  return { doc: keep.join('\n'), removed: lines.length - keep.length, items: kept }
}
