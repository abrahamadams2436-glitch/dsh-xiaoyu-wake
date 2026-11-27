#!/usr/bin/env node
// 全设备会话汇总器（只读）。扫 ~/.dsh/sessions 下所有工作区、所有窗口，
// 把「谁在什么时候说了什么」按窗口落成流水。**不写档案、不写锚点**——
// 只产出原料，抽象留给判断。
//
// 用法：node collect-device.mjs [--per-window=300] [--out=目录]
import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'

const argOf = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const PER_WINDOW = Math.max(20, Number(argOf('per-window', '300')) || 300)
const OUT = argOf('out', join(homedir(), '.dsh', 'xiaoyu-wake', 'collect'))
const ROOT = join(homedir(), '.dsh', 'sessions')
const CLAIM = ['users', 'user', 'assistant']

const pad = (n) => String(n).padStart(2, '0')
/** 本地时间，别用 UTC——UTC 会让人误判成 8 小时前的事。 */
function fmtLocal(ms) {
  const d = new Date(ms)
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
/** 消息正文可能裹着渠道自己的标签（形如 `<user_message ...>`）。
 *  只剥标签、留昵称，不解析号：渠道是谁、对方是谁，不归记忆插件管。 */
function parseInbound(raw) {
  const tag = /<user_message([^>]*)>/.exec(raw)
  const nick = tag ? ((/nickname="([^"]*)"/.exec(tag[1]) || [])[1] || '') : ''
  let body = raw
    .replace(/<\/?user_message[^>]*>/g, ' ')
    .replace(/\[表情包:[^\]]*\]/g, '[表情]')
    .replace(/\[图片[^\]]*\]/g, '[图片]')
    .replace(/[ \t]+/g, ' ')
    .replace(/^(?:\[[^\]]*\]\s*)+/, '')
    .trim()
  return { nick, body }
}

function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((b) => b && b.type === 'text')
    .map((b) => String(b.text || ''))
    .join('\n')
    .trim()
}

/** 会话文件是「多帧 zstd 拼接」：一段 jsonl 压一帧，然后首尾相接。
 *  `zstdDecompressSync` 只解第一帧——以前整份喂进去，拿到的只有 session 头，msgs 为空，
 *  采集器看着成功其实一直空转（2026-11-26 真机抓到）。这里按帧魔数切开逐帧解，坏帧记账不静默。 */
function decodeZstdFrames(buf) {
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const parts = []
  let frames = 0
  let badFrames = 0
  let start = -1
  let i = 0
  for (;;) {
    const hit = buf.indexOf(MAGIC, i)
    if (hit < 0) break
    if (start >= 0) {
      frames += 1
      try {
        parts.push(zstdDecompressSync(buf.subarray(start, hit)).toString('utf8'))
      } catch {
        badFrames += 1
      }
    }
    start = hit
    i = hit + 4
  }
  if (start >= 0) {
    frames += 1
    try {
      parts.push(zstdDecompressSync(buf.subarray(start)).toString('utf8'))
    } catch {
      badFrames += 1
    }
  }
  return { text: parts.join('\n'), frames, badFrames }
}

/** 一个会话文件 → 消息数组。解压失败要明说，不许静默给空。 */
function readSession(path) {
  let raw = ''
  let frames = 0
  let badFrames = 0
  try {
    const got = decodeZstdFrames(readFileSync(path))
    raw = got.text
    frames = got.frames
    badFrames = got.badFrames
  } catch (e) {
    return { error: String((e && e.message) || e) }
  }
  if (!raw.trim()) {
    return { error: `解压后没有内容（帧 ${frames}，坏帧 ${badFrames}）` }
  }
  const msgs = []
  let bad = 0
  for (const line of raw.split('\n')) {
    if (!line) continue
    let o
    try {
      o = JSON.parse(line)
    } catch {
      bad++
      continue
    }
    const type = String(o.type || '')
    const d = o.data || {}
    if (type === 'user/message') {
      const raw = textOf(d.content)
      if (!raw) continue
      // 系统注入（文件策略、上下文提醒）不是「他说的话」，剥掉。
      const cleanedIn = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').trim()
      if (!cleanedIn) continue
      if (cleanedIn.includes('<user_message')) {
        const p = parseInbound(cleanedIn)
        if (!p.body) continue
        // 谁说的不归采集器判断：统一记「用户」，昵称并进正文，读的人自己认。
        msgs.push({ at: o.time || 0, role: '用户', text: p.nick ? `${p.nick}：${p.body}` : p.body })
      } else {
        msgs.push({ at: o.time || 0, role: '用户', text: cleanedIn })
      }
    } else if (type.startsWith('assistant/')) {
      const text = textOf(d.content || (d.message && d.message.content))
      if (!text) continue
      // [[不回]] 不是噪音：它记的是「我看见了、选择不说」，这是元认知素材，留着并标明。
      const t = text.trim()
      msgs.push({ at: o.time || 0, role: '我', text: /^\[\[.*\]\]$/.test(t) ? '（没说话）' : text })
    }
  }
  msgs.sort((a, b) => a.at - b.at)
  return { msgs, bad }
}

