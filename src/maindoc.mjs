// 主档（v4）：只追加，不改旧行；行 id = [#<设备>-xNNN]，去中心化，断网可写。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const LOG = '### 更新记录'
const ID_RE = /\[#([a-z0-9]{1,8})-x(\d{3,})\]/g

/** 解析一行里的行号：[#a7-x001] → { device:'a7', num:1, id:'a7-x001' }；没有返回 null */
export function parseIdLine(line) {
  const m = String(line).match(/\[#([a-z0-9]{1,8})-x(\d{3,})\]\s*$/)
  if (!m) return null
  return { device: m[1], num: Number(m[2]), id: `${m[1]}-x${m[2]}` }
}

export function locateLog(lines) {
  const h = lines.findIndex((l) => l.trim() === LOG)
  if (h < 0) throw new Error('主档里没有「### 更新记录」')
  let end = lines.length
  for (let i = h + 1; i < lines.length; i += 1) {
    if (/^###\s/.test(lines[i]) || /^##\s/.test(lines[i])) { end = i; break }
  }
  return { head: h, end }
}

const counterFile = (root) => join(root, 'state', 'counters.json')

function readCounters(root) {
  try { return JSON.parse(readFileSync(counterFile(root), 'utf8')) } catch { return {} }
}

/** 取并推进持久计数器（每个设备一条），与主档内容无关——主档从备份恢复也不会倒退 */
export function bumpCounter(root, device) {
  if (!root) return 0
  const all = readCounters(root)
  const next = (Number(all[device]) || 0) + 1
  all[device] = next
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(counterFile(root), JSON.stringify(all), 'utf8')
  return next
}

export function nextItemId(mainText, device, { root } = {}) {
  // 单调递增，绝不回收：回收的号会撞上墓碑，下次同步把新行删掉（演练实测）
  let maxDoc = 0
  for (const m of String(mainText).matchAll(ID_RE)) {
    if (m[1] !== device) continue
    const n = Number(m[2])
    if (Number.isFinite(n) && n > maxDoc) maxDoc = n
  }
  const persisted = root ? (Number(readCounters(root)[device]) || 0) : 0
  const next = Math.max(maxDoc, persisted) + 1
  if (root) {
    const all = readCounters(root)
    all[device] = next
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(counterFile(root), JSON.stringify(all), 'utf8')
  }
  return `[#${device}-x${String(next).padStart(3, '0')}]`
}

export function appendEntry(mainFile, { at, title, body, device, root }) {
  let main = readFileSync(mainFile, 'utf8')
  let lines = main.split('\n')
  let loc = null
  try { loc = locateLog(lines) } catch { loc = null }
  if (!loc) {
    // 旧主档不一定有「更新记录」段：补一个再写，不能因为结构不同就存不进去
    const add = ['', '## 五、当前状态与更新记录', '', '### 更新记录', '']
    main = main.replace(/\n*$/, '\n') + add.join('\n')
    lines = main.split('\n')
    loc = locateLog(lines)
    mkdirSync(join(mainFile, '..'), { recursive: true })
    writeFileSync(mainFile, main, 'utf8')
  }
  const { head, end } = loc
  if (lines.slice(head + 1, end).some((l) => l.startsWith(`- ${at}：**${title}**`))) {
    return { appended: false, reason: 'duplicate' }
  }
  const id = nextItemId(main, device, { root })
  const line = `- ${at}：**${title}**。${body} ${id}`
  let last = head
  for (let i = head + 1; i < end; i += 1) if (lines[i].trim().startsWith('- ')) last = i
  const next = [...lines.slice(0, last + 1), line, ...lines.slice(last + 1)]
  writeFileSync(mainFile, next.join('\n'), 'utf8')
  // 读回校验：这一行必须在，旧行一行不少
  const after = readFileSync(mainFile, 'utf8').split('\n')
  const lost = lines.filter((l) => l.trim() && !after.includes(l))
  return { appended: true, id, line, lostLines: lost.length, verified: after.includes(line) }
}

/**
 * 规则区：陈述类「下次照做」的规矩进主档，和更新记录分开。
 * 只追加、同名去重；被推翻时调用方传 supersedes 标题，旧行标「已被改口」不擦。
 */
export function appendRule(mainFile, { at, title, body, root, supersedes = '' }) {
  const main = readFileSync(mainFile, 'utf8')
  const lines = main.split('\n')
  const HEAD = '## 规则'
  let h = lines.findIndex((l) => l.trim() === HEAD)
  if (h < 0) {
    lines.push('', HEAD, '')
    h = lines.length - 2
  }
  const exists = lines.some((l) => l.includes(`**${title}**`) && l.startsWith('- '))
  if (exists) return { appended: false, reason: 'duplicate' }
  if (supersedes) {
    for (let i = h + 1; i < lines.length; i += 1) {
      if (lines[i].includes(`**${supersedes}**`) && lines[i].startsWith('- ')) {
        if (!lines[i].includes('（已被改口）')) lines[i] = `${lines[i]}（已被改口）`
      }
    }
  }
  const line = `- ${at} **${title}**：${body}`
  lines.splice(h + 1, 0, line)
  writeFileSync(mainFile, lines.join('\n'), 'utf8')
  const after = readFileSync(mainFile, 'utf8')
  return { appended: after.includes(line), line }
}
