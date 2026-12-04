// 旧库导入（只读旧文件，不写旧库）。
// 锚点 → 已巩固条目（imported:true，不参与闸门）；journal → 事件（本地时间 +08:00 转 UTC）。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hashOf } from './store.mjs'

const SKIP = /^(INDEX|README|_|backup-|archive-)/

export function parseAnchorFile(file, raw) {
  const lines = String(raw).split('\n')
  const title = (lines.find((l) => l.startsWith('# ')) || '').slice(2).trim()
  const meta = {}
  for (const l of lines) {
    const m = l.match(/^>\s*([^：:]+)[：:]\s*(.*)$/)
    if (m) meta[m[1].trim()] = m[2].trim()
    const t = l.match(/^>\s*记录于\s+(\S+)/)
    if (t) meta['记录于'] = t[1]
  }
  const body = lines.filter((l) => l && !l.startsWith('#') && !l.startsWith('>')).join('\n').trim()
  const at = meta['记录于'] || '2026-01-01T00:00:00Z'
  const tags = (meta['标签'] || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean)
  const cues = (meta['线索'] || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean)
  const topic = meta['主题'] || ''
  return {
    id: `anc-${hashOf(file)}`,
    imported: true,
    from: at,
    to: at,
    n: 1,
    title,
    gist: (body || title).replace(/\s+/g, ' ').slice(0, 80),
    text: body || title,
    topics: [...new Set([...tags, ...cues])].slice(0, 10),
    entities: [],
    scene: meta['场景'] || '',
    question: '',
    salience: /雷点|承诺|人格/.test(topic) ? 'high' : 'low',
    signals: [],
    cue: cues.length ? cues : tags,
    category: topic || '未分类',
    sources: [`file:${file}`],
  }
}

export function importAnchors(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.endsWith('.md') && !SKIP.test(f)).map((f) => parseAnchorFile(f, readFileSync(join(dir, f), 'utf8')))
}

export function importJournal(dir, device = 'legacy', { tzOffsetMin = 480 } = {}) {
  if (!existsSync(dir)) return []
  const out = []
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.md'))) {
    const year = (f.match(/^(\d{4})/) || [])[1] || String(new Date().getFullYear())
    let seq = 0
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      const m = line.match(/^-\s*(\d{2})-(\d{2})\s+(\d{2}):(\d{2})\s+(session-\w+)?\s*(.*)$/)
      if (!m) continue
      seq += 1
      const [, mm, dd, hh, mi, sess, body] = m
      const sign = tzOffsetMin >= 0 ? '+' : '-'
      const abs = Math.abs(tzOffsetMin)
      const tz = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
      const ts = new Date(`${year}-${mm}-${dd}T${hh}:${mi}:00${tz}`).toISOString()
      out.push({
        id: `${device}:${f}:${seq}`,
        device,
        session: sess || 'journal',
        seq,
        ts,
        role: /他：|我：/.test(body) ? 'user' : 'other',
        text: body.replace(/^(他|我)：/, ''),
        meta: { importedFrom: f },
      })
    }
  }
  return out
}

export function writeImported(root, { items = [], events = [] }) {
  const cdir = join(root, 'consolidated')
  mkdirSync(cdir, { recursive: true })
  let wrote = 0
  for (const it of items) {
    writeFileSync(join(cdir, `${it.id}.json`), JSON.stringify(it), 'utf8')
    wrote += 1
  }
  return { items: wrote, events: events.length }
}

export function overview(items, events) {
  const by = {}
  for (const it of items) by[it.category] = (by[it.category] || 0) + 1
  return { items: items.length, events: events.length, byCategory: by }
}