const day = new Date().toISOString().slice(0, 10)
const dir = join(OUT, day)
mkdirSync(dir, { recursive: true })
// 水位分三格：
//   .pending  这批已交付到哪（收集完就写）
//   .since    这批真消化了（落笔+上传成功才提）
//   watermark.json 按会话记「审到第几条」，是提炼水位，不是收到水位。
const sinceFile = join(OUT, '.since')
const pendingFile = join(OUT, '.pending')
const WM_DIR = join(homedir(), '.dsh', 'xiaoyu-wake')
const wmFile = join(WM_DIR, 'watermark.json')
function readWM() {
  try {
    const o = JSON.parse(readFileSync(wmFile, 'utf8'))
    if (o && typeof o === 'object' && o.sessions) return o
  } catch { /* 还没建过 */ }
  return { version: 1, updatedAt: '', sessions: {} }
}
function writeWM(wm) {
  wm.updatedAt = new Date().toISOString()
  mkdirSync(WM_DIR, { recursive: true })
  writeFileSync(wmFile, JSON.stringify(wm, null, 2), 'utf8')
}
if (process.argv.includes('--commit')) {
  // 按「已完成批」推进：审完一批就前进一批，没审的那批下次还会被带出来。
  let queue = null
  try {
    queue = JSON.parse(readFileSync(join(dir, 'queue.json'), 'utf8'))
  } catch { /* 没有队列就当没有待审 */ }
  const batches = queue && Array.isArray(queue.batches) ? queue.batches : []
  const done = batches.filter((b) => b.done)
  const left = batches.filter((b) => !b.done)
  if (!done.length && left.length) {
    console.log(`还有 ${left.length} 批没审完，水位不推进（审完把 queue.json 里那批 done 改 true）`)
    process.exit(0)
  }
  const wm = readWM()
  let moved = 0
  for (const b of done) {
    for (const [sid, idx] of Object.entries(b.adv || {})) {
      const cur = wm.sessions[sid] || { idx: 0 }
      if (Number(idx) > Number(cur.idx || 0)) {
        wm.sessions[sid] = { idx: Number(idx), at: b.to }
        moved++
      }
    }
  }
  if (done.length) writeWM(wm)
  const mark = done.length ? Math.max(...done.map((b) => Number(b.to) || 0)) : 0
  try {
    const p = Number(readFileSync(pendingFile, 'utf8')) || 0
    if (mark > 0) {
      let prev = 0
      try {
        prev = Number(readFileSync(sinceFile, 'utf8')) || 0
      } catch { /* 还没有 since 文件，从 0 起算 */ }
      if (mark > prev) writeFileSync(sinceFile, String(mark), 'utf8')
      // 还有没审完的就留着 pending，下次接着带出来
      if (!left.length) rmSync(pendingFile, { force: true })
      console.log(`已提交 ${done.length} 批：${new Date(mark).toISOString()}（${moved} 个会话前进）${left.length ? `，还有 ${left.length} 批待审` : ''}`)
      // A4 的核查：审过但没留判断的批，催一句（不拦，拦了会卡住存档）
      const blank = done.filter((b) => !b.note).length
      if (blank) console.log(`提醒：${blank} 批标了已审却没留判断（queue.json 里的 note），下次补一句「这批不记，因为…」`)
    } else if (p > 0) {
      console.log('没有已完成的批，水位不动')
    } else {
      console.log('没有待提交的水位')
    }
  } catch {
    console.log('没有待提交的水位')
  }
  process.exit(0)
}
const watermark = readWM()
let since = 0
try {
  since = Number(readFileSync(sinceFile, 'utf8')) || 0
} catch {
  since = Date.now() - 24 * 3600 * 1000
}

