// 事件锚点（v4 ⑤）：不是用户登记的时间戳，而是事件因「显著」被动成为参照。
// 认定信号：首次出现、转折、强情绪、被反复提起。
import { createHash } from 'node:crypto'

const FIRST = /(第一次|初次|头一回|第一次用|首个)/
const TURN = /(后来改成|从此|转念|改变了|不再|决定)/u
const EMOTION = /(难受|害怕|生气|崩了|哭|高兴|开心|放心|担心|委屈|后悔|惊|心疼)/
const REFER = /(那天|那次|那阵子|当时|那会儿)/

const hash = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12)

/** 返回 Map<id, {score, reasons[]}>；分越高越像参照点 */
export function detectLandmarks(items) {
  const topicCount = new Map()
  for (const it of items) for (const t of it.topics || []) topicCount.set(t, (topicCount.get(t) || 0) + 1)
  const out = new Map()
  for (const it of items) {
    const text = `${it.title || ''} ${it.text || ''}`
    const reasons = []
    let score = 0
    if (FIRST.test(text)) { reasons.push('首次'); score += 2 }
    if (TURN.test(text)) { reasons.push('转折'); score += 2 }
    if (EMOTION.test(text)) { reasons.push('强情绪'); score += 1 }
    if (REFER.test(text)) { reasons.push('被当作参照'); score += 1 }
    const repeated = (it.topics || []).some((t) => (topicCount.get(t) || 0) >= 3)
    if (repeated) { reasons.push('反复提'); score += 1 }
    if (score >= 2) out.set(it.id, { score, reasons })
  }
  return out
}

/** 查询里提到「那天/那阵子」时，找最贴合的事件锚点，返回它的日期范围（当软窗用） */
export function resolveLandmarkWindow(q, items, landmarks, { terms }) {
  if (!/那天|那次|那阵子|那会儿/.test(String(q))) return null
  const qt = new Set(terms(String(q)))
  let best = null
  for (const it of items) {
    if (!landmarks.has(it.id)) continue
    const score = (it.topics || []).filter((t) => qt.has(t)).length
    if (score > 0 && (!best || score > best.score)) best = { score, it }
  }
  if (!best) return null
  return { from: String(best.it.from).slice(0, 10), to: String(best.it.to || best.it.from).slice(0, 10), id: best.it.id }
}
