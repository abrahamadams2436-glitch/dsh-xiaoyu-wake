// 「想起来」：每轮拿当前这句话当线索，挑几条旧事，供系统卡注入。
//
// 设计依据（见 ANALYSIS-recall-1210.md）：
//   人想起一件事 = 线索撞上痕迹（编码特异性）→ 自动激活 → 少量进工作记忆（3–4 组块）
//   → 其余被抑制。所以这里做四件事：检索、争用（合并同主题）、要点化、连续在场压缩。
//
// 纯函数：不读文件、不起定时器、不改全局。输入输出都是普通对象，方便单测。

import { query, K } from './index.mjs'
import { DIMENSIONS, terms } from './schema.mjs'

export const RECALL_DEFAULTS = {
  keep: 3,          // 最终进卡几条
  keepWide: 10,     // 分数分不开时最多给几条（想不起来时人也会多翻几条）
  marginTau: 0.5,   // 第一名与第三名的相对差低于这个值=排名不可靠，走 keepWide
  maxTotalWide: 380,// keepWide 时的整段上限
  pool: 8,          // 检索池大小
  maxLine: 90,      // 每条要点上限（字）；判据句常在正文后段，42 字往往只截到铺垫
  maxTotal: 260,    // 整段上限（字）
  mergeAt: 0.62,    // 标题二元组 Jaccard 达到这个值算同一件事
  maxDf: 0.12,      // 命中词里至少有一个出现在 ≤12% 的条目里，才算问到了具体东西
  weakKeep: 3,      // 模糊命中时最多塞几条（与 keep 一致：够得着具体词就该给满 3 条）
  minPoint: 6,      // 要点短于这个字就不写，只留标题
  selfWindowMin: 120, // 多久之内写入的算「刚才说的」，标题撞句就跳过
  useEntity: false,   // 提准开关：命中有具体实体（数字/型号/引号名）的排前面
  entityBoost: 0.35,  // 每命中一个实体加多少（封顶 2 个）
  bm25: null,         // 传 {k,b,d} 覆盖默认；null 用 index.mjs 的默认
  weakMode: 'ratio',  // 'ratio' 覆盖率比例 / 'absolute' 绝对命中数（跟分词粒度解耦）
  useRewrite: false,  // 最小忠实改写：把「这个/它」换成上一轮的实体
  prev: '',           // 上一轮用户消息（改写用）
  useRerank: false,   // 宽召回 + 门控 + 重排（AgentIR / agent-memory-engine 的做法）
  widePool: 30,       // 开重排时的召回宽度
  useConclusion: true, // 要点从全文抽结论句；标题与首句同源时也能带出判据
  semanticAlpha: 0.5, // 词面与语义的混合比例，仅在传入 vectorRanks 时生效
  semanticGate: 0.55, // 语义命中达到这个余弦值，即使没撞上稀有词也算「想起」

  skipSelf: true,     // 跳过与本句高度重合的条目：用户原话会被存成条目，检索时必然撞上自己
  rawBack: true,      // 命中「段记忆」时把那段原文附进卡（摘要做索引，原文给细节）
  rawMax: 700,        // 原文最多附多少字
  hits: null,         // 提取时间序列 {id:{times:[iso]}}：ACT-R 强度，用过的排前面
}

const empty = (reason, extra = {}) => ({
  lines: [],
  ids: [],
  stats: { reason, candidates: 0, kept: 0, merged: 0, compressed: 0, chars: 0, fuzzy: false, ...extra },
})

// 中文没有空格，用二字组近似「说的是不是同一件事」
export function bigrams(text) {
  const s = String(text || '').replace(/[\s\p{P}]/gu, '')
  const out = new Set()
  for (let i = 0; i + 1 < s.length; i += 1) out.add(s.slice(i, i + 2))
  return out
}

export function jaccard(a, b) {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter += 1
  return inter / (a.size + b.size - inter)
}