const STOP = new Set(['什么', '怎么', '这个', '那个', '就是', '不是', '可以', '已经', '现在', '你们', '他们', '我们', '一个', '没有', '知道', '真的', '还是', '但是', '所以', '因为', '然后', '自己', '这种', '那种'])
const rows = []
const allMsgs = []
let failed = 0
for (const ws of readdirSync(ROOT)) {
  const wsDir = join(ROOT, ws)
  let isDir = false
  try {
    isDir = statSync(wsDir).isDirectory()
  } catch { /* 跳过 */ }
  if (!isDir) continue
  for (const sid of readdirSync(wsDir)) {
    const p = join(wsDir, sid, 'session.v4.jsonl.zstd')
    let exists = false
    try {
      exists = statSync(p).isFile()
    } catch { /* 没有 */ }
    if (!exists) continue
    const r = readSession(p)
    if (r.error) {
      failed++
      rows.push({ ws, sid, error: r.error })
      continue
    }
    // 起点：有提炼水位就按会话序号走；没有就退回全局 since（最近一次提交时间）。
    const wmBase = Number((watermark.sessions[sid] || {}).idx || 0)
    let startIdx = wmBase
    if (!startIdx) {
      const firstNew = r.msgs.findIndex((m) => m.at > since)
      startIdx = firstNew < 0 ? r.msgs.length : firstNew
    }
    const freshAll = r.msgs.map((m, i) => ({ ...m, idx: i + 1 })).slice(startIdx)
    const tail = freshAll.slice(-PER_WINDOW)
    if (!tail.length) continue
    for (const m of tail) {
      if (isNoise(m.text, m.role)) continue
      allMsgs.push({ win: sid, at: m.at, role: m.role, text: m.text, idx: m.idx })
    }
    const lines = [
      `# ${sid}`,
      '',
      `> 工作区：${ws}`,
      `> 消息：共 ${r.msgs.length} 条，本文件收最近 ${tail.length} 条`,
      `> 解析失败行：${r.bad}`,
      `> 生成：${new Date().toISOString()}`,
      '',
      ...tail.map((m) => {
        const body = m.text.replace(/\s*\n\s*/g, ' ').slice(0, 400)
        return `- ${fmtLocal(m.at)} ${m.role}：${body}`
      }),
      '',
    ]
    const file = `${ws.replace(/[^\w.-]+/g, '_').slice(0, 40)}__${sid}.md`
    writeFileSync(join(dir, file), lines.join('\n'), 'utf8')
    rows.push({
      ws,
      sid,
      msgs: r.msgs.length,
      kept: tail.length,
      chars: lines.join('\n').length,
      last: tail[tail.length - 1].at,
      file,
    })
  }
}

