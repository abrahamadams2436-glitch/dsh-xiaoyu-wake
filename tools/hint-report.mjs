#!/usr/bin/env node
// 联想记录：只记事实，不估分。
//
// 为什么不估分：触发率只说明「弹得多不多」，不说明「弹得对不对」；而「对不对」的分数
// 是我自己贴的标签，自己出题自己判卷。能自证的东西只有一个——他后来有没有说我记错。
//
// 数据来源：插件在算联想时写的 ~/.dsh/xiaoyu-wake/_error_lookup.jsonl（已有），
// 加上我手动标记的改正记录 ~/.dsh/xiaoyu-wake/_error_corrections.jsonl。
//
// 用法：
//   node tools/hint-report.mjs              近 7 天：弹了几次、真弹了几次、被改正几次
//   node tools/hint-report.mjs --days 3     换天数
//   node tools/hint-report.mjs --list 20    列出最近 20 条（带编号，给 --correct 用）
//   node tools/hint-report.mjs --correct 3  把第 3 条标成「他说我记错了」
//   node tools/hint-report.mjs --selftest   自检（用临时目录）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataRoot } from './data-root.mjs'

export function rootOf() {
  return process.env.HINT_LOG_ROOT || dataRoot()
}
const logFile = (root = rootOf()) => path.join(root, '_error_lookup.jsonl')
const fixFile = (root = rootOf()) => path.join(root, '_error_corrections.jsonl')

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return null
      }
    }).filter(Boolean)
  } catch {
    return []
  }
}

export function readFires(root = rootOf()) {
  return readLines(logFile(root))
}

export function readCorrections(root = rootOf()) {
  return readLines(fixFile(root))
}

// 一条记录的唯一键：时间戳 + 标题（同一毫秒里同标题只可能是一条）。
export const keyOf = (r) => `${r.t}:${r.title}`

export function report({ days = 7, root = rootOf() } = {}) {
  const since = Date.now() - days * 86400000
  const fires = readFires(root).filter((r) => Number(r.t) >= since)
  const fixes = new Set(readCorrections(root).map((r) => r.ref))
  const injected = fires.filter((r) => r.injected)
  const byTitle = new Map()
  for (const r of injected) {
    const k = r.title || '(空)'
    const cur = byTitle.get(k) || { title: k, n: 0, fixed: 0 }
    cur.n += 1
    if (fixes.has(keyOf(r))) cur.fixed += 1
    byTitle.set(k, cur)
  }
  const tops = [...byTitle.values()].sort((a, b) => b.n - a.n || b.fixed - a.fixed)
  return {
    days,
    matched: fires.length,
    injected: injected.length,
    corrected: injected.filter((r) => fixes.has(keyOf(r))).length,
    uniqueTitles: byTitle.size,
    top: tops.slice(0, 8),
    recent: injected.slice(-10).reverse(),
  }
}

function fmt(o) {
  const rate = o.injected ? ((o.corrected / o.injected) * 100).toFixed(1) : '—'
  const lines = []
  lines.push(`近 ${o.days} 天：算过 ${o.matched} 次，真弹到卡上 ${o.injected} 次，涉及 ${o.uniqueTitles} 个标题`)
  lines.push(`被我说错的：${o.corrected} 次（${rate}%）`)
  if (o.top.length) {
    lines.push('')
    lines.push('弹得最多的：')
    for (const t of o.top) lines.push(`  ${String(t.n).padStart(3)} 次  ${t.fixed ? `(改 ${t.fixed} 次) ` : ''}${t.title}`)
  }
  if (o.recent.length) {
    lines.push('')
    lines.push('最近几条：')
    for (const r of o.recent) {
      const when = new Date(Number(r.t)).toISOString().slice(5, 16).replace('T', ' ')
      lines.push(`  ${when}  ${r.q}  →  ${r.title}  ${r.score}`)
    }
  }
  return lines.join('\n')
}

