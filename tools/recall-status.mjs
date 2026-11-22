// 三件事的真机数据看板：联想命中、journal 落盘、索引状态。
// 一条命令看现状，不用靠回忆报数。
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const root = join(homedir(), '.dsh', 'xiaoyu-wake')
const logPath = join(root, '_error_lookup.jsonl')
const idxPath = join(root, '_cue_index.json')
const jdir = join(root, 'journal')

const now = Date.now()
const fmtAgo = (t) => {
  const d = Math.round((now - t) / 60000)
  if (d < 60) return `${d} 分钟前`
  if (d < 1440) return `${Math.round(d / 60)} 小时前`
  return `${Math.round(d / 1440)} 天前`
}

// ── 联想 ──
console.log('【联想】')
if (existsSync(logPath)) {
  const rows = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => {
    try {
      return JSON.parse(l)
    } catch {
      return null
    }
  }).filter(Boolean)
  const inj = rows.filter((r) => r.injected)
  console.log(`  计算 ${rows.length} 次 ｜ 实际注入 ${inj.length} 次`)
  if (rows.length) {
    const first = new Date(rows[0].t).toLocaleTimeString('zh-CN')
    const last = new Date(rows[rows.length - 1].t).toLocaleTimeString('zh-CN')
    console.log(`  时间跨度 ${first} → ${last}`)
  }
  const tail = inj.slice(-5)
  if (tail.length) {
    console.log('  最近 5 次注入：')
    for (const r of tail) {
      console.log(`    ${new Date(r.t).toLocaleTimeString('zh-CN')}  ${r.score}  「${(r.title || '').slice(0, 24)}」  ← ${(r.q || '').slice(0, 22)}`)
    }
  } else {
    console.log('  还没有一次注入')
  }
} else {
  console.log('  没有日志（一次都没触发过）')
}

// ── journal ──
console.log('\n【journal】')
try {
  const files = readdirSync(jdir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort()
  for (const f of files.slice(-2)) {
    const p = join(jdir, f)
    const text = readFileSync(p, 'utf8')
    const lines = text.split('\n').filter((l) => l.startsWith('- '))
    const st = statSync(p)
    const times = text.match(/\d\d-\d\d \d\d:\d\d/g) || []
    const lastTime = times.length ? times[times.length - 1] : '(无时间戳)'
    console.log(`  ${f}  ${lines.length} 条 ｜ 最后一条 ${lastTime} ｜ 文件写入 ${fmtAgo(st.mtimeMs)}`)
  }
  const today = new Date().toISOString().slice(0, 10)
  const tp = join(jdir, `${today}.md`)
  if (existsSync(tp)) {
    const t = readFileSync(tp, 'utf8')
    const ts = t.match(/\d\d-\d\d \d\d:\d\d/g) || []
    if (ts.length) {
      const last = ts[ts.length - 1]
      const [hm, h, m] = last.split(' ').slice(-1)[0].includes(':')
        ? [last, ...last.split(' ').slice(-1)[0].split(':')]
        : [last, '0', '0']
      const d = new Date()
      const lastMs = new Date(`${d.getFullYear()}-${last.split(' ')[0]}T${h}:${m}:00`).getTime()
      console.log(`  今天距最后一条：${isNaN(lastMs) ? '?' : fmtAgo(lastMs)}`)
    }
  }
} catch (e) {
  console.log('  读不了:', e.message)
}

// ── 索引 ──
console.log('\n【索引】')
if (existsSync(idxPath)) {
  try {
    const d = JSON.parse(readFileSync(idxPath, 'utf8'))
    const withManual = (d.entries || []).length
    console.log(`  ${d.anchors} 条锚点 ｜ 建索引 ${d.builtAt || '?'} ｜ 版本 ${d.version || '?'}`)
  } catch {
    console.log('  索引文件损坏')
  }
} else {
  console.log('  还没有索引文件')
}

// ── 手填 cue 覆盖 ──
try {
  const adir = join(root, 'anchors')
  let manual = 0
  let total = 0
  for (const f of readdirSync(adir)) {
    if (!f.endsWith('.md') || /^(archive-|backup-|PORTABLE-SELF|INDEX)/i.test(f)) continue
    total += 1
    if (readFileSync(join(adir, f), 'utf8').includes('> 线索：')) manual += 1
  }
  console.log(`  手填线索覆盖 ${manual} / ${total} 条（${((manual / total) * 100).toFixed(0)}%）`)
} catch { /* ignore */ }