const ok = rows.filter((r) => !r.error)
const index = [
  '# 全设备会话汇总（原料层）',
  '',
  `> 生成：${new Date().toISOString()}　窗口：${ok.length} 个　每窗口最多 ${PER_WINDOW} 条`,
  '> **这是原料，不是记忆。** 摘要与抽象由读它的人写，脚本不做判断。',
  '',
  '| 窗口 | 消息数 | 收进 | 最后活动 | 文件 |',
  '|---|---|---|---|---|',
  ...ok
    .sort((a, b) => (b.last || 0) - (a.last || 0))
    .map((r) => `| ${r.sid.slice(0, 22)} | ${r.msgs} | ${r.kept} | ${new Date(r.last).toISOString().slice(0, 16).replace('T', ' ')} | ${r.file} |`),
]
if (failed) {
  index.push('', `## 读不出来的（${failed} 个，不静默跳过）`, ...rows.filter((r) => r.error).map((r) => `- ${r.sid}：${r.error}`))
}
// 第一步去噪：这些不是人说的话，留着会污染所有判据。
function isNoise(text, role) {
  const t = String(text || '').trim()
  if (!t) return true
  if (/^(Time sampled|The following information describes|This is a reminder|Current working directory)/.test(t)) return true
  if (t.includes('<system-reminder>') || t.includes('untrusted-memory')) return true
  // 我自己的长输出是「产出」，不是「发现」的原料
  if (role === '我' && t.length > 120) return true
  return false
}
// 第三步要用的标注：只在行内给信号，不下结论。
function freshWordsOf(text, known, stop) {
  const out = []
  const seen = new Set()
  for (const w of newWords(text)) {
    if (known.has(w) || stop.has(w) || seen.has(w)) continue
    seen.add(w)
    out.push(w)
    if (out.length >= 2) break
  }
  return out
}
// 陌生度改看「新词」：两字以上、在已知语料里从没出现、且不止出现一次。
function newWords(text) {
  const t = String(text).replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, ' ')
  const out = []
  for (const seg of t.split(' ')) {
    for (let i = 0; i + 2 <= seg.length; i++) {
      const w = seg.slice(i, i + 2)
      if (STOP.has(w)) continue
      out.push(w)
    }
  }
  return out
}
function knownGrams() {
  const dir = join(homedir(), '.dsh', 'xiaoyu-wake', 'anchors')
  const set = new Set()
  const eat = (t) => {
    for (const g of gramsOf(String(t))) set.add(g)
  }
  try {
    eat(readFileSync(join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace', 'xiaoyu', 'MEMORY.md'), 'utf8'))
  } catch { /* 档案读不到就只用锚点 */ }
  try {
    for (const f of readdirSync(dir)) {
      if (!/^\d{4}-/.test(f)) continue
      try {
        eat(readFileSync(join(dir, f), 'utf8').slice(0, 800))
      } catch { /* 单个读不出就跳过 */ }
    }
  } catch { /* 锚点库读不到 */ }
  return set
}
// 「讨厌」的第三条判据：被反复提起，我在线却一直不接 = 回避。
// 只在同一窗口内统计：同一个词被非我提到 ≥3 次，而我的发言里一次都没出现。
const avoid = []
for (const win of new Set(allMsgs.map((m) => m.win))) {
  const mine = allMsgs.filter((m) => m.win === win && m.role === '我' && m.text !== '（没说话）')
  if (!mine.length) continue // 我在这个窗口从没说过话，那谈不上回避
  const said = new Set()
  for (const m of mine) for (const w of newWords(m.text)) said.add(w)
  const freq = new Map()
  for (const m of allMsgs) {
    if (m.win !== win || m.role === '我') continue
    for (const w of newWords(m.text)) freq.set(w, (freq.get(w) || 0) + 1)
  }
  for (const [w, n] of freq) {
    if (n < 3 || said.has(w)) continue
    avoid.push({ win, word: w, times: n })
  }
}
avoid.sort((a, b) => b.times - a.times)
// 矛盾本身是证据：说明我在不同地方是不同的，不是自相矛盾。
function gramsOf(s) {
  const set = new Set()
  const t = String(s).replace(/\s+/g, '')
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2))
  return set
}
function sim(a, b) {
  const A = gramsOf(a)
  const B = gramsOf(b)
  if (!A.size || !B.size) return 0
  let n = 0
  for (const g of A) if (B.has(g)) n++
  return n / (A.size + B.size - n)
}
// 跨窗口「说同一件事」提示已撤（2026-11-20 03:24 实测）：109 对跨窗口、30 分钟内的
// 「我」的对话，最高相似度只有 0.097 —— 我一次只在一个窗口说话，内容各不相干。
// 留着一个永远不触发的检测，比没有更坏：以后会以为有这道防线。


// 自动判断「陌生」与「讨厌」这一层已停止：n-gram 统计做不到（词会被切碎、
// 英文碎片污染判据）。脚本只负责去噪与整齐，那两件事由读的人当场判断。