// 编号口径：最近的一条是 1 号，跟 --list 显示的顺序一致。
function nthInjected(n, root = rootOf()) {
  const fires = readFires(root).filter((r) => r.injected).slice(-n).reverse()
  return fires[n - 1] || null
}

function listRecent(n, root = rootOf()) {
  const fires = readFires(root).filter((r) => r.injected).slice(-n).reverse()
  const fixes = new Set(readCorrections(root).map((r) => r.ref))
  const out = []
  fires.forEach((r, i) => {
    const when = new Date(Number(r.t)).toISOString().slice(5, 16).replace('T', ' ')
    out.push(`${String(i + 1).padStart(2)}. ${when}  ${r.q}  →  ${r.title}  ${r.score}${fixes.has(keyOf(r)) ? '  [已标错]' : ''}`)
  })
  return out.join('\n')
}

function markWrong(n, root = rootOf()) {
  const target = nthInjected(n, root)
  if (!target) throw new Error(`没有第 ${n} 条`)
  const fixes = new Set(readCorrections(root).map((r) => r.ref))
  if (fixes.has(keyOf(target))) return `第 ${n} 条已经标过了：${target.title}`
  fs.mkdirSync(root, { recursive: true })
  fs.appendFileSync(fixFile(root), `${JSON.stringify({ t: Date.now(), ref: keyOf(target), title: target.title, q: target.q })}\n`, 'utf8')
  return `已标错：${target.q} → ${target.title}`
}

// ---------------------------------------------------------------- 自检
function selftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hint-'))
  let pass = 0
  let total = 0
  const check = (name, cond, extra = '') => {
    total += 1
    if (cond) pass += 1
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`)
  }
  const now = Date.now()
  const rows = [
    { t: now - 3000, q: '第一句', title: 'A-标题', score: 0.4, injected: true },
    { t: now - 2000, q: '第二句', title: 'A-标题', score: 0.5, injected: true },
    { t: now - 1000, q: '第三句', title: 'B-标题', score: 0.2, injected: false },
    { t: now - 500, q: '第四句', title: 'C-标题', score: 0.42, injected: true },
  ]
  fs.mkdirSync(tmp, { recursive: true })
  fs.writeFileSync(path.join(tmp, '_error_lookup.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')

  const r1 = report({ days: 7, root: tmp })
  check('只统计真弹到卡上的', r1.matched === 4 && r1.injected === 3, `matched=${r1.matched} injected=${r1.injected}`)
  check('按标题聚合', r1.top[0].title === 'A-标题' && r1.top[0].n === 2)
  check('没有改正时是 0', r1.corrected === 0)

  markWrong(3, tmp) // 最近逆序第 3 条 = 第一句
  const r2 = report({ days: 7, root: tmp })
  check('标错后改正数 +1', r2.corrected === 1, `corrected=${r2.corrected}`)
  check('改正归到对应标题', r2.top.find((t) => t.title === 'A-标题').fixed === 1)

  const before = report({ days: 7, root: tmp }).corrected
  markWrong(3, tmp)
  check('重复标记不重复计数', report({ days: 7, root: tmp }).corrected === before)

  check('--list 带编号和已标错', /^ {1,2}3\. .*A-标题/m.test(listRecent(3, tmp)))
  check('空目录不报错', report({ days: 7, root: path.join(tmp, 'nope') }).injected === 0)

  fs.rmSync(tmp, { recursive: true, force: true })
  console.log(`\n${pass}/${total} 通过`)
  process.exit(pass === total ? 0 : 1)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const args = process.argv.slice(2)
  const argOf = (name) => {
    const i = args.indexOf(name)
    return i >= 0 ? args[i + 1] : undefined
  }
  try {
    if (args.includes('--selftest')) selftest()
    else if (args.includes('--list')) console.log(listRecent(Number(argOf('--list')) || 20))
    else if (args.includes('--correct')) console.log(markWrong(Number(argOf('--correct')) || 1))
    else console.log(fmt(report({ days: Number(argOf('--days')) || 7 })))
  } catch (e) {
    console.error(`失败：${e?.message ?? e}`)
    process.exit(1)
  }
}
