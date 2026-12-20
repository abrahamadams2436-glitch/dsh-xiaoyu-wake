// 醒来卡 v8：模仿人醒来先有的知觉——本窗情境、别处情境、未闭合、最近结论；原话流水优先本窗。
// v8 改动：接上一窗从 2 轮/每句 80 字加深到 3 轮/他 100 字/我 上几轮 220 字/最后一句 500 字
// （②b 复测里 #5、#19 输在 80 字把定义和口径截掉了）。
// v7 改动：新窗口本窗没有原话时，接上上一扇窗的收尾；「别处」的时间按该会话最后一条事件算，
// 不再只看 mem_state 手写 title 的 at（接得上，靠的是真实会话尾部，不是手动标题）。
// v6 改动：情境按会话分格显示（同一份状态里多扇窗并存），未闭合标来源。
import { loadItems } from './consolidate.mjs'
import { buildIndex } from './index.mjs'
import { pickRecalls } from './autorecall.mjs'
import { buildHits } from './forget.mjs'
import { cosine } from './embed.mjs'
import { appendFileSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { mdhm as fmt, ymdhm, tzOffset } from './time.mjs'
import { readNow } from './now.mjs'
import { writeLastRecall } from './recall-state.mjs'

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

// 常驻规则：插件只提供槽位与注入，不内置任何一条内容。
// 规则是这个人的东西，来源是 <root>/resident-rules.json；文件没有就不出这一段——
// 新用户装上来应该是干净的，不该继承别人的规矩。
const RULE_MAX_CHARS = 420
const RULE_MAX_COUNT = 14

function loadRules(root) {
  try {
    const doc = JSON.parse(readFileSync(join(root, 'resident-rules.json'), 'utf8'))
    const list = (doc.rules || []).filter((r) => r && r.retired !== true && String(r.text || '').trim()).map((r) => String(r.text).trim())
    const cap = Number(doc.maxChars) || RULE_MAX_CHARS
    const out = []
    let chars = 0
    for (const text of list.slice(0, RULE_MAX_COUNT)) {
      chars += [...text].length
      if (chars > cap) break
      out.push(text)
    }
    return out
  } catch { return [] }
}

let idxCache = { key: '', index: null }
const NOISE = /<(speak-up|system-reminder|goal_round|tool_result|command)\b|SCHEDULE REMINDER|群里很久没人说话了|^\[\[不回\]\]/i
export const usable = (x) => !NOISE.test(String(x.title || '') + String(x.gist || '').slice(0, 200))
function noiseSet(root) {
  try { return new Set(JSON.parse(readFileSync(join(root, 'state', 'noise-ids.json'), 'utf8')).ids || []) } catch { return new Set() }
}
function indexOf(items, noise) {
  const key = `${items.length}:${items[0] && items[0].to}:${items[items.length - 1] && items[items.length - 1].to}`
  if (idxCache.key !== key) idxCache = { key, index: buildIndex(items.filter((x) => usable(x) && !noise.has(x.id))) }
  return idxCache.index
}

// 语义：查询向量在收到消息时就异步算好（渲染是同步的，这里只做余弦）
let vecCache = { stamp: 0, map: null }
function itemVectors(root) {
  const p = join(root, 'state', 'vectors.json')
  let stamp = 0
  try { stamp = statSync(p).mtimeMs } catch { return null }
  if (vecCache.stamp !== stamp) {
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8'))
      const map = new Map()
      for (const [id, v] of Object.entries(raw)) map.set(id, v && v.v ? v.v : v)
      vecCache = { stamp, map }
    } catch { return null }
  }
  return vecCache.map
}

function semanticRanks(root, session) {
  try {
    const qv = JSON.parse(readFileSync(join(root, 'state', 'last-user-vec.json'), 'utf8'))
    if (!qv || !qv.v || Date.now() - Number(qv.at) > 10 * 60 * 1000) return null
    if (session && String(qv.session || '').slice(0, 40) !== session) return null
    const map = itemVectors(root)
    if (!map) return null
    const ranked = []
    for (const [id, v] of map) if (Array.isArray(v) && v.length) ranked.push({ id, s: cosine(qv.v, v) })
    ranked.sort((a, b) => b.s - a.s)
    return ranked.slice(0, 80)
  } catch { return null }
}

