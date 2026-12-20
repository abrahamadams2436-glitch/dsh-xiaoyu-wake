// 索引与检索（v4）
// 打分照 MiniSearch 的 BM25+：idf = ln(1+(N-df+0.5)/(df+0.5))，TF 饱和 + 长度归一（k=1.2,b=0.7,δ=0.5）。
// 时间三道：精确日硬过滤（唯一），相对区间软窗（只加成），事件锚点留待后续。
// 排序：相关度 + ACT-R base-level（近+频合成一项，B=ln Σ t^-0.5）+ 锚点加成，先等权。
import { DIMENSIONS, cuesOf, terms, entitiesIn } from './schema.mjs'
import { dayOf } from './time.mjs'
import { resolveLandmarkWindow } from './landmark.mjs'
import { loadItems } from './consolidate.mjs'

const BM25 = { k: 1.2, b: 0.7, d: 0.5 }

/** RRF：把两串名次合成一份分（K=60，按名次不按分值） */
export function rankRRF(lists, K = 60, weights = null) {
  const score = new Map()
  lists.forEach((list, li) => {
    const w = weights ? (weights[li] ?? 1) : 1
    list.forEach((id, i) => score.set(id, (score.get(id) || 0) + w / (K + i + 1)))
  })
  return [...score.entries()].sort((a, b) => b[1] - a[1])
}
export const K = (dim, t) => `${dim}\u0000${t}`

export function buildIndex(items) {
  const postings = new Map()
  const lens = new Map()
  const totals = new Map()
  const idx = { postings, lens, totals, items: new Map() }
  for (const it of items) {
    idx.items.set(it.id, it)
    const cues = cuesOf(it)
    for (const dim of Object.keys(DIMENSIONS)) {
      const toks = dim === 'when' ? (cues[dim] || []).map(String) : (cues[dim] || []).flatMap((v) => terms(v))
      if (!toks.length) continue
      if (!lens.has(dim)) { lens.set(dim, new Map()); totals.set(dim, [0, 0]) }
      lens.get(dim).set(it.id, toks.length)
      const t = totals.get(dim); t[0] += toks.length; t[1] += 1
      const tf = new Map()
      for (const x of toks) tf.set(x, (tf.get(x) || 0) + 1)
      for (const [term, n] of tf) {
        const key = K(dim, term)
        if (!postings.has(key)) postings.set(key, new Map())
        postings.get(key).set(it.id, n)
      }
    }
  }
  return idx
}

const bm25 = (tf, df, N, len, avg, P = BM25) => {
  const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
  const norm = 1 - P.b + P.b * (len / (avg || 1))
  return idf * (P.d + (tf * (P.k + 1)) / (tf + P.k * norm))
}

// 精确日：唯一允许硬过滤的时间线索
export function exactDayOf(q, now = new Date()) {
  const shift = (n) => { const d = new Date(now); d.setDate(d.getDate() + n); return dayOf(d) }
  if (/前天/.test(q)) return shift(-2)
  if (/昨天|昨晚/.test(q)) return shift(-1)
  if (/今天|今日|刚才/.test(q)) return shift(0)
  const abs = String(q).match(/(\d{4})-(\d{2})-(\d{2})/)
  if (abs) return abs[0]
  return null
}

// 相对区间：软窗，只影响加成
export function softWindowOf(q, now = new Date()) {
  const back = (days) => { const d = new Date(now); d.setDate(d.getDate() - days); return dayOf(d) }
  if (/上周|上星期/.test(q)) return { from: back(14), to: back(7) }
  if (/上个月|上月/.test(q)) return { from: back(60), to: back(30) }
  if (/去年/.test(q)) return { from: back(730), to: back(365) }
  const m = String(q).match(/最近(\d+)天/)
  if (m) return { from: back(Number(m[1])), to: dayOf(now) }
  if (/最近|这几天/.test(q)) return { from: back(7), to: dayOf(now) }
  return null
}

// ACT-R base-level：近与频合成一项，幂律衰减（指数 0.5）
export function baseLevel(times, now = Date.now()) {
  const ts = (times && times.length ? times : []).map((t) => Date.parse(t)).filter((n) => Number.isFinite(n) && n <= now)
  if (!ts.length) return 0
  const sum = ts.reduce((a, t) => a + Math.pow(Math.max(1, (now - t) / 1000), -0.5), 0)
  return Math.log(Math.max(1e-9, sum))
}

