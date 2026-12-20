// 锚点（v4）：一条一文件，格式与旧库一致，便于将来迁移。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hashOf } from './store.mjs'
import { stampOf, localIso } from './time.mjs'


export function saveAnchor(dir, { title, body, topic = '事件', kind = '事', cue = '', scene = '', tags = '', device = '', supersedes = '', session = '' }) {
  const t = String(title || '').trim()
  const b = String(body || '').trim()
  if (!t || !b) return { ok: false, reason: '标题与正文都不能为空' }
  mkdirSync(dir, { recursive: true })
  const now = new Date()
  const stamp = stampOf(now)
  const name = `${stamp}-${hashOf(t + b)}-${t.replace(/[\\/:*?"<>|\s]/g, '-').slice(0, 24)}.md`
  const file = join(dir, name)
  if (existsSync(file)) return { ok: true, file, title: t, duplicated: true }
  const meta = [
    `> 记录于 ${localIso(now)}`,
    `> 主题：${topic}`,
    `> 类别：${kind}`,
    '> 引用：[#空白]',
    tags ? `> 标签：${tags}` : '',
    cue ? `> 线索：${cue}` : '',
    scene ? `> 场景：${scene}` : '',
    session ? `> 会话：${session}` : '',
    device ? `> 设备：${device}` : '',
    supersedes ? `> 取代：${supersedes}` : '',
  ].filter(Boolean)
  const lines = [`# ${t}`, '', ...meta, '', b, ''].join('\n')
  writeFileSync(file, lines, 'utf8')
  return { ok: true, file, title: t }
}

export function listAnchors(dir, limit = 10) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.endsWith('.md')).sort().reverse().slice(0, limit).map((f) => {
    const raw = readFileSync(join(dir, f), 'utf8')
    return { file: f, title: (raw.split('\n').find((l) => l.startsWith('# ')) || '').slice(2).trim() }
  })
}

/** 去重视图：同标题 + 同内容 → 一条；同标题不同内容 → 新的在前，旧的标「已被取代」但都留着 */
export function dedupeAnchors(dir) {
  if (!existsSync(dir)) return []
  const files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort().reverse() // 新的在前
  const groups = new Map()
  for (const f of files) {
    const raw = readFileSync(join(dir, f), 'utf8')
    const title = (raw.split('\n').find((l) => l.startsWith('# ')) || '').slice(2).trim()
    const body = raw.split('\n').filter((l) => l && !l.startsWith('#') && !l.startsWith('>')).join('\n').trim()
    if (!groups.has(title)) groups.set(title, [])
    groups.get(title).push({ file: f, raw, body, hash: hashOf(body) })
  }
  const out = []
  for (const [title, list] of groups.entries()) {
    const seen = new Set()
    let newest = true
    for (const it of list) {
      if (seen.has(it.hash)) { out.push({ ...it, title, duplicate: true, superseded: true }); continue }
      seen.add(it.hash)
      out.push({ ...it, title, duplicate: false, superseded: !newest })
      newest = false
    }
  }
  return out
}
