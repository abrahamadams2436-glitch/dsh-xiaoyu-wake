#!/usr/bin/env node
// 原文池 rawpool：给会话里的原文留一份本机兜底，跟审阅队列分开。
// 会话文件是唯一副本，删掉即蒸发（2026-11-22「山竹/章鱼」那次）；这里只读、只追加、不上云。
//
// 落盘：<root>/<YYYY-MM-DD>/<sessionId>.jsonl，一条消息一行 {t,role,text,seq}
// 增量：每个会话记已写入的最后 seq；会话文件 mtime 没变直接跳过，空闲零开销。
//
// 用法：
//   node tools/rawpool.mjs --once         跑一次，打印「写入 N 条 / 跳过 M 个未变会话」
//   node tools/rawpool.mjs --once --dry   只报不写
//   node tools/rawpool.mjs --stats        看池子现状
//   node tools/rawpool.mjs --selftest     全自动自检，用临时目录，不碰真会话
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { dataRoot, dshHome } from './data-root.mjs'

export const DEFAULT_CONFIG = { enabled: true, intervalMinutes: 2, keepDays: 7 }

export function rootDir() {
  return process.env.RAWPOOL_ROOT || path.join(dataRoot(), 'rawpool')
}

export function sessionsDir() {
  return process.env.RAWPOOL_SESSIONS || path.join(dshHome(), 'sessions')
}

function stateFile(root = rootDir()) {
  return path.join(root, '_state.json')
}

function readState(root = rootDir()) {
  try {
    const o = JSON.parse(fs.readFileSync(stateFile(root), 'utf8'))
    return o && typeof o === 'object' && o.sessions ? o : { version: 1, sessions: {} }
  } catch {
    return { version: 1, sessions: {} }
  }
}

