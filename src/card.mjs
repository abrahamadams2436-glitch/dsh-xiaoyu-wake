// 醒来卡 v6：模仿人醒来先有的知觉——本窗情境、别处情境、未闭合、最近结论；原话流水只留本窗两行。
// v6 改动：情境按会话分格显示（同一份状态里多扇窗并存），未闭合标来源，原话只取本窗。
import { loadItems } from './consolidate.mjs'
import { mdhm as fmt } from './time.mjs'
import { readNow } from './now.mjs'

const cut = (s, n = 34) => String(s || '').replace(/\s+/g, ' ').slice(0, n)
const short = (sid) => { const s = String(sid || ''); if (!s || s === 'legacy') return '旧'; return s.replace(/^session-/, '').slice(0, 8) }
const mins = (t) => { const d = Date.parse(t); return Number.isFinite(d) ? Math.max(0, Math.round((Date.now() - d) / 60000)) : -1 }
const ago = (t) => {
  const m = mins(t)
  if (m < 0) return '时间不明'
  if (m < 1) return '刚刚'
  if (m < 60) return `${m} 分钟前`
  return `${Math.round(m / 60)} 小时前`
}
const STALE_MIN = 30
const stale = (t) => (mins(t) >= STALE_MIN ? '（旧）' : '')

export function renderCard(store, root, { recentN = 2, session = '' } = {}) {
  // 会话号统一截 40 位：事件库里存的就是 40 位，全 id 直接比会对不上（实测过）
  session = String(session || '').slice(0, 40)
  const items = loadItems(root)
  const byRecent = [...items].sort((a, b) => String(b.to || b.from).localeCompare(String(a.to || a.from)))
  const lines = []

  // 情境：只读当场记下的状态，不从全库猜；本窗在前，别处标会话号
  const now = readNow(root, session)
  const others = Object.entries(now.doings || {})
    .filter(([k, v]) => k !== session && v && v.text)
    .sort((a, b) => String(b[1].at).localeCompare(String(a[1].at)))
  lines.push('【情境】')
  lines.push(now.doing ? `- 本窗 ${ago(now.doing.at)}：${cut(now.doing.text)}${stale(now.doing.at)}` : '- 本窗：（还没记下正在做什么）')
  for (const [k, v] of others.slice(0, 3)) lines.push(`- 别处 ${short(k)} ${ago(v.at)}：${cut(v.text)}${stale(v.at)}`)

  // 未闭合：答应过、等确认、没做完；每条标是谁那扇窗提的
  lines.push('')
  lines.push('【未闭合】')
  if (!now.open.length) lines.push('- （没有悬着的事）')
  for (const it of now.open.slice(-5)) {
    const tag = it.session ? (it.session === session ? '（本窗）' : `（${short(it.session)}）`) : '（旧）'
    lines.push(`- ${cut(it.text)}${tag}`)
  }

  // 最近结论：reflection / semantic
  const concl = byRecent.find((x) => x.tier === 'reflection' || x.tier === 'semantic')
  lines.push('')
  lines.push('【最近结论】')
  lines.push(concl ? `- ${cut(concl.title)}` : '- （还没有提炼出的结论）')

  // 原话流水：只取本窗的最近两行；别窗的话要看，去翻 journal 或检索
  const recent = []
  for (const day of store.days().slice(-3)) {
    for (const e of store.readDay(day).events) {
      if (e.role !== 'user') continue
      if (e.meta && e.meta.importedFrom) continue
      if (session && e.session !== session) continue
      recent.push(e)
    }
  }
  recent.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  lines.push('')
  lines.push('【刚才】')
  if (!recent.length) lines.push('- （本窗还没有原话）')
  else for (const e of recent.slice(-recentN)) lines.push(`- ${fmt(e.ts)} 他：${cut(e.text)}`)

  const hi = items.filter((x) => x.salience === 'high').length
  lines.push('')
  lines.push(`【全库】${items.length} 条（高显著 ${hi}）`)
  return lines.join('\n')
}