export function query(idx, q, { now = new Date(), limit = 4, hits = null, context = null, vectorRanks = null, landmarks = null, vectorWeight = 1, vectorBoost = 0.25, landmarkWeight = 0.15, recencyWeight = 1, maxDf = 1, semanticAlpha = 0.3, bm25Params = BM25, weakMode = 'ratio', skipSelf = false } = {}) {
  // 自指过滤：用户原话会被存成条目，检索时必然撞上自己（吃掉第一名）。
  // 只看标题、只在这一开关打开时生效，默认关闭不影响现有行为。
  const jacOf = (a, b) => {
    const bg = (s) => {
      const t = String(s || '').replace(/[\s\p{P}]/gu, '')
      const o = new Set()
      for (let i = 0; i + 1 < t.length; i += 1) o.add(t.slice(i, i + 2))
      return o
    }
    const A = bg(a)
    const B = bg(b)
    if (!A.size || !B.size) return 0
    let n = 0
    for (const x of A) if (B.has(x)) n += 1
    return n / (A.size + B.size - n)
  }
  // 纯数字词不算检索词（数字太泛，实测放进来只增噪）
  const qt = [...new Set(terms(q).filter((t) => !/^\d+$/.test(t)))]
  // 问句里的结构化实体（版本号/路径/时间戳/编号）：命中它们说明问的就是这一条
  // 只认强标识类：时间/日期/路径/URL 在上下文里到处都是，加权只会把 gold 挤掉（实测 44→42）
  const STRONG_ENT = /^(?:\d+\.\d+\.\d+|bv[0-9a-z]{10}|[a-z]{2,4}-[0-9a-f]{6,}|[a-z]{1,6}\d{2,}[\w-]*$)/
  const qEnts = new Set(entitiesIn(q).filter((t) => t.length >= 3 && STRONG_ENT.test(t)))
  const exact = exactDayOf(q, now)
  let soft = exact ? null : softWindowOf(q, now)
  // 事件锚点：「删图那天」这类，先按锚点定出时间窗，再当软窗用
  if (!exact && !soft && landmarks) {
    const w = resolveLandmarkWindow(q, [...idx.items.values()], landmarks, { terms })
    if (w) soft = { from: w.from, to: w.to, byLandmark: true }
  }
  const nowMs = now.getTime()
  const marks = new Map()
  const hit = (id, n, why, term) => {
    if (!marks.has(id)) marks.set(id, { id, rel: 0, why: [], terms: new Set() })
    const m = marks.get(id)
    m.rel += n
    if (!m.why.includes(why)) m.why.push(why)
    if (term) m.terms.add(term)
  }

  for (const dim of Object.keys(DIMENSIONS)) {
    if (dim === 'when') continue
    const [total, docs] = idx.totals.get(dim) || [0, 0]
    if (!docs) continue
    const avg = total / docs
    for (const t of qt) {
      const pm = idx.postings.get(K(dim, t))
      if (!pm) continue
      // 泛词不是没信息，只是弱：超过 maxDf 后按比例降权，不再整词丢弃。
      // 硬丢弃会让「同一话题被反复讨论」的词（发布/验证/试试）彻底失效——话题越熟越查不到（实测 206/219）。
      const dfRatio = pm.size / docs
      const damp = t.length >= 2 && dfRatio > maxDf ? Math.max(0.05, maxDf / dfRatio) : 1
      const boost = DIMENSIONS[dim].weight
      for (const [id, tf] of pm) {
        const len = idx.lens.get(dim).get(id) || 0
        hit(id, boost * damp * bm25(tf, pm.size, docs, len, avg, bm25Params), DIMENSIONS[dim].label, t)
      }
    }
  }

  // 有向量名次就 RRF 融合：BM25 名次 + 向量名次，等权
  // 语义分（可传分数数组或旧的 id 数组）
  let semByDoc = null
  if (vectorRanks && vectorRanks.length) {
    const arr = vectorRanks.map((x, i) => (typeof x === 'object' ? x : { id: x, s: 1 - i / Math.max(1, vectorRanks.length) }))
    const maxS = Math.max(...arr.map((x) => x.s)) || 1
    const minS = Math.min(...arr.map((x) => x.s))
    semByDoc = new Map(arr.map((x) => [x.id, (x.s - minS) / (maxS - minS || 1)]))
  }
  let rrfScore = null
  if (semByDoc && semByDoc.size) {
    // 词面为主、向量为辅：纯 RRF 会让"字面第一但没进向量前 50"的条目掉到末位（实测）
    const bm = [...marks.entries()].sort((a, b) => b[1].rel - a[1].rel).map(([id]) => id)
    const fused = rankRRF([bm, bm.slice(0, 0)], 60, [1, 1])
    rrfScore = new Map(fused)
    // 只靠向量命中的（字面一个都没命中）也要能进结果
    for (const v of vectorRanks) {
      const id = typeof v === 'object' ? v.id : v
      if (!marks.has(id) && idx.items.has(id)) marks.set(id, { id, rel: 0, why: ['语义'], terms: new Set() })
    }
  }

  const lexVals = [...marks.values()].map((m) => m.rel)
  const lexMax = Math.max(1, ...lexVals)

  const out = []
  for (const m of marks.values()) {
    const it = idx.items.get(m.id)
    if (!it) continue
    // 自指过滤只跳「刚写进去、标题又几乎等于这句话」的条目；
    // 旧条目和问句字面一样，恰恰说明问的就是它（autorecall 自己有同样的新鲜度判断）。
    const selfAt = Date.parse(it.to || it.from || '')
    const selfFresh = Number.isFinite(selfAt) && nowMs - selfAt < 120 * 60 * 1000
    if (skipSelf && selfFresh && it.title && jacOf(q, it.title) >= 0.6) continue
    const day = String(it.from).slice(0, 10)
    if (exact && day !== exact) continue // 硬过滤：唯一
    let bonus = 0
    if (soft && day >= soft.from && day <= soft.to) bonus += 2
    if (landmarks && landmarks.has(it.id)) bonus += 1 // 锚点本身更容易被想起
    const bl = baseLevel(hits && hits[m.id] ? hits[m.id].times : [it.from], nowMs)
    // 来源先验：蒸馏过的锚点优先于原始流水（否则长原文会把真正的记忆压下去）
    const curated = (it.sources || []).some((x) => String(x).startsWith('file:')) || it.imported === true
    const rawFlow = !curated && (it.n || 0) >= 6 && String(it.text || '').length > 600
    const prior = curated ? 1.3 : rawFlow ? 0.85 : 1.0
    let relUsed = (rrfScore ? (rrfScore.get(it.id) || 0) * 1000 : m.rel) * prior
    if (semByDoc) {
      // 凸组合：两项必须同量纲再加权。
      // 以前写成 semanticAlpha * sem * 100 + (1-a) * lexRaw，语义项 0–30、词面项 0–0.9，
      // 等于完全由向量决定，词面被架空（实测 R@5 从 0.57 掉到 0.36）。
      const lexRaw = Math.min(1, (m.rel / lexMax) * prior)
      const sem = semByDoc.get(it.id) || 0
      relUsed = semanticAlpha * sem + (1 - semanticAlpha) * lexRaw
    }
    // 实体精确命中优先：BM25 的段落长度归一 + 近因项会把长段落里的精确命中压下去
    // （实测 "旧0.0.9" 已命中 gold 却排第 4，被 keep=3 卡掉）
    if (qEnts.size) {
      let eh = 0
      for (const t of m.terms) if (qEnts.has(t)) eh += 1
      if (eh) relUsed *= 1 + 0.9 * Math.min(eh, 2)
    }
    out.push({
      id: it.id, relevance: relUsed, matched: m.terms.size, terms: [...m.terms], why: m.why, from: it.from, to: it.to,
      title: it.title, brief: it.gist, topics: it.topics, salience: it.salience,
      score: { rel: relUsed, bl, bonus }, _raw: [relUsed, bl, bonus],
    })
  }

  // 等权相加，先各自 min-max 归一到 0..1（Generative Agents 的做法；权重先等权，后用真实问句校准）
  const range = (k) => {
    const vs = out.map((x) => x._raw[k])
    const min = Math.min(...vs)
    const max = Math.max(...vs)
    return (v) => (max - min < 1e-9 ? 1 : (v - min) / (max - min))
  }
  const nRel = range(0)
  const nBl = range(1)
  for (const x of out) {
    x.final = nRel(x._raw[0]) + recencyWeight * nBl(x._raw[1]) + landmarkWeight * Math.min(1, x._raw[2])
    delete x._raw
  }
  out.sort((a, b) => b.final - a.final || String(b.to).localeCompare(String(a.to)))

  // 分层召回：默认不把"原始流水"当记忆（对应 memory stream 与记忆的区分）
  const tierOf = (x) => {
    const it = idx.items.get(x.id)
    if (!it) return 'raw'
    if (it.imported === true || (it.sources || []).some((s) => String(s).startsWith('file:'))) return 'reflection'
    return it.tier || 'raw'
  }
  const tiered = out.filter((x) => tierOf(x) !== 'raw')
  const usedRaw = tiered.length === 0 && out.length > 0
  const pool = usedRaw ? out : tiered
  const results = pool.slice(0, limit)
  const hasVectorHit = !!(vectorRanks && vectorRanks.length)
  // 语义相似度要看绝对量（余弦），不能用归一化后的相对值：走向量不等于"有把握"（演练实测）
  const maxSim = hasVectorHit ? Math.max(...vectorRanks.map((x) => (typeof x === 'object' ? Number(x.s) || 0 : 0))) : 0
  const qterms = new Set(qt)
  const coverage = results.length && qterms.size ? (results[0].matched || 0) / qterms.size : 0
  // 覆盖率过低就算「把握不大」。但 coverage 是相对量：分词一变（2-gram → 单字+双字）
  // 分母翻倍、分子不变，同一句话会从「够」变成「不够」。所以可以切到绝对数判据。
  const weak = results.length === 0 || (weakMode === 'absolute'
    ? ((results[0].matched || 0) < 2 && maxSim < 0.55)
    : (coverage < 0.4 && maxSim < 0.55))
  const need = []
  if (usedRaw) need.push('只翻到原文，没有蒸馏过的记忆')
  if (weak) {
    if (exact) need.push('这段时间里没有这件事的记录')
    else if (!soft) need.push('哪段时间（昨天/上周/几月几号）')
    if (!qt.length) need.push('大概在说什么（一两个词）')
    if (qt.length && results.length === 0) need.push('跟谁有关，或者在做什么')
  }
  return { q, exact, soft, total: out.length, results, need, weak, usedRaw, coverage }
}

export function rebuild(root) {
  const items = loadItems(root)
  return { index: buildIndex(items), items }
}