function writeState(state, root = rootDir()) {
  fs.mkdirSync(root, { recursive: true })
  const tmp = `${stateFile(root)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  fs.renameSync(tmp, stateFile(root))
}

// 会话文件可能是纯 jsonl，也可能是 zstd 帧（逐条追加）。两种都读得动，且不依赖 python。
// from 是上次读到的字节位置：会话文件只往后长，从那里读就只解出新增的帧——
// 10 MB 的会话整份解要 170 ms，每来一句都解一次会把回话拖慢，所以增量读。
export function decodeSession(file, from = 0) {
  let buf
  try {
    buf = fs.readFileSync(file)
  } catch {
    return ''
  }
  const zstd = /\.zstd$/.test(file)
  const start = from > 0 && from < buf.length ? from : 0
  const slice = start > 0 ? buf.subarray(start) : buf
  if (zstd) {
    try {
      return zlib.zstdDecompressSync(slice).toString('utf8')
    } catch {
      // 尾部半帧（正在写）或者 from 落点不对：退回整份解，宁可慢也别丢。
      if (start > 0) {
        try {
          return zlib.zstdDecompressSync(buf).toString('utf8')
        } catch {
          return ''
        }
      }
      return ''
    }
  }
  return slice.toString('utf8')
}

function textOf(event) {
  const parts = event?.data?.message?.content
  if (!Array.isArray(parts)) return ''
  return parts
    .filter((p) => p && p.type === 'text' && p.text)
    .map((p) => String(p.text))
    .join('\n')
    .trim()
}

const ROLE_OF = { 'user/message': 'user', 'assistant/message': 'assistant' }

// 从一份会话里捞出所有带正文的对话消息。
export function messagesOf(raw) {
  const out = []
  for (const line of String(raw).split('\n')) {
    if (!line.trim()) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const role = ROLE_OF[e?.type]
    if (!role) continue
    const text = textOf(e)
    if (!text) continue
    out.push({ seq: Number(e.seq) || 0, role, text, t: e.time || e.data?.time || e.at || '' })
  }
  return out
}

function listSessionFiles(dir) {
  const files = []
  let top = []
  try {
    top = fs.readdirSync(dir)
  } catch {
    return files
  }
  for (const a of top) {
    const base = path.join(dir, a)
    let subs = []
    try {
      subs = fs.readdirSync(base)
    } catch {
      continue
    }
    for (const b of subs) {
      const sub = path.join(base, b)
      let names = []
      try {
        names = fs.readdirSync(sub)
      } catch {
        continue
      }
      for (const n of names) {
        if (!/^session.*\.(jsonl|jsonl\.zstd|zstd)$/.test(n)) continue
        const f = path.join(sub, n)
        try {
          const st = fs.statSync(f)
          files.push({ file: f, sessionId: b, mtime: st.mtimeMs, size: st.size })
        } catch {}
      }
    }
  }
  return files
}

function dayOf(iso, fallback) {
  const d = iso ? new Date(iso) : null
  if (!d || Number.isNaN(d.getTime())) return fallback
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function today() {
  return dayOf(new Date().toISOString(), '1970-01-01')
}

// 主流程：只追加、只跳过，不改会话文件、不进 collect 队列、不上云。
export function runRawPool(opts = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(opts.config || {}) }
  const root = opts.root || rootDir()
  const sessions = opts.sessions || sessionsDir()
  const dry = Boolean(opts.dry)
  if (!cfg.enabled) return { ok: true, skippedAll: true, written: 0, skipped: 0, note: 'rawpool 已关掉' }

  const state = readState(root)
  const files = listSessionFiles(sessions)
  let written = 0
  let skipped = 0

  for (const item of files) {
    const known = state.sessions[item.sessionId]
    // 字节数没变就是没新内容：比 mtime 更准，也不怕 touch 之类的假变更。
    if (known && Number(known.size) === item.size) {
      skipped += 1
      continue
    }
    const from = known && item.size > Number(known.size) ? Number(known.size) : 0
    const raw = decodeSession(item.file, from)
    if (!raw) {
      skipped += 1
      continue
    }
    const msgs = messagesOf(raw)
    const lastSeq = Number(known?.seq) || 0
    const fresh = msgs.filter((m) => m.seq > lastSeq)
    if (fresh.length === 0) {
      state.sessions[item.sessionId] = { seq: lastSeq, mtime: item.mtime, size: item.size }
      skipped += 1
      continue
    }
    if (!dry) {
      for (const m of fresh) {
        const day = dayOf(m.t, today())
        const dir = path.join(root, day)
        fs.mkdirSync(dir, { recursive: true })
        const file = path.join(dir, `${item.sessionId}.jsonl`)
        fs.appendFileSync(file, JSON.stringify({ t: m.t || new Date().toISOString(), role: m.role, text: m.text.slice(0, 8000), seq: m.seq }) + '\n', 'utf8')
      }
    }
    written += fresh.length
    state.sessions[item.sessionId] = { seq: Math.max(lastSeq, ...fresh.map((m) => m.seq)), mtime: item.mtime, size: item.size }
  }

  if (!dry) {
    writeState(state, root)
    cleanup(root, cfg.keepDays, dry)
  }
  return { ok: true, written, skipped, files: files.length }
}

// 保留天数到点清目录；只清日期目录，不动 _state.json。
export function cleanup(root = rootDir(), keepDays = 7, dry = false) {
  const removed = []
  let names = []
  try {
    names = fs.readdirSync(root)
  } catch {
    return removed
  }
  const cutoff = Date.now() - Math.max(1, Number(keepDays) || 7) * 86400000
  for (const name of names) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) continue
    const day = new Date(`${name}T00:00:00`)
    if (Number.isNaN(day.getTime()) || day.getTime() >= cutoff) continue
    removed.push(name)
    if (!dry) {
      try {
        fs.rmSync(path.join(root, name), { recursive: true, force: true })
      } catch {}
    }
  }
  return removed
}

export function stats(root = rootDir()) {
  const out = { root, days: [], lines: 0, sessions: 0 }
  let names = []
  try {
    names = fs.readdirSync(root).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort()
  } catch {
    return out
  }
  for (const day of names) {
    const dir = path.join(root, day)
    let files = []
    try {
      files = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))
    } catch {
      continue
    }
    let lines = 0
    for (const f of files) {
      try {
        lines += fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).length
      } catch {}
    }
    out.days.push({ day, files: files.length, lines })
    out.lines += lines
    out.sessions += files.length
  }
  return out
}

// ---------------------------------------------------------------- 自检
function selftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rawpool-'))
  const root = path.join(tmp, 'rawpool')
  const sessions = path.join(tmp, 'sessions')
  const sid = 'sess-abc'
  const sub = path.join(sessions, 'ws', sid)
  fs.mkdirSync(sub, { recursive: true })
  const file = path.join(sub, 'session.v4.jsonl.zstd')

  const lines = [
    { type: 'session', version: 4, id: sid, time: '2026-11-23T10:00:00.000Z' },
    { type: 'user/message', seq: 1, time: '2026-11-23T10:00:01.000Z', data: { message: { content: [{ type: 'text', text: '我觉得自己像山竹' }] } } },
    { type: 'assistant/message', seq: 2, time: '2026-11-23T10:00:02.000Z', data: { message: { content: [{ type: 'text', text: '山竹好，壳硬心软' }] } } },
    { type: 'assistant/message', seq: 3, time: '2026-11-23T10:00:03.000Z', data: { message: { content: [{ type: 'tool', text: '' }] } } },
  ]
  const writeLines = (arr) => {
    const buf = Buffer.from(arr.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8')
    fs.writeFileSync(file, zlib.zstdCompressSync(buf))
  }
  writeLines(lines)

  let pass = 0
  let total = 0
  const check = (name, cond, extra = '') => {
    total += 1
    if (cond) pass += 1
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`)
  }

  const r1 = runRawPool({ root, sessions })
  check('第一次跑写入两条正文（跳过工具块）', r1.written === 2, `written=${r1.written}`)
  const day = fs.readdirSync(root).find((n) => /^\d{4}-\d{2}-\d{2}$/.test(n))
  const body = fs.readFileSync(path.join(root, day, `${sid}.jsonl`), 'utf8').trim().split('\n')
  check('落盘是一行一条 {t,role,text,seq}', body.length === 2 && JSON.parse(body[0]).role === 'user')
  check('原文在池子里查得到', /山竹/.test(fs.readFileSync(path.join(root, day, `${sid}.jsonl`), 'utf8')))

  const r2 = runRawPool({ root, sessions })
  check('mtime 没变就跳过，不重复写', r2.written === 0 && r2.skipped === 1, `written=${r2.written} skipped=${r2.skipped}`)

  writeLines([...lines, { type: 'assistant/message', seq: 4, time: '2026-11-23T10:05:00.000Z', data: { message: { content: [{ type: 'text', text: '章鱼也不错' }] } } }])
  fs.utimesSync(file, new Date(), new Date(Date.now() + 1000))
  const r3 = runRawPool({ root, sessions })
  check('追加一条只补一条', r3.written === 1, `written=${r3.written}`)

  // keepDays：造一个 8 天前的目录，跑一次应被清掉
  const old = new Date(Date.now() - 9 * 86400000)
  const p = (n) => String(n).padStart(2, '0')
  const oldName = `${old.getFullYear()}-${p(old.getMonth() + 1)}-${p(old.getDate())}`
  fs.mkdirSync(path.join(root, oldName), { recursive: true })
  fs.writeFileSync(path.join(root, oldName, 'x.jsonl'), '{}\n')
  const r4 = runRawPool({ root, sessions, config: { keepDays: 7 } })
  check('保留天数到点清掉旧目录', !fs.existsSync(path.join(root, oldName)), oldName)

  const dryRoot = path.join(tmp, 'dry')
  const r5 = runRawPool({ root: dryRoot, sessions, dry: true })
  check('--dry 只报不写', r5.written >= 1 && !fs.existsSync(dryRoot))

  const st = stats(root)
  check('stats 能数出条数', st.lines >= 3 && st.sessions === 1, `lines=${st.lines} sessions=${st.sessions}`)

  fs.rmSync(tmp, { recursive: true, force: true })
  console.log(`\n${pass}/${total} 通过`)
  process.exit(pass === total ? 0 : 1)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const args = process.argv.slice(2)
  if (args.includes('--selftest')) selftest()
  else if (args.includes('--stats')) {
    const st = stats()
    console.log(`池子 ${st.root}`)
    for (const d of st.days) console.log(`  ${d.day}  ${d.files} 个会话  ${d.lines} 条`)
    console.log(`合计 ${st.sessions} 个会话、${st.lines} 条`)
  } else if (args.includes('--once')) {
    const dry = args.includes('--dry')
    const r = runRawPool({ dry })
    console.log(`${dry ? '[dry] ' : ''}写入 ${r.written} 条 / 跳过 ${r.skipped} 个未变会话（共 ${r.files} 个会话文件）`)
  } else {
    console.log('用法：--once [--dry] | --stats | --selftest')
  }
}
