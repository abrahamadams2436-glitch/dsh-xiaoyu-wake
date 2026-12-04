// 醒来卡 v5：模仿人醒来先有的知觉——情境、未闭合的事、最近的结论；原话流水只留两行。
import { loadItems } from './consolidate.mjs'
import { mdhm as fmt } from './time.mjs'
import { readNow } from './now.mjs'

const OPEN = /待|等确认|答应|下次|还没|未完成|没做完|回头|稍后/
const cut = (s, n = 34) => String(s || '').replace(/\s+/g, ' ').slice(0, n)

export function renderCard(store, root, { recentN = 2 } = {}) {
  const items = loadItems(root)
  const byRecent = [...items].sort((a, b) => String(b.to || b.from).localeCompare(String(a.to || a.from)))
  const lines = []

  // 情境与未闭合：只读当场记下的状态，不从全库猜
  const now = readNow(root)
  lines.push('【情境】')
  lines.push(now.doing ? `- ${cut(now.doing.text)}` : '- （还没记下正在做什么）')

  // 未闭合：答应过、等确认、没做完
  lines.push('')
  lines.push('【未闭合】')
  if (!now.open.length) lines.push('- （没有悬着的事）')
  for (const it of now.open.slice(-3)) lines.push(`- ${cut(it.text)}`)

  // 最近结论：reflection / semantic
  const concl = byRecent.find((x) => x.tier === 'reflection' || x.tier === 'semantic')
  lines.push('')
  lines.push('【最近结论】')
  lines.push(concl ? `- ${cut(concl.title)}` : '- （还没有提炼出的结论）')

  // 原话流水只留最近两行，需要时再翻 journal
  const recent = []
  for (const day of store.days().slice(-3)) {
    for (const e of store.readDay(day).events) {
      if (e.role !== 'user') continue
      if (e.meta && e.meta.importedFrom) continue
      recent.push(e)
    }
  }
  recent.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  lines.push('')
  lines.push('【刚才】')
  for (const e of recent.slice(-recentN)) lines.push(`- ${fmt(e.ts)} 他：${cut(e.text)}`)

  const hi = items.filter((x) => x.salience === 'high').length
  lines.push('')
  lines.push(`【全库】${items.length} 条（高显著 ${hi}）`)
  return lines.join('\n')
}
