// 线索 schema：写入与检索共用同一份定义（编码特异性：存什么才查得到什么）
export const DIMENSIONS = {
  when: { weight: 4, label: '时间' },
  topic: { weight: 3, label: '主题' },
  entity: { weight: 2, label: '实体' },
  scene: { weight: 3, label: '情境' },
  question: { weight: 3, label: '问题' },
  text: { weight: 1.5, label: '原话' },
  title: { weight: 2.2, label: '标题' },
  note: { weight: 1.2, label: '我说的' },
}

// 中文切词。默认 2-gram；打开单字后是 unigram + bigram。
// 依据：中文小语料实测「分词粒度是杠杆，BM25 公式不是」——放宽到单字 + IDF 显著涨（+4.9%~6.8%）。
// 单字必须配停用字，否则「的」「了」会匹配一切。
export const STOP_CHARS = new Set('的了着过吗呢啊吧呀哦嗯嘛哈'.split(''))
export const STOP_BIGRAMS = new Set(['我们', '你们', '他们', '这个', '那个', '就是', '还是', '什么'])

let UNIGRAM = false
export const setUnigram = (on) => { UNIGRAM = !!on }
export const isUnigram = () => UNIGRAM

// 结构化实体：版本号/路径/时间/编号在切片前先整体识别。
// 否则 "0.0.9" 会被切成 0/0/9、"BV1LL1jzTEbD" 会被拆成无意义的片段，
// 用户问 "旧0.0.9" 时字面完全对不上（实测 v7#206 就是这个原因 miss）。
// 这里的正则与话题无关：任何对话里出现这类格式都成立。
const ENTITY_PATTERNS = [
  /https?:\/\/[^\s，。；、）】"'「」]+/g,                    // URL
  /[A-Za-z]:\\[^\s，。；、）】"'「」]+/g,                     // Windows 路径
  /\b\d{4}-\d{1,2}-\d{1,2}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?\b/g, // ISO 日期
  /\b\d{1,2}:\d{2}(?::\d{2})?\b/g,                           // 时刻 3:55 / 21:03
  /\b\d+\.\d+\.\d+(?:-[\w.]+)*\b/g,                          // 版本号 0.0.9 / 1.0.3 / 0.0.9-test.2
  /\bBV[0-9A-Za-z]{10}\b/g,                                  // B站 BV 号
  /\b[a-z]{2,4}-[0-9a-f]{6,}\b/gi,                           // 条目 id / 哈希
  /\b[A-Za-z]{1,6}\d[\w-]*\b/g,                              // 型号 xy54 / G2035 / V24
  /\b\d+(?:\.\d+)?(?:元|块|小时|分钟|秒|dB|Hz|MB|KB|GB|%)/g, // 带单位数字
  /\b\d{1,4}-\d{1,4}(?:-\d{1,4})?\b/g,                       // 数字区间 12-13
  /\d{1,2}月\d{1,2}[日号]?/g,                                // 中文日期 12月13号
]

// 找出所有实体跨度，长优先、互不重叠
function entitySpans(s) {
  const all = []
  for (const re of ENTITY_PATTERNS) {
    re.lastIndex = 0
    for (const m of s.matchAll(re)) all.push({ start: m.index, end: m.index + m[0].length, text: m[0] })
  }
  all.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start))
  const kept = []
  let reach = -1
  for (const x of all) {
    if (x.start < reach) continue
    kept.push(x)
    reach = x.end
  }
  return kept
}

// 查询侧用：取出这段话里的结构化实体（小写、去重）
export function entitiesIn(text) {
  return [...new Set(entitySpans(String(text)).map((x) => x.text.toLowerCase()))]
}

export function terms(text) {
  const s = String(text)
  const out = []
  // 实体整体先出一份原始 token（原子、高 IDF），其余照旧切 2-gram；
  // 纯增量，不删除任何原有的切片，保证召回不退化。
  const spans = entitySpans(s)
  for (const x of spans) out.push(x.text.toLowerCase())
  let masked = ''
  let at = 0
  for (const x of spans) { masked += s.slice(at, x.start) + ' '; at = x.end }
  masked += s.slice(at)

  for (const run of masked.match(/[\u4e00-\u9fa5A-Za-z0-9]+/g) || []) {
    // 混合串也先转小写：「B站」和「b站」、「QQ群」和「qq群」必须是同一个词。
    // 以前只有纯英文数字串转小写，混着中文的 B站/QQ群 会和用户输入的大小写对不上。
    const low = run.toLowerCase()
    if (/^[A-Za-z0-9]+$/.test(low)) { out.push(low); continue }
    if (UNIGRAM) {
      for (let i = 0; i < low.length; i += 1) {
        if (!STOP_CHARS.has(low[i])) out.push(low[i])
        if (i + 1 < low.length) out.push(low.slice(i, i + 2))
      }
      continue
    }
    if (low.length === 1) out.push(low)
    for (let i = 0; i + 1 < low.length; i += 1) out.push(low.slice(i, i + 2))
  }
  return out
}

export function cuesOf(item) {
  return {
    when: [String(item.from || '').slice(0, 10)].filter(Boolean),
    topic: item.topics || [],
    entity: item.entities || [],
    scene: item.scene ? [item.scene] : [],
    question: item.question ? [item.question] : [],
    text: [item.gist, item.indexText || item.text, item.title].filter(Boolean),
    note: item.noteText ? [item.noteText] : [],
    title: item.title ? [item.title] : [],
  }
}