// 卡里带上「这句话可能用得上哪几条」：以前卡是死的，记忆永远不上场
// 短句（「还是不对」）本身没有话题词，所以把本窗前两句拼进去当查询
function recallFor(root, items, session, tail = '') {
  let last = null
  try { last = JSON.parse(readFileSync(join(root, 'state', 'last-user.json'), 'utf8')) } catch { return null }
  if (!last || !last.text) return null
  if (Date.now() - Number(last.at) > 10 * 60 * 1000) return null
  const ls = String(last.session || '').slice(0, 40)
  if (session && ls && ls !== session) return null
  // 本句和上一轮分开检索再融合：短句借上一轮才够得着，长句不被上一轮淹没
  const q = String(last.text).slice(0, 150)
  const r = pickRecalls({ index: indexOf(items, noiseSet(root)), q, now: new Date(), vectorRanks: semanticRanks(root, session), opts: { prev: String(tail || '').slice(0, 150), fuseRoutes: true, hits: buildHits(root) } })
  // 显示层过滤：群聊流水不展示（但在索引里留着，之前直接删索引掉了 1 句召回）
  const GROUP = /^\[?\d{2}:\d{2}.*\(\d{6,}\)/
  let shown = r.lines.filter((l) => !GROUP.test(String(l).replace(/^[·\-\s]+/, '')))
  const weak = shown.filter((l) => l.includes('不确定是不是这个'))
  // 宁缺勿滥：三条全是弱命中时只留一条
  if (shown.length > 1 && weak.length === shown.length) shown = shown.slice(0, 1)
  if (r.ids.length) {
    try {
      appendFileSync(join(root, 'state', 'retrievals.jsonl'), r.ids.map((id) => JSON.stringify({ id, at: new Date().toISOString(), how: 'card', cue: q.slice(0, 60), n: r.ids.length, shown: shown.length, weak: weak.length }) + '\n').join(''), 'utf8')
    } catch { /* 记录失败不影响注入 */ }
    // 「确认使用」要读 last-recall；原来只有手动 mem_recall 才写它，自动卡永远对不上。
    // 这里跟 retrievals 一起写一份，下一轮 assistant 回复时就能判「我有没有把它写进回复」。
    try {
      const byId = new Map(items.map((x) => [x.id, x]))
      const pend = r.ids.map((id) => {
        const it = byId.get(id) || {}
        return { id, title: String(it.title || ''), gist: String(it.gist || it.text || '').slice(0, 200) }
      }).filter((x) => x.title)
      if (pend.length) writeLastRecall(root, session || 'unknown', { at: Date.now(), items: pend })
    } catch { /* 记录失败不影响注入 */ }
  }
  return { ...r, lines: shown }
}

// 上一扇窗的收尾：取最近有事件的别窗，按「轮」分组（他一句 + 那之后我最后一句），拿最后 N 轮。
// 只在 24 小时内有事件时才接——再早的是旧账，不是「刚说完」。
// 会话分三类：DSH 窗口（session-…）、QQ 群聊（onebot-group…）、QQ 私聊（onebot-private…）。
// 只接同类别的上一扇窗，否则 DSH 开窗会被刚发过言的 QQ 群聊顶掉（实测 12-20 11:40 被 onebot-group 抢了）。
const CARRY_MS = 24 * 3600 * 1000
const CARRY_TURNS = 3
const CARRY_USER_CUT = 100
const CARRY_OLD_CUT = 220
const CARRY_OLD_TAIL = 400
const CARRY_LAST_CUT = 500
const CARRY_LAST_TAIL = 900
const cutCarry = (s, head, tail) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  if (t.length <= head + tail) return t
  return `${t.slice(0, head)}…${t.slice(-tail)}`
}
const kindOf = (sid) => {
  const s = String(sid || '')
  if (s.startsWith('session-')) return 'session'
  if (s.startsWith('onebot-group')) return 'onebot-group'
  if (s.startsWith('onebot-private')) return 'onebot-private'
  return s.slice(0, 8)
}
// now 参数只为实验复放：拿历史样本跑时传样本当时的时间，否则 24 小时门槛会把它挡掉。
export function priorTurns(events, session, n = CARRY_TURNS, now = Date.now()) {
  const kind = kindOf(session)
  const by = new Map()
  for (const e of events) {
    if (!e.session || e.session === session) continue
    if (kindOf(e.session) !== kind) continue
    if (!by.has(e.session)) by.set(e.session, [])
    by.get(e.session).push(e)
  }
  let best = null
  for (const [sid, list] of by) {
    let lastTs = 0
    for (const e of list) lastTs = Math.max(lastTs, Date.parse(e.ts) || 0)
    if (!best || lastTs > best.lastTs) best = { sid, list, lastTs }
  }
  if (!best || !best.lastTs || now - best.lastTs > CARRY_MS) return null
  const turns = []
  const ordered = [...best.list].sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0))
  for (const e of ordered) {
    if (e.role === 'user' && e.text) turns.push({ user: e, assistant: null })
    else if (e.role === 'assistant' && e.text && turns.length) turns[turns.length - 1].assistant = e
  }
  const picked = turns.slice(-n)
  if (!picked.length) return null
  return { sid: best.sid, lastTs: best.lastTs, turns: picked }
}

