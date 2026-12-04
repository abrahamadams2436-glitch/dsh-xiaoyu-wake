// 导入 collect 原料层：把会话原文变成事件。
// 时间只有「MM-DD HH:MM」，同分钟无法用时间区分先后 —— 所以排序键是
// 日期 → 时分 → 文件内原始序号（文件里的顺序就是发生顺序）。
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const LINE = /^-\s*(\d{2})-(\d{2})\s+(\d{2}):(\d{2})\s+(用户|我|他|助手|assistant|user)[：:]\s*(.*)$/
const hash = (s) => createHash('sha256').update(String(s).replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16)

export function parseCollectFile(text, { year, session, tzOffsetMin = 480 }) {
  const out = []
  let idx = 0
  for (const line of String(text).split('\n')) {
    const m = line.match(LINE)
    if (!m) continue
    idx += 1
    const [, mm, dd, hh, mi, who, body] = m
    const sign = tzOffsetMin >= 0 ? '+' : '-'
    const abs = Math.abs(tzOffsetMin)
    const tz = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
    const iso = new Date(`${year}-${mm}-${dd}T${hh}:${mi}:00${tz}`).toISOString()
    out.push({ seqInFile: idx, ts: iso, role: /^(我|助手|assistant)$/.test(who) ? 'assistant' : 'user', text: body, session })
  }
  return out
}

export function readCollectDir(dir, { tzOffsetMin = 480 } = {}) {
  if (!existsSync(dir)) return []
  const days = readdirSync(dir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()
  const all = []
  for (const day of days) {
    const year = day.slice(0, 4)
    for (const f of readdirSync(join(dir, day)).filter((x) => x.endsWith('.md')).sort()) {
      const session = (f.match(/session-([0-9a-f-]+)\.md/) || [])[1] || f.replace(/\.md$/, '')
      const items = parseCollectFile(readFileSync(join(dir, day, f), 'utf8'), { year, session, tzOffsetMin })
      for (const it of items) all.push({ ...it, file: f, day })
    }
  }
  // 排序：时间 → 文件名 → 文件内序号（同分钟靠这两层定先后）
  all.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.file.localeCompare(b.file) || a.seqInFile - b.seqInFile)
  return all
}

/** 转成事件；用「文本指纹」去重，避免和 journal 导入、实时采集撞车 */
export function toEvents(items, { device = 'collect', existing = new Set() } = {}) {
  const out = []
  const seen = new Set(existing)
  for (const it of items) {
    const h = hash(it.text)
    if (seen.has(h)) continue
    seen.add(h)
    out.push({
      id: `${device}:${it.session}:${it.seqInFile}`,
      device,
      session: it.session,
      seq: it.seqInFile,
      ts: it.ts,
      role: it.role,
      text: it.text,
      meta: { importedFrom: `collect/${it.day}/${it.file}`, textHash: h },
    })
  }
  return out
}

export const textHash = hash