// 一个候选命中的所有词里，最「稀有」的那个有多稀有。
// 「继续」「讨论」「那个」这类词到处都是，命中了也不算想起；「庐山」「G2035」这种才说明问到了具体事。
// 门槛同时看比例和绝对条数：小库里比例天然高，只按比例会把正常命中全筛掉。
// 稀有度门槛：5%/20 条太紧——同一个话题被反复讨论后，它的关键词 df 天然变高，
// 整条候选就被判成「只蹭到常见词」（实测 219 的锚点含「验证」却被丢掉）。
// 放宽到 12%/30，配合 index 里「高 df 降权而非丢弃」一起用。
const RARE_RATIO = 0.12
const RARE_CAP = 30
const rareCapOf = (docs) => Math.max(2, Math.min(RARE_CAP, Math.floor(docs * RARE_RATIO)))

export function rarestTerm(index, termsOf = []) {
  let best = { df: Infinity, docs: 0 }
  for (const dim of Object.keys(DIMENSIONS)) {
    if (dim === 'when') continue
    const docs = (index.totals.get(dim) || [0, 0])[1] || 0
    if (!docs) continue
    for (const t of termsOf) {
      const pm = index.postings.get(K(dim, t))
      if (pm && pm.size && pm.size < best.df) best = { df: pm.size, docs }
    }
  }
  return { ...best, cap: best.docs ? rareCapOf(best.docs) : 0 }
}

// 命中几个「稀有词」（出现在 ≤5% 条目里的词）。
// 单字/常见词命中不算数，只有稀有词命中多，才说明问的真是这件事。
export function countRare(index, termsOf = []) {
  let n = 0
  const seen = new Set()
  for (const dim of Object.keys(DIMENSIONS)) {
    if (dim === 'when') continue
    const docs = (index.totals.get(dim) || [0, 0])[1] || 0
    if (!docs) continue
    const cap = rareCapOf(docs)
    for (const t of termsOf) {
      const pm = index.postings.get(K(dim, t))
      if (pm && pm.size && pm.size <= cap && !seen.has(t)) { seen.add(t); n += 1 }
    }
  }
  return n
}