// 把上一窗收尾排成卡片里的几行。最后一轮的回答给最多（真实收尾常是定义、口径），前面的只留引子。
export function carryLines(carry) {
  if (!carry) return []
  const out = [`- 上一窗 ${short(carry.sid)}（${fmt(carry.lastTs)} 收尾）：`]
  carry.turns.forEach((t, i) => {
    out.push(`  · 他：${cut(t.user.text, CARRY_USER_CUT)}`)
    if (t.assistant) {
      const last = i === carry.turns.length - 1
      const head = last ? CARRY_LAST_CUT : CARRY_OLD_CUT
      const tail = last ? CARRY_LAST_TAIL : CARRY_OLD_TAIL
      // 只看开头会把「参数/阈值」这类结尾才出现的结论切掉；v8 尾切 500 仍漏 #17，改成头+尾。
      out.push(`  · 我：${cutCarry(t.assistant.text, head, tail)}`)
    }
  })
  return out
}

export function renderCard(store, root, { recentN = 2, session = '' } = {}) {
  // 会话号统一截 40 位：事件库里存的就是 40 位，全 id 直接比会对不上（实测过）
  session = String(session || '').slice(0, 40)
  const items = loadItems(root)
  const byRecent = [...items].sort((a, b) => String(b.to || b.from).localeCompare(String(a.to || a.from)))
  const lines = [`【现在】${ymdhm(Date.now())}（本地 ${tzOffset()}）`, '']

  // 事件只读最近三天：原话流水、上一窗收尾、别处会话的最后活动时间共用一份。
  const events = []
  for (const day of store.days().slice(-3)) {
    for (const e of store.readDay(day).events) {
      if (e.meta && e.meta.importedFrom) continue
      if (!e.text) continue
      events.push(e)
    }
  }
  const lastBy = new Map()
  for (const e of events) {
    if (!e.session) continue
    const t = Date.parse(e.ts) || 0
    if (t > (lastBy.get(e.session) || 0)) lastBy.set(e.session, t)
  }
  const atOf = (k, at) => {
    const seen = lastBy.get(k) || 0
    return seen > (Date.parse(at) || 0) ? new Date(seen).toISOString() : at
  }

  // 情境：只读当场记下的状态 + 该会话在事件库里的最后活动；本窗在前，别处标会话号
  const now = readNow(root, session)
  const others = Object.entries(now.doings || {})
    .filter(([k, v]) => k !== session && v && v.text)
    .sort((a, b) => String(atOf(b[0], b[1].at)).localeCompare(String(atOf(a[0], a[1].at))))
  lines.push('【情境】')
  lines.push(now.doing ? `- 本窗 ${ago(atOf(session, now.doing.at))}：${cut(now.doing.text)}${stale(atOf(session, now.doing.at))}` : '- 本窗：（还没记下正在做什么）')
  for (const [k, v] of others.slice(0, 3)) {
    const t = atOf(k, v.at)
    lines.push(`- 别处 ${short(k)} ${ago(t)}：${cut(v.text)}${stale(t)}`)
  }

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

  // 原话流水：本窗最近两行；本窗还没有（新窗口）或不满两行时，接上上一扇窗的收尾（v8：3 轮、最后一句放宽）
  const recent = events.filter((e) => e.role === 'user' && e.session === session)
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  const carry = recent.length < recentN ? priorTurns(events, session) : null
  lines.push('')
  lines.push('【刚才】')
  if (!recent.length && !carry) lines.push('- （本窗还没有原话）')
  for (const e of recent.slice(-recentN)) lines.push(`- ${fmt(e.ts)} 他：${cut(e.text)}`)
  if (carry) lines.push(...carryLines(carry))

  const hi = items.filter((x) => x.salience === 'high').length
  // 按当前这句话检索：写进卡才有上场机会，不然记忆永远是死的
  const tail = recent.slice(0, -1).slice(-2).map((e) => e.text).join('；')
  const hit = recallFor(root, items, session, tail)
  if (hit && hit.lines.length) {
    lines.push('')
    lines.push('【可能用得上】')
    for (const l of hit.lines) lines.push(l)
  }
  const rules = loadRules(root)
  if (rules.length) {
    lines.push('')
    lines.push('【常驻】')
    for (const r of rules) lines.push(`· ${r}`)
  }
  lines.push('')
  lines.push(`【全库】${items.length} 条（高显著 ${hi}）——想不起旧事就调 mem_recall 查，别硬猜`)
  return lines.join('\n')
}
