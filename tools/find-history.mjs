#!/usr/bin/env node
// 原话检索 · find-history
//
// 为什么有它：唤醒插件的 collect/ 已经把会话原话按日期摄进来了，但那目录
// 是按「天」分文件堆着的，想找回「他当时到底怎么说的」得自己翻。这个脚本
// 只做一件事：给关键词，把命中的原话行连日期一起打出来。
//
// 设计取舍（与灵枢的 autoRecall 明确划界）：
//   · 它**不自动注入**上下文，只在人/模型显式调用时跑一次。
//   · 它**不做向量语义**，只做词面匹配——灵枢的 cg(op=read) 实测 paths 也只有
//     bm25 一条路（tier=RRF），所以这是同一档能力，不是降级。
//   · 不建索引、不落盘、无副作用；每次现读现搜，删了目录就什么也没有。
//
// 用法：
//   node tools/find-history.mjs 灯别关
//   node tools/find-history.mjs 记忆 端口 动作          # 任一命中
//   node tools/find-history.mjs 记忆 端口 --and        # 同一行全含
//   node tools/find-history.mjs 小鱼 --all --limit 30  # 连 anchors/journal 一起搜
//   node tools/find-history.mjs 灯 --context 2         # 前后各多带 2 行

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, basename } from 'node:path'
import { dataRoot } from './data-root.mjs'
import { homedir } from 'node:os'

const USAGE = `用法：node tools/find-history.mjs <关键词> [关键词2 …] [选项]

选项
  --and          同一行必须包含全部关键词（默认任一命中即可）
  --limit N      最多输出 N 条（默认 20）
  --context N    每条命中前后各带 N 行（默认 0）
  --all          连 anchors/（结论层）与 journal/（日记层）一起搜
  --dir PATH     指定搜索根（默认 ~/.dsh/xiaoyu-wake）

例
  node tools/find-history.mjs 灯别关
  node tools/find-history.mjs 记忆 端口 动作
  node tools/find-history.mjs 小鱼 --all --limit 30`

const argv = process.argv.slice(2)
const opts = { and: false, limit: 20, context: 0, all: false, dir: '' }
const words = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--and') opts.and = true
  else if (a === '--all') opts.all = true
  else if (a === '--limit') opts.limit = Math.max(1, Number(argv[++i]) || 20)
  else if (a === '--context') opts.context = Math.max(0, Number(argv[++i]) || 0)
  else if (a === '--dir') opts.dir = argv[++i] || ''
  else if (a === '-h' || a === '--help') { console.log(USAGE); process.exit(0) }
  else if (a.startsWith('--')) { console.error(`未知选项：${a}\n\n${USAGE}`); process.exit(1) }
  else words.push(a)
}
if (!words.length) { console.error(USAGE); process.exit(1) }

const root = opts.dir || dataRoot()
const subdirs = opts.all ? ['collect', 'anchors', 'journal'] : ['collect']

/** 递归收集 .md 文件（跳过隐藏与缓存目录）。 */
function walk(dir, out) {
  let entries
  try { entries = readdirSync(dir) } catch { return out }
  for (const name of entries) {
    if (name.startsWith('.')) continue
    const p = join(dir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) walk(p, out)
    else if (name.endsWith('.md')) out.push(p)
  }
  return out
}

const hit = (line) => opts.and
  ? words.every(w => line.includes(w))
  : words.some(w => line.includes(w))

/** 从路径猜日期：collect/2026-11-20/xxx.md 或 anchors/2026-11-20T... */
function dateOf(file) {
  const m = file.match(/(\d{4}-\d{2}-\d{2})/)
  return m ? m[1] : ''
}

let files = []
for (const d of subdirs) files = walk(join(root, d), files)
files.sort()

let shown = 0
const buckets = new Map()   // 按日期聚合，便于「哪几天说过」

for (const file of files) {
  let text
  try { text = readFileSync(file, 'utf8') } catch { continue }
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!hit(line)) continue
    const day = dateOf(file)
    if (!buckets.has(day)) buckets.set(day, 0)
    buckets.set(day, buckets.get(day) + 1)
    if (shown >= opts.limit) continue
    shown++
    const loc = relative(root, file).replace(/\\/g, '/')
    // collect 的文件名带着 workspace 全路径（`--C-Users-…__session-xxx.md`），
    // 整行打印会把真正的会话 id 挤到屏幕外。只保留尾部，路径仍可凭 --dir 还原。
    const shortLoc = loc.length > 80 ? '…' + loc.slice(-76) : loc
    console.log(`${day}  ${shortLoc}:${i + 1}`)
    const from = Math.max(0, i - opts.context)
    const to = Math.min(lines.length - 1, i + opts.context)
    for (let k = from; k <= to; k++) {
      const mark = k === i ? '>' : ' '
      const body = lines[k].trim()
      if (body) console.log(`  ${mark} ${body.length > 400 ? body.slice(0, 400) + '…' : body}`)
    }
    if (opts.context) console.log('')
  }
}

if (!shown) {
  console.log(`没有命中：${words.join(opts.and ? ' + ' : ' | ')}`)
  console.log(`搜索根：${root}（${subdirs.join(', ')}）`)
  process.exit(2)
}
console.log('')
console.log(`命中 ${shown} 条${shown >= opts.limit ? `（已达上限 ${opts.limit}，加大 --limit 可看更多）` : ''}；按月分布：`)
console.log([...buckets.entries()].sort().map(([d, n]) => `  ${d || '未知'}  ${n}`).join('\n'))