// 长度因子：短标题信息量低，是 hub 的主要来源，压一下
export function lengthFactor(title) {
  const len = String(title || '').length
  if (len < 6) return 0.6
  if (len < 10) return 0.85
  if (len > 40) return 0.85
  return 1
}
// 「庐山」「G2035」「08:50」这种是实体，「继续」「讨论」不是——实体命中说明问到的就是那件事。
export function entitiesOf(q) {
  const s = String(q || '')
  const out = new Set()
  for (const m of s.matchAll(/\d{1,4}(?:[-:：月日号]\d{1,2})*|[A-Za-z]{1,6}\d[\w-]*|\d+[A-Za-z]+/g)) out.add(m[0])
  for (const m of s.matchAll(/[「"“]([^」"”]{2,12})[」"”]/g)) out.add(m[1])
  return [...out].filter((x) => x.length >= 2)
}

// 条目里出现了几个 query 实体
export function entityHits(index, id, ents) {
  if (!ents.length) return 0
  const it = (index && index.items && index.items.get(id)) || {}
  const hay = [it.title, it.gist, (it.entities || []).join(' '), (it.topics || []).join(' '), it.text]
    .filter(Boolean).join(' ')
  let n = 0
  for (const e of ents) if (hay.includes(e)) n += 1
  return n
}

// 指代词：这类词本身对检索没有任何信息量
const ANAPHORA = /(这个|那个|它|它们|上面|刚才|这些|那些|这件事|那件事|这东西|那东西)/

// 最小忠实改写：只解指代，不加新信息。
// 有指代 + 上一轮有实体 + 本句没实体 → 把指代换成上一轮的实体。
// 其余情况原样返回（宁可不改，也不加噪声）。
export function rewriteQuery(q, prev = '') {
  const s = String(q || '').trim()
  if (!s || !prev) return s
  if (!ANAPHORA.test(s)) return s
  if (entitiesOf(s).length) return s
  const ents = entitiesOf(prev)
  if (!ents.length) return s
  let first = true
  let out = s.replace(ANAPHORA, () => {
    if (first) { first = false; return ents[0] }
    return '那个'
  })
  const rest = ents.slice(1).filter((e) => !out.includes(e))
  if (rest.length) out += ` ${rest.join(' ')}`
  return out
}

// 同一个主题的两条同时进卡，是「没抑制」。并成一条，保留分数高的那个标题。
export function mergeCandidates(list, { mergeAt = RECALL_DEFAULTS.mergeAt } = {}) {
  const kept = []
  let merged = 0
  for (const cand of list) {
    const bg = bigrams(cand.title)
    const twin = kept.find((k) => jaccard(bg, k._bg) >= mergeAt)
    if (twin) {
      twin.merged += 1
      merged += 1
      if ((cand.final || 0) > (twin.final || 0)) {
        twin.id = cand.id
        twin.title = cand.title
        twin.brief = cand.brief
        twin.final = cand.final
        twin._bg = bg
      }
      continue
    }
    kept.push({ ...cand, merged: 0, _bg: bg })
  }
  return { list: kept, merged }
}

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

// 判据/结论通常在正文后段，而标题和 gist 往往都取自正文第一句。
// 只拿 gist 当要点，会在「gist 以标题开头」时被整段丢掉，卡上就只剩一句标题。
const KEY_SENTENCE = /(判据|结论|原因是|所以要|所以|不能|别|不要|必须|规则|以后|下次|实测|导致|因此|根因|问题是|改成|换成)/

export function conclusionOf(item, maxLine = 90) {
  const title = String(item?.title || '').replace(/\s+/g, ' ').trim()
  const full = String(item?.text || item?.gist || '').replace(/\s+/g, ' ').trim()
  const sents = full.split(/(?<=[。！？；;])/).map((s) => s.trim()).filter((s) => s.length >= 8)
  const key = sents.find((s) => KEY_SENTENCE.test(s) && !(title && s.startsWith(title.slice(0, 8))))
  if (key) return clip(key, maxLine)
  // 没有判据句时退回「首句去掉与标题重叠的开头」，总比把整段要点丢掉好
  let s = String(item?.gist || item?.text || '').replace(/\s+/g, ' ').trim()
  if (s && title && s.startsWith(title.slice(0, 8))) {
    let cut = 0
    while (cut < s.length && cut < title.length && s[cut] === title[cut]) cut += 1
    s = s.slice(cut).replace(/^[，。；、,.;:：\s]+/, '')
  }
  return clip(s, maxLine)
}

/**
 * @param {object}   args
 * @param {object}   args.index     buildIndex() 的产物
 * @param {string}   args.q         本轮用户那句话
 * @param {Set}      [args.seen]    上一轮已经塞过的 id（连续在场只留标题）
 * @param {Date}     [args.now]
 * @param {Array}    [args.vectorRanks] 预先算好的语义名次 [{id,s}]，没有就只走词面
 * @param {Set}      [args.exclude] 实验用：强制排除的 id（比如 hub 条目）
 * @param {object}   [args.opts]    RECALL_DEFAULTS 的覆盖
 */
export function pickRecalls({ index, q, seen = new Set(), now = new Date(), vectorRanks = null, exclude = new Set(), opts = {} } = {}) {
  const o = { ...RECALL_DEFAULTS, ...opts }
  if (!index || !String(q || '').trim()) return empty('no-query')

  const simOf = new Map((vectorRanks || []).map((x) => [typeof x === 'object' ? x.id : x, typeof x === 'object' ? (x.s || 0) : 1]))
  const effectiveQ = o.useRewrite && o.prev ? rewriteQuery(q, o.prev) : q

  let r
  const runQ = (text, limit) => {
    try {
      return query(index, text, { limit, now, vectorRanks, weakMode: o.weakMode, semanticAlpha: o.semanticAlpha, skipSelf: o.skipSelf, hits: o.hits || null, ...(o.recencyWeight === undefined ? {} : { recencyWeight: o.recencyWeight }), ...(o.maxDf === undefined ? {} : { maxDf: o.maxDf }), ...(o.bm25 ? { bm25Params: o.bm25 } : {}) })
    } catch (err) {
      return { _err: String((err && err.message) || err) }
    }
  }
  // 三路融合：本句 / 上一轮 / 本句+上一轮。短句（「还是不对」）靠上一轮才够得着，
  // 长句又会被上一轮淹没（实测 206/219 拼上 tail 后掉出前 10）。分开检索再按 RRF 融合。
  const prevText = String(o.prev || '').trim()
  const hasVec = Array.isArray(vectorRanks) && vectorRanks.length > 0
  // 只有带语义名次时才融合：纯词面下三路会把「本句+上一轮」那条更强的路稀释掉（实测 40→36）
  if (o.fuseRoutes && prevText && hasVec) {
    const routes = [runQ(effectiveQ, o.pool), runQ(o.prev, o.pool), runQ(`${effectiveQ}。${o.prev}`.slice(0, 220), o.pool)]
    if (routes[0] && routes[0]._err) return empty('query-error', { err: routes[0]._err })
    const score = new Map()
    const first = new Map()
    for (const rr of routes) {
      if (!rr || !rr.results) continue
      rr.results.forEach((x, i) => {
        score.set(x.id, (score.get(x.id) || 0) + 1 / (60 + i + 1))
        if (!first.has(x.id)) first.set(x.id, x)
      })
    }
    const merged = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, o.pool)
      .map(([id, s]) => ({ ...first.get(id), final: s * 1000 }))
    r = { results: merged, weak: !!(routes[0] && routes[0].weak), total: merged.length }
  } else {
    // 没有语义名次时退回旧做法：本句和上一轮拼成一条查询（纯词面下比只用本句高 7 句）
    const text = prevText ? `${effectiveQ}。${prevText}`.slice(0, 150) : effectiveQ
    r = runQ(text, o.useRerank ? o.widePool : o.pool)
    if (r && r._err) return empty('query-error', { err: r._err })
  }
  if (!r || !r.results || !r.results.length) return empty('no-hit', { weak: !!(r && r.weak) })

  // 只蹭到常见词的，不算想起（否则「继续讨论」能把任何一条都勾出来）
  // 标题几乎覆盖了这句话的，也跳过：那是「我刚才说的」，不是「我想起的事」
  const qBg = bigrams(q)
  const covers = (bg) => {
    if (!qBg.size) return 0
    let inter = 0
    for (const x of qBg) if (bg.has(x)) inter += 1
    return inter / qBg.size
  }
  const informative = r.results.filter((x) => {
    if ((x.final || 0) <= 0) return false
    if (exclude.has(x.id)) return false
    // 只有「刚写进去的这条，标题又几乎等于这句话」才当自指跳过；
    // 老条目跟问句字面一样，恰恰说明问的就是它，不能杀。
    const at = Date.parse(x.to || x.from || '')
    const fresh = Number.isFinite(at) && now.getTime() - at < o.selfWindowMin * 60 * 1000
    if (fresh && covers(bigrams(x.title)) >= 0.75) return false
    // 泛指问句往往没有稀有词，只靠语义命中；语义候选的 terms 是空的，
    // 以前会被稀有词门槛整条丢掉。给高置信语义命中单独开一道门。
    const sem = (x.why || []).includes('语义') ? (simOf.get(x.id) || 0) : 0
    if (sem >= o.semanticGate) return true
    const { df, cap } = rarestTerm(index, x.terms || [])
    return df <= cap
  })
  if (!informative.length) return empty('common-words', { candidates: r.results.length })

  // 口语问句天然覆盖低（「九江那趟车几点」只覆盖 0.30）。
  // 所以不沿用工具那套「weak 就拒」：够得着具体词就算模糊想起，只给标题、只给一条。
  const fuzzy = !!r.weak
  let keepN = fuzzy ? Math.max(1, o.weakKeep) : o.keep
  let totalBudget = o.maxTotal

  // 提准：命中了这句话里「具体的东西」的，往前排
  let ranked = informative
  if (o.useRerank) {
    // 宽召回后：门控（标题太短=hub，丢掉）+ 重排（稀有词乘法加成、短标题乘法降权）
    ranked = informative
      .filter((x) => String(x.title || '').length >= 6)
      .map((x) => {
        const rare = countRare(index, x.terms || [])
        return { ...x, _rare: rare, final: (x.final || 0) * (1 + 0.15 * Math.min(rare, 3)) * lengthFactor(x.title) }
      })
      .sort((a, b) => (b.final || 0) - (a.final || 0))
  }
  if (o.useEntity) {
    const ents = entitiesOf(q)
    if (ents.length) {
      ranked = informative
        .map((x) => {
          const h = entityHits(index, x.id, ents)
          return { ...x, _hits: h, final: (x.final || 0) * (1 + o.entityBoost * Math.min(h, 2)) }
        })
        .sort((a, b) => (b.final || 0) - (a.final || 0))
    }
  }

  const { list, merged } = mergeCandidates(ranked, { mergeAt: o.mergeAt })

  // 自适应保留位：排名分得开就只给 keep 条；分不开说明排序不可靠，多给几条让人去认。
  // 依据：68 句上 keep=3 → 45，自适应(τ=0.5)→50，always-10→51，但后者每次都占满上下文。
  if (!fuzzy) {
    const fs = list.map((x) => x.final || 0)
    const margin = fs.length >= 3 && fs[0] > 0 ? (fs[0] - fs[2]) / fs[0] : 1
    if (margin < o.marginTau) {
      keepN = Math.max(o.keep, o.keepWide)
      totalBudget = Math.max(o.maxTotal, o.maxTotalWide)
    }
  }

  // 每条候选自己的置信度。以前是「整句一刀切」：只要这一轮判弱，所有条目都标不确定，
  // 结果 95% 的注入都带着「不确定」，等于没区分（实测 hitStrong 几乎为 0）。
  const qTerms = new Set(terms(q).filter((t) => !/^\d+$/.test(t)))
  const qEntSet = new Set(entitiesOf(q))
  const sureOf = (x) => {
    const cov = qTerms.size ? (x.matched || 0) / qTerms.size : 0
    const rare = countRare(index, x.terms || [])
    const ents = (x.terms || []).filter((t) => qEntSet.has(t)).length
    return rare >= 2 || ents >= 1 || cov >= 0.5
  }

  const lines = []
  const ids = []
  let sureN = 0
  let chars = 0
  let compressed = 0
  for (const x of list) {
    if (lines.length >= keepN) break
    const title = clip(x.title, 24)
    const t = String(x.title || '').trim()
    const sure = sureOf(x)
    let line
    if (!sure) {
      line = `- ${title}（不确定是不是这个）`
    } else if (seen.has(x.id)) {
      // 连续在场：不重复讲一遍，只提醒它还在
      line = `- ${title}`
      compressed += 1
    } else {
      const it = index.items?.get(x.id)
      const raw = o.useConclusion
        ? conclusionOf(it || { title: x.title, gist: x.brief }, o.maxLine)
        : (x.brief || '')
      const point = clip(raw, o.maxLine)
      const useful = point && point.length >= o.minPoint && !t.startsWith(point) && !point.startsWith(t.slice(0, 8))
      line = useful ? `- ${title}｜${point}` : `- ${title}`
    }
    if (x.merged) line += `（另有 ${x.merged} 条同主题）`
    if (chars + line.length > totalBudget) break
    if (sure) sureN += 1
    lines.push(line)
    ids.push(x.id)
    chars += line.length
  }

  // 回溯原文：命中的是「段记忆」时，把那段对话的原文附在后面。
  // 摘要只负责被找到，细节靠原文——摘要写全反而会被长度惩罚、也会把关键句挤掉。
  if (o.rawBack && list.length) {
    const top = index.items?.get(list[0].id)
    const raw = top && top.rawText
    if (raw) {
      const seg = `【那段对话的原文】\n${String(raw).slice(0, o.rawMax)}`
      lines.push(seg)
      chars += seg.length
    }
  }

  return {
    lines,
    ids,
    stats: {
      reason: lines.length ? 'ok' : 'budget',
      candidates: r.results.length,
      kept: lines.length,
      merged,
      compressed,
      chars,
      fuzzy,
      sure: sureN,
    },
  }
}

// 拼成系统卡里的一段。没有内容时返回空串，调用方直接跳过。
export function renderBlock(picked) {
  const lines = (picked && picked.lines) || []
  if (!lines.length) return ''
  return ['【可能相关】下面是我记得的旧事，不一定跟这次有关：', ...lines].join('\n')
}