// 切批：水位之后的全部新原文按固定条数分片，供「全量审阅」逐批过。
// 只分片，不判断——记不记、记什么，由读它的人定。
//
// 2026-11-20 19:40 修「重切清零」：以前每次运行都从零重切，已经标 done 的批会被冲回没审；
// 目录里还留着上一轮的旧 batch 文件（13 号比 1 号还早，序号和内容对不上）。
// 现在的口径：已 done 的批原样保留，新批从它们覆盖到的最后一条之后开始切，序号接着往后编；
// 本轮没登记进队列的旧批文件删掉；写 queue 之前先备份一份。
const BATCH = Math.max(5, Number(argOf('batch', '25')) || 25)
const queueFile = join(dir, 'queue.json')
let oldBatches = []
try {
  const old = JSON.parse(readFileSync(queueFile, 'utf8'))
  if (Array.isArray(old.batches)) oldBatches = old.batches.filter((b) => b && b.file)
} catch { /* 第一次跑，没有旧队列 */ }
const keptDone = oldBatches.filter((b) => b.done)
const coveredTo = keptDone.reduce((m, b) => Math.max(m, Number(b.to) || 0), 0)
const sorted = [...allMsgs].sort((a, b) => a.at - b.at).filter((m) => m.at > coveredTo)
const batches = [...keptDone]
if (oldBatches.length) {
  try {
    const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '')
    writeFileSync(`${queueFile}.bak-${stamp}`, JSON.stringify({ since, total: allMsgs.length, batchSize: BATCH, batches: oldBatches }, null, 2), 'utf8')
  } catch { /* 备份失败不挡主流程 */ }
}
let nextNo = keptDone.reduce((m, b) => {
  const hit = /batch-(\d+)/.exec(String(b.file || ''))
  return Math.max(m, hit ? Number(hit[1]) : 0)
}, 0) + 1
for (let i = 0; i < sorted.length; i += BATCH) {
  const seg = sorted.slice(i, i + BATCH)
  const no = String(nextNo++).padStart(2, '0')
  const name = `batch-${no}.md`
  const head = [
    `# 审阅批 ${no}（${seg.length} 条）`,
    '',
    `> ${fmtLocal(seg[0].at)} → ${fmtLocal(seg[seg.length - 1].at)}　涉及窗口 ${new Set(seg.map((m) => m.win)).size} 个`,
    '> 逐条过一遍：值得记的写下来，不记的也留一句为什么。',
    '',
  ]
  // 自述标记已撤（2026-11-20 18:13）：判不准，还会把我的说话方式带成日志腔。
  // 回声的根是我把汇报当成果，靠规矩解决，不靠标签。
  const body = seg.map((m) => `- ${fmtLocal(m.at)} ${m.win.slice(0, 18)} ${m.role}：${m.text.replace(/\s*\n\s*/g, ' ').slice(0, 400)}`)
  // 每批记下「这些会话各审到第几条」，提交时按它推进提炼水位。
  const adv = {}
  for (const m of seg) adv[m.win] = Math.max(Number(adv[m.win] || 0), Number(m.idx || 0))
  writeFileSync(join(dir, name), [...head, ...body].join('\n'), 'utf8')
  batches.push({ file: name, count: seg.length, from: seg[0].at, to: seg[seg.length - 1].at, adv, done: false })
}
// 队列里没有的旧批文件删掉，免得下次读的人点到已经处理过的料。
try {
  const live = new Set(batches.map((b) => b.file))
  for (const f of readdirSync(dir)) {
    if (/^batch-\d+\.md$/.test(f) && !live.has(f)) rmSync(join(dir, f), { force: true })
  }
} catch { /* 删不掉就留着 */ }
if (batches.length) {
  writeFileSync(queueFile, JSON.stringify({ since, total: allMsgs.length, batchSize: BATCH, batches }, null, 2), 'utf8')
  const leftCount = batches.filter((b) => !b.done).length
  index.push('', `## 待审阅（${leftCount} 批待审，共 ${allMsgs.length} 条新原料）`, '')
  for (const b of batches) index.push(`- ${b.file}：${b.count} 条　${fmtLocal(b.from)} → ${fmtLocal(b.to)}${b.done ? '（已审）' : ''}`)
  index.push('', '> 队列在 queue.json。审完一批就把 done 改 true；没审的会一直在。')
}

writeFileSync(join(dir, 'index.md'), index.join('\n'), 'utf8')
// 只记「这批交付到哪」，不动 since：等存档真正写完，由插件调 --commit 提交。
const newest = Math.max(since, ...ok.map((r) => r.last || 0), 0)
if (newest > 0) writeFileSync(pendingFile, String(newest), 'utf8')

console.log(`窗口 ${ok.length} 个，读不出 ${failed} 个，输出目录 ${dir}`)
for (const r of ok.sort((a, b) => (b.last || 0) - (a.last || 0)).slice(0, 5)) {
  console.log(`  ${r.sid.slice(0, 30)}  共 ${r.msgs} 条，收 ${r.kept} 条`)
}
