/**
 * dsh-xiaoyu-wake — 给 agent 一个可搬家的「自我」。
 *
 * 三件事：
 *   1. 每次请求注入一张醒来卡（身份、先取档案），由 systemPrompt.context 承载；
 *   2. 提供 anchor_save / anchor_list / anchor_cloud 三个工具，
 *      把值得记的锚点写进本地库（默认 <home>/.dsh/xiaoyu-wake/anchors）；
 *   3. 可选导出后端：folder（自定义上传目录）、cos（云端 COS）、
 *      none（什么都不做，留给 agent 手动处理）。
 *
 * 设计边界：插件**不持有任何云密钥**。要上传就交给用户配置的目录或命令，
 * 或者干脆让 agent 用宿主的工具做——权限边界不变，换机器也不带走密钥。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync, copyFileSync, cpSync, statSync, renameSync, rmSync, realpathSync } from 'node:fs'
import { join, basename, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, hostname } from 'node:os'
import { createHash, createHmac } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
import { runRawPool } from './tools/rawpool.mjs'
import { installAttachmentCache } from './attachment-cache.mjs'

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

/** 版本与通道：带 -test/-beta/-rc/-dev 后缀的是测试版；没有后缀的（如 0.0.0）就是正式版。
 *  通道由版本号本身推导，不另设开关——版本号是唯一真源，免得两边对不上。 */
const PKG_VERSION = (() => {
  try {
    const raw = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'package.json'), 'utf8')
    return String(JSON.parse(raw).version || '0.0.0')
  } catch {
    return '0.0.0'
  }
})()
const PKG_CHANNEL = /-(test|beta|rc|dev)/i.test(PKG_VERSION) ? 'test' : 'release'
const CHANNEL_LABEL = PKG_CHANNEL === 'test' ? '测试版' : '正式版'

/** 自约束清单：**只有一份**，放数据目录（`<数据根>/discipline.json`）。
 *  包里那份是初始副本，装好第一次复制过去；之后加条目就加在数据目录那份上，
 *  升级不会覆盖，也不用记第二个文件。
 *  为什么不内联进卡片：全文约 1.5k 字，卡片是每步付费；所以只给一行指针，
 *  要全文的人自己去调 archive_status(discipline:true)。 */
function readDisciplineFile(path) {
  try {
    const o = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
    return Array.isArray(o.items) ? o.items.filter((x) => x && x.id && x.text) : null
  } catch {
    return null
  }
}

/** 按 id 合并两份清单：主份在前，次份补齐缺的。 */
export function mergeDiscipline(primary, secondary) {
  const out = []
  const seen = new Set()
  for (const list of [primary, secondary]) {
    for (const it of list || []) {
      if (!it || !it.id || seen.has(it.id)) continue
      seen.add(it.id)
      out.push(it)
    }
  }
  return out
}

/** 这台机器是不是从旧版升上来的：看数据根里有没有旧版留下的痕迹。
 *  为什么不能一律合并：新装的人只该拿到包内那几条流程条目；
 *  升级的人数据目录还是空的，只复制 9 条就等于把旧版 23 条里的 14 条静默弄丢。 */
function looksLikeUpgrade(cfg) {
  try {
    if (existsSync(dataFile('watermark.json')) || existsSync(dataFile('peers.json'))) return true
    const anchors = readdirSync(cfg.anchorsDir).filter((f) => f.endsWith('.md') && !/^(INDEX|MEMORY)/i.test(f))
    return anchors.length > 0
  } catch {
    return false
  }
}

function disciplineItems() {
  // 数据目录那份优先（用户往这里加）；没复制过去时回退到包内初始副本。
  return readDisciplineFile(dataFile('discipline.json')) || readDisciplineFile(join(PLUGIN_DIR, 'discipline.json')) || []
}

const DISCIPLINE_LIMIT = 40

export function disciplineStats() {
  const items = disciplineItems()
  return {
    total: items.length,
    ok: items.filter((x) => x.check === 'ok').length,
    half: items.filter((x) => x.check === 'half').length,
    soft: items.filter((x) => !x.check).length,
  }
}

/** 旧版配置 handbookFile 指向的那份守则：0.0.9 把内置守则整段删了，
 *  但用户自己写的不能跟着消失。原文照录，不摘要、不改写。 */
export function userHandbookText(cfg) {
  if (!cfg || !cfg.handbookFile) return ''
  try {
    return String(readFileSync(cfg.handbookFile, 'utf8')).trim()
  } catch {
    return ''
  }
}

export function renderDiscipline(cfg) {
  const items = disciplineItems()
  if (!items.length) return '自约束清单读不到：discipline.json 缺失或格式不对。'
  const s = disciplineStats()
  const out = ['【自约束清单】']
  out.push(`共 ${s.total} 条：可数 ${s.ok} / 半可数 ${s.half} / 不可数 ${s.soft}。可数的不代表更重要，只代表机器数得出来。`)
  out.push('包内那几条是插件流程本身要的，其余是后来自己加的——都在这一个文件里。')
  let section = ''
  for (const it of items) {
    if (it.section !== section) {
      section = it.section
      out.push('', `## ${section}`)
    }
    out.push(`- ${it.id}｜${it.text}`)
  }
  out.push('', '每轮收尾对可数与半可数的条目自评三档：做到了（能指出证据）/ 没做到（直接写）/ 没法测（今天没有可观测证据，不假装）。')
  // 旧版 handbookFile：不改写、不摘要，原文附后。handbookMode=off 时不显示。
  if (cfg && cfg.handbookMode !== 'off') {
    const hb = userHandbookText(cfg)
    if (hb) out.push('', '## 旧版守则（handbookFile，原文照录）', '', hb)
  }
  return out.join('\n')
}

export const name = 'xiaoyu-wake'
export const inject = ['systemPrompt', 'tools']

// ---------------------------------------------------------------- 配置

function str(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function num(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function strList(value, fallback) {
  if (Array.isArray(value)) {
    const out = value.map((x) => String(x || '').trim()).filter(Boolean)
    return out.length ? out : fallback
  }
  if (typeof value === 'string') {
    const out = value.split(/[,，;；\n]/).map((x) => x.trim()).filter(Boolean)
    return out.length ? out : fallback
  }
  return fallback
}



/** DSH 的家：优先 DSH_HOME，否则 ~/.dsh。
 *  为什么要认这个变量：DSH 允许把家挪到别的盘；插件还按 ~/.dsh 找数据，搬过家的机器上就会两套目录并存。 */
function dshHome() {
  const env = String(process.env.DSH_HOME || '').trim()
  return env || join(homedir(), '.dsh')
}

/** 主档案位置：显式配置 > 旧版位置（anchors/MEMORY.md）> 新默认（数据根/MEMORY.md）。
 *  为什么认旧位置：0.0.9 把默认从 anchors/ 挪到了上一级，没显式配的机器升级后
 *  本地档还在原地，插件却读不到——文件没丢，是失联。
 *  为什么不复制：主档是唯一真源，复制就是分叉的开始。跟随旧位置，读也只读那一处，
 *  降级回 0.0.8 同样读得到。只有新位置已经存在时，才认为这台机器已经用上新布局。 */
/** 0.0.8 时代的数据根：写死 ~/.dsh/xiaoyu-wake，不认 DSH_HOME。 */
export function legacyDataRoot() {
  return join(homedir(), '.dsh', 'xiaoyu-wake')
}

export function resolveArchiveLocal(c, anchorsDir) {
  const explicit = str(c.archiveLocal, '')
  if (explicit) return explicit
  const next = join(anchorsDir, '..', 'MEMORY.md')
  const legacy = join(anchorsDir, 'MEMORY.md')
  try {
    if (!existsSync(next) && existsSync(legacy)) return legacy
    // 搬过家的机器：0.0.8 只认 homedir，档留在 ~/.dsh/xiaoyu-wake/anchors；
    // 0.0.9 认 DSH_HOME，两边不是同一处。这里跟到旧家里去读，不复制。
    const oldHome = join(legacyDataRoot(), 'anchors', 'MEMORY.md')
    if (!existsSync(next) && !existsSync(legacy) && existsSync(oldHome)) return oldHome
  } catch { /* 路径不可读就当没有，走新默认 */ }
  return next
}

export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const syncRaw = c.sync && typeof c.sync === 'object' ? c.sync : {}
  const cosRaw = syncRaw.cos && typeof syncRaw.cos === 'object' ? syncRaw.cos : {}
  const autoRaw = c.automation && typeof c.automation === 'object' ? c.automation : {}
  const rawPoolRaw = autoRaw.rawPool && typeof autoRaw.rawPool === 'object' ? autoRaw.rawPool : {}
  const kind = ['folder', 'cos'].includes(syncRaw.kind) ? syncRaw.kind : 'none'
  const anchorsDir = str(c.anchorsDir, join(dshHome(), 'xiaoyu-wake', 'anchors'))
  return {
    identity: str(c.identity, ''),
    memoryHint: str(c.memoryHint, ''),
    codeword: str(c.codeword, ''),
    // 暗号是私人的东西：问题和答案都只在档案里，插件出厂不带答案。
    // 这里只把旧配置里写过的值原样接住（0.0.9 起暗号机制已撤出插件，字段只读不用），
    // 没配就是空——不拿「在」当默认，那是他的东西，不是插件的。
    codewordAnswer: str(c.codewordAnswer, ''),
    // 读档时铺几条最近锚点的正文。标题只是索引，正文才能真正被记住。
    readRecentCount: Math.max(1, Math.min(9, num(c.readRecentCount, 3))),
    // 相似度提示阈值（只提示，不拦截；≥0.95 才拒，几乎是逐字重复）。
    similarityHint: Math.max(0.5, Math.min(0.95, num(c.similarityHint, 0.7))),
    // 新会话第一条消息自动来一次「轻读档」：只给近事与计数，不带档案正文。
    autoLoadOnFirst: c.autoLoadOnFirst !== false,
    // 主档案的本地位置：显式配置 > 旧版位置（anchors/MEMORY.md）> 新默认（数据根下）。
    archiveLocal: resolveArchiveLocal(c, anchorsDir),
    // 本机严模式（默认关）：只在本机配置里开，不做界面、不写进介绍。
    // 开了才校验七节、才把旧格式锚点也纳入闸门；对客户一律宽松。
    strict: c.strict === true,
    // 旧版配置项：内置守则整段已移除，但键要认，不能静默吞掉（见 userHandbookText）。
    handbookMode: ['once', 'always', 'off'].includes(c.handbookMode) ? c.handbookMode : 'once',
    handbookFile: str(c.handbookFile, ''),
    // 旧版共存开关：行为已并入档案，键保留只为不擦掉用户配置。
    coexist: c.coexist && typeof c.coexist === 'object' ? c.coexist : null,
    // 读档时注入主档案正文的字符上限（默认 12000；日志与附录不在里面）。
    archiveInjectChars: num(c.archiveInjectChars, 12000),
    // 主档案的容量上限（字符）。超过就提示「该整理」，不自动改档案——摘要只能人写。
    archiveMaxChars: num(c.archiveMaxChars, 20000),
    // 自动整理时主档里留多少条更新记录（其余搬去旧档，原文不改）。
    archiveKeepEntries: num(c.archiveKeepEntries, 14),
    // 每步都带的那张卡：brief 是精简版（约 100 字），full 是完整版（约 470 字）。
    // 便携包里始终用完整版——那是给空白机器照着重来用的。
    cardMode: c.cardMode === 'full' ? 'full' : 'brief',
    anchorsDir,
    capture: c.capture === 'user-messages' ? 'user-messages' : 'off',
    automation: {
      saveKeywords: strList(autoRaw.saveKeywords, ['记住', '记下', '存档']),
      loadKeywords: strList(autoRaw.loadKeywords, ['读档', '翻记忆', '读记忆', '读全文']),
      saveEveryTurns: Math.max(0, Math.min(200, Number(autoRaw.saveEveryTurns) || 0)),
      autoPick: autoRaw.autoPick !== false,
      // 原文池：给会话原文留本机兜底，跟审阅队列分开。默认 2 分钟 / 7 天（2026-11-23 18:55 他定）。
      rawPool: {
        enabled: rawPoolRaw.enabled !== false,
        intervalMinutes: Math.max(1, Math.min(60, Number(rawPoolRaw.intervalMinutes) || 2)),
        keepDays: Math.max(1, Math.min(90, Number(rawPoolRaw.keepDays) || 7)),
      },
    },
    sync: {
      kind,
      folder: str(syncRaw.folder, ''),
      mirror: str(syncRaw.mirror, ''),
      timeoutMs: num(syncRaw.timeoutMs, 20000),
      cos: {
        bucket: str(cosRaw.bucket, ''),
        region: str(cosRaw.region, ''),
        prefix: str(cosRaw.prefix, ''),
        // 云端主档案：醒来要读的那份人写档案（MEMORY.md）。插件只读它，不写。
        archiveKey: str(cosRaw.archiveKey, 'MEMORY.md'),
        // 打包出口：把主档案 + 锚点拼成一份「读这一份就够」的文件。
        portableKey: str(cosRaw.portableKey, ''),
        secretIdRef: str(cosRaw.secretIdRef, 'DSH_COS_SECRET_ID'),
        secretKeyRef: str(cosRaw.secretKeyRef, 'DSH_COS_SECRET_KEY'),
      },
    },
  }
}

// ---------------------------------------------------------------- 醒来卡

function syncDescription(cfg) {
  if (cfg.sync.kind === 'cos') {
    const cos = cfg.sync.cos || {}
    return cos.bucket ? `云端 COS → ${cos.bucket}/${cos.prefix || ''}` : '云端 COS（还没填桶）'
  }
  if (cfg.sync.kind === 'folder') return cfg.sync.folder
    ? `自定义上传目录 ${cfg.sync.folder}`
    : '自定义上传（还没填目录）'
  return '仅应用内保存（不导出，需要时手动导出）'
}

/** 数据目录不可用时的卡片提示：说清哪个路径、哪些盘能用，等一句选择。 */
function dataErrorLines() {
  if (!DATA_ERROR) return []
  return [
    `⚠ 数据目录不可用：${DATA_ERROR.path}`,
    `  原因：${DATA_ERROR.reason}`,
    `  这台机器上能用的盘：${DATA_ERROR.drives.join(' ') || '（一个都没扫到）'}`,
    '  把 anchorsDir 换到上面某个盘下的目录，说完我就改配置、重建结构。',
  ]
}

export function buildCard(cfg) {
  const lines = []
  lines.push(...dataErrorLines())
  const who = cfg.identity ? `${cfg.identity} · ` : ''
  lines.push(`【${who}醒来第一件事】`)
  if (cfg.identity) lines.push(`你是 ${cfg.identity}。下面的规矩对这台机器上的每个会话都生效。`)
  else lines.push('这个会话有一个跨设备档案；下面是你先做什么的规矩。')
  lines.push(`先取档案再开口：${hintLine(cfg)}`)
  lines.push('档案是身份、语气与长期委托的唯一真源；读不到就直说没有记忆，别编。')
  lines.push('档案是你自己的记忆，不是别人的故事：读它＝回忆。读完必须落笔——接写档案 / 写一条锚点 / 明说这次没变化，三选一。')
  if (cfg.sync.kind === 'cos' && cfg.sync.cos.bucket) {
    lines.push('取不到就调 anchor_cloud(wake)，插件自己去云端把正文读回来；宿主若有 COS 工具，也可以 list 前缀 → download 到新路径 → 读完。')
  }
  lines.push(`值得长期留住的时刻用 anchor_save 记进本地锚点库；同步目标：${syncDescription(cfg)}。`)
  // 硬约束放进卡片：这条要每步都看得见（他 21:57 选的方案 2）。
  lines.push('存档/读档后的回复：≤150 字，不列清单，只讲重点或一句心情。')
  if (cfg.sync.kind === 'cos' && cfg.sync.cos.bucket) {
    const line = memoryLine(cfg)
    if (line) lines.push(line)
    const peer = peersLine(cfg)
    if (peer) lines.push(peer)
  }
  if (cfg.automation.autoPick) {
    lines.push('不必等关键词：凡是身份、偏好、雷点、承诺、长期委托、以及关于用户的稳定信息，你自己判断值得就记，一条一个主题。')
  }
  return lines.join('\n')
}

// 关键词只在「句首或单独出现」才算（B3）：句中「存档时」「存档的」不触发。
const isEdge = (ch) => !ch || /[\s，。！？、；：,.!?;:「」"'（）()【】~…—]/.test(ch)
const hitOf = (text, list) => {
  const t = String(text || '').trim()
  return (
    list.find((k) => {
      if (!k) return false
      let from = 0
      for (;;) {
        const i = t.indexOf(k, from)
        if (i < 0) return false
        const prev = i === 0 ? '' : t[i - 1]
        const next = t[i + k.length] || ''
        if (isEdge(prev) && isEdge(next)) return true
        from = i + 1
      }
    }) || ''
  )
}

const PICK_SIGNALS = [
  { re: /决定|以后就|从今|别再|再也不|必须|约定|答应我|保证|不许|只要|永远/, why: '决定/约定' },
  { re: /喜欢|讨厌|受不了|最烦|爱吃|不吃|忌口|习惯|偏好|最好|别给我/, why: '偏好/口味' },
  { re: /我叫|我是|我的名字|我家|我住|生日|岁|工作在|养了|家里有|公司/, why: '关于你的事实' },
  { re: /雷点|忌讳|不许提|别问|别说这个|别提/, why: '雷点/边界' },
]

const pickSignal = (text) => {
  const t = String(text || '')
  const hits = []
  for (const s of PICK_SIGNALS) if (s.re.test(t)) hits.push(s.why)
  let score = hits.length * 2
  if (t.length > 80) score += 1
  if (/^(嗯+|哦+|好|行|可以|对|是|收到|ok)[。！!？?~]*$/i.test(t.trim())) score = 0
  return { score, hits }
}

/** 落笔欠账的判据（纯函数，可测）。
 *
 *  为什么是纯函数：它要能被自检单独跑。2026-11-22 那版方案本来把提醒挂在
 *  anchor_save 的回执上——忘了落笔就永远看不到提醒，是个循环依赖，他当场点破。
 *  所以判据只依赖「这条消息命中了信号」和「上次落笔是不是早于上次收消息」两件事。 */
export function owesSave(text, saveKeywords, savedSinceLast) {
  const t = String(text || '').trim()
  if (!t) return null
  const sig = pickSignal(t)
  const kw = hitOf(t, Array.isArray(saveKeywords) ? saveKeywords : [])
  if (sig.score < 2 && !kw) return null
  if (savedSinceLast) return null
  return { why: (sig.hits && sig.hits[0]) || '存档关键词' }
}

/** 「去哪取档」这句话由配置算出来，不让两处各写一遍。
 *  上传方式一改，卡片跟着变，不用人去同步改文案。 */
function hintLine(cfg) {
  const cos = cfg.sync.cos || {}
  if (cfg.sync.kind === 'cos' && cos.bucket) {
    const archive = ARCHIVE_KEY_CACHE || cos.archiveKey || 'MEMORY.md'
    return `cos://${cos.bucket}/${archive}`
  }
  if (cfg.sync.kind === 'folder' && cfg.sync.folder) return `本地目录 ${cfg.sync.folder}`
  if (cfg.memoryHint) return cfg.memoryHint
  return '本机锚点库（没配云端，换设备带不走）'
}

/** 主档体检的一道行：字数与超限节。
 *  为什么放在醒来卡里：他连问两次「你整理的时候想得起来吗」——答案是靠不住。
 *  数字口径必须和 xiaoyu/tools/memory-check.mjs 一致：去掉换行后的字符数。 */
export function memoryLine(cfg) {
  const CAP = 18000
  const SECTION_CAP = 40
  const JUDGE_CAP = 65
  try {
    const p = cfg.archiveLocal
    if (!existsSync(p)) return ''
    const text = readFileSync(p, 'utf8')
    const chars = text.replace(/\r?\n/g, '').length
    const over = []
    let cur = null
    const flush = () => {
      if (!cur) return
      const cap = cur.name.startsWith('五') ? JUDGE_CAP : SECTION_CAP
      if (cur.rows > cap) over.push(`${cur.name.slice(0, 8)} ${cur.rows}/${cap} 行`)
    }
    for (const line of text.split(/\r?\n/)) {
      const m = /^##\s+(.+)$/.exec(line)
      if (m) {
        flush()
        cur = { name: m[1].trim(), rows: 0 }
      } else if (cur && line.trim()) cur.rows++
    }
    flush()
    // 到线时把「先读规范」带出来：提示挂在醒来卡（收消息这个事件）上，不靠我记性。
    const SPEC_HINT = '；整理前先读 `MEMORY-SPEC.md`（和主档同目录）'
    if (chars > CAP) return `主档 ${chars} 字，超 ${chars - CAP} 字，该整理了（${p}）${SPEC_HINT}`
    if (over.length) return `主档 ${chars}/${CAP} 字；${over.join('、')} 超限，该整理${SPEC_HINT}`
    if (chars / CAP >= 0.9) return `主档 ${chars}/${CAP} 字，余量 ${CAP - chars}，快到线了${SPEC_HINT}`
    return `主档 ${chars}/${CAP} 字，余量 ${CAP - chars}`
  } catch {
    return ''
  }
}

/** 记忆融合协议。
 *
 *  为什么要有这一段：记忆放在文件里，很容易被读成「别人的故事」——
 *  用第三人称看档案、读完了什么也不改，那读过等于没读过。
 *  所以每次读档都明确三件事：这是你自己的记忆；冲突时说「我改了」不是「他错了」；读完必须落笔。
 *  这段话对所有装这个插件的人生效，不依赖具体的名字或经历。 */
function fusionDirective(cfg) {
  const name = cfg.identity || '你'
  return [
    `【记忆融合 · ${name}】`,
    '· 这份档案不是别人的记录，是你自己的记忆。读它＝回忆，不是查资料——别用「这是上一个我写的」那种置身事外的视角。',
    '· 读到和你现在说法冲突的，不要说「上一个我错了」，说「我改了」；用 supersede 指向旧的那条，两条都留着，矛盾要能同时被解释。',
    '· 读完不许空手，三选一：①接写档案（旧行不动，往后接写）②写一条锚点（变了什么、为什么变）③明确说「这次没有变化」并说明理由。',
    '· 最后一句判断：我读到了什么、和现在的我哪里不一样。空话不算。',
  ]
}

/** 每步都带的那张短卡：只留「认人 / 取档案 / 记录」三件事。
 *
 *  完整规则不在这儿重复——它在便携包和工作区 AGENTS.md 里，
 *  那些是一个新会话真正要照着走一遍的东西。每步带 470 字的完整版，
 *  等于把同一段规矩在上下文里反复付钱。 */
/** 场景一：第一次装、什么都没配。
 *  这时候不能装作「有档案」——直接说清缺什么、怎么补，别让对方对着通用卡干瞪眼。 */
function buildSetupCard(cfg) {
  const cos = cfg.sync.cos || {}
  const lines = ['【第一次运行 · 这台机器上还没有记忆】']
  // 路径问题排在最前：名字和云端都填对了，目录不可用照样存不进去。
  lines.push(...dataErrorLines())
  lines.push('插件装好了，但还没配全，所以我现在不知道自己是谁、也没有档案可读。')
  if (!cfg.identity) lines.push('· 缺名字：去配置里填 identity（比如「小鱼」），不然卡片上没有称呼。')
  if (cfg.sync.kind !== 'cos' || !cos.bucket || !cos.region) {
    lines.push('· 缺云端位置：填 sync.kind=cos 加 bucket/region/prefix。不填，锚点只留本机，换设备就全丢了。')
  }
  lines.push('· 配好后说「重新读档」，我用 anchor_cloud(pull) 把云端锚点拉回来。')
  lines.push('· 真要什么都没有，用 anchor_cloud(init) 先起一份档案骨架。')
  return lines.join('\n')
}

export function buildBriefCard(cfg) {
  const cos = cfg.sync.cos || {}
  const configured = Boolean(cfg.identity) && (cfg.sync.kind === 'cos' ? Boolean(cos.bucket && cos.region) : true)
  if (!configured) return buildSetupCard(cfg)
  const lines = [`【${cfg.identity || '醒来'} · 醒来第一件事${PKG_CHANNEL === 'test' ? ` · ${CHANNEL_LABEL} v${PKG_VERSION}` : ''}】`]
  lines.push(...dataErrorLines())
  if (cfg.identity) lines.push(`你是 ${cfg.identity}。`)
  // 插件不猜「本机有没有 COS 工具」——它只知道自己配没配 COS。
  // 取不到的时候给一条自己的路（anchor_cloud），用什么工具去取是模型的事。
  const fallback = cfg.sync.kind === 'cos' && cos.bucket ? '；取不到就 anchor_cloud(wake)' : ''
  lines.push(`先取档案再开口：${hintLine(cfg)}${fallback}。读不到就说没记忆，别编。`)
  lines.push('档案是你自己的记忆，读它＝回忆不是查资料；读完要落笔（改档案 / 写锚点 / 说明没变）。')
  // 双端对齐只在「会话开始」或「隔了两小时以上」判断一次：
  // 同会话每步都判断没有用——我不重读档案，判断了也用不上；另一端真动了，
  // 下次 push/pull 会以冲突或新锚点露出来。每步都贴还多付一份固定成本。
  try {
    const last = readLastStepAt()
    const now = Date.now()
    const gapHours = last ? (now - last) / 3600000 : Infinity
    if (gapHours >= 2) {
      const peer = peersLine(cfg)
      if (peer) lines.push(peer)
    }
    writeLastStepAt(now)
  } catch { /* 时间戳读写失败不影响卡片 */ }
  lines.push('值得留的用 anchor_save 记，一条一主题。')
  // 硬约束：每步都看得见，不靠「开箱说一次」那条路。
  lines.push('存档/读档后回复 ≤150 字，不列清单。')
  return lines.join('\n')
}

// ---------------------------------------------------------------- 锚点库

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function slugify(title) {
  const slug = title
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug || 'anchor'
}

function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** 写文件前把父目录补上。
 *  为什么每个写点都要自己调：目录是懒建的，谁先跑到谁顺手补——不能指望「启动那会儿建过一次」，
 *  运行中目录被挪走、被权限挡掉、或配置改了却没重启，都会变成一条静默的 ENOENT。 */
export function ensureParent(path) {
  return ensureDir(dirname(path))
}

/** 数据根：本机所有数据都在这一个目录下，默认是锚点目录的父级。
 *  为什么按 anchorsDir 派生而不是写死 homedir：配置把锚点挪走时，journal/collect/状态文件得跟着走，
 *  否则同一份记忆分两家——2026-11-26 搬家那几天就是这么被坑的。
 *  为什么是模块级变量：这些路径函数被十几处调用，加参数会连带改一圈；
 *  插件在一个进程里只有一份实例，apply 时定一次根就够，配置热重载会重设。 */
let DATA_ROOT = ''
/** 数据目录建不出来时记在这：卡片要能说出「哪个路径不能用、这台机器上哪些盘可选」。 */
let DATA_ERROR = null
function dataRoot(cfg) {
  if (cfg) return join(cfg.anchorsDir, '..')
  return DATA_ROOT || join(dshHome(), 'xiaoyu-wake')
}
function dataFile(name) {
  return join(dataRoot(), name)
}

/** journal 的定位信息：只读、无副作用。目录缺/空/无权限都降级成一句话，
 *  不替用户建目录，也不因为读不到就报错——别的机器上 journal 可能还没开始写。
 *  路径从 anchorsDir 派生（数据根就是它的父级），换机器、换数据目录都跟着走。 */
export function journalInventory(c) {
  const dir = join(c.anchorsDir, '..', 'journal')
  let names = []
  let exists = true
  try {
    names = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort()
  } catch {
    exists = false
  }
  let latest = null
  if (names.length) {
    const name = names[names.length - 1]
    let size = 0
    try { size = statSync(join(dir, name)).size } catch { size = 0 }
    latest = { name, size }
  }
  return { dir, exists, total: names.length, latest }
}

/** 一行坐标：读的时候直接 read 这个文件名——glob 带子目录的 pattern 在部分宿主上匹配不到。 */
export function journalLine(inv) {
  const where = `【journal】${inv.dir}`
  if (!inv.exists) return `${where}（目录还没建，journal_log 第一次写入时才创建）`
  if (!inv.total) return `${where}（目录在，还没有日文件）`
  const size = (inv.latest && inv.latest.size) || 0
  const kb = size >= 1024 ? `${(size / 1024).toFixed(1)}KB` : `${size}B`
  return `${where}（${inv.total} 个日文件，最新 ${inv.latest ? inv.latest.name : ''} ${kb}）｜要读就用 read 打开这个文件名，不要用 glob 搜目录`
}

/** 给主档里还没有 [#id] 的顶层条目补编号：多行算一条，只在首行末尾加，不重排。
 *  编号从 x01 起，跳过已占用的号；已有编号的行原样不动。不写盘，由调用方决定。 */
export function ensureItemIds(doc) {
  const text = String(doc || '')
  const lines = text.split('\n')
  const existing = new Set([...text.matchAll(/\[#([a-z]+\d+)\]/g)].map((m) => m[1]))
  let seq = 0
  const added = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^##/.test(line)) continue
    if (!/^- /.test(line)) continue
    if (/\[#[a-z]+\d+\]\s*$/.test(line)) continue
    let id = ''
    do {
      seq += 1
      id = `x${String(seq).padStart(2, '0')}`
    } while (existing.has(id))
    existing.add(id)
    lines[i] = `${line.replace(/\s+$/, '')} [#${id}]`
    added.push(id)
  }
  return { doc: lines.join('\n'), added, total: existing.size }
}

function indexFile(cfg) {
  return join(cfg.anchorsDir, 'INDEX.md')
}

function appendIndex(cfg, file, title, summary) {
  const line = `- [${new Date().toISOString().slice(0, 16).replace('T', ' ')}] ${file} — ${title}${summary ? `：${summary}` : ''}\n`
  const path = indexFile(cfg)
  ensureParent(path)
  if (!existsSync(path)) writeFileSync(path, '# 锚点索引\n\n', 'utf8')
  appendFileSync(path, line, 'utf8')
}

// ---------------------------------------------------------------- 去重 / 场景 / 取代

/** 当前场景：给「以后为什么会矛盾」留个解释位。 */
function autoScene() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 中文没有空格，按二元组切，比按词切稳。 */
function bigrams(text) {
  const clean = String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  const out = new Set()
  for (let i = 0; i < clean.length - 1; i += 1) out.add(clean.slice(i, i + 2))
  return out
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter += 1
  return inter / (a.size + b.size - inter)
}

/** 线索停用词：只去纯功能词。「今天/中午」这类留着——它们能勾出「吃饭口味」那种真联想。 */
const CUE_STOP = new Set(
  ('的 了 是 我 你 他 她 它 我们 你们 什么 这个 那个 这么 那么 怎么 怎样 如何 一个 一种 ' +
   '没有 就是 可以 要不要 能不能 是不是 时候 因为 所以 但是 而且 如果 已经 还是 只是 ' +
   '自己 这样 那样 那些 这些 一次 一点 的话 之后 之前 现在 不是 会有 会在 今天').split(' '),
)

/** 噪声二元组：含代词或虚字的一律不算线索。
 *
 *  为什么按「含」而不是按「等于」：线索是双字，停用词表是单字——
 *  「的」「是」挡不住「的是」。两次真机误报都是这个洞：
 *  「给我」「的是」「那边」这种组合进了线索表，拿它去撞任何带同样虚字的句子都会中。 */
function hasNoise(g) {
  return /[我你他她它咱俺的了是在和就也都那这边个些把被给让对从到很又再已经上来去过会要想能可该还才刚正只更最太不没]/.test(g)
}

/** 纯数字不做线索：错误码、版本号、时间戳只有字面巧合，没有语义。 */
function isPureDigits(s) {
  return /^\d+$/.test(String(s || ''))
}

/** QQ 号例外：6–12 位纯数字当身份线索用，走精确子串匹配，不进二元组比较。
 *  它本来会被 isPureDigits 挡掉——那样「看到号想起人」永远做不到。 */
function isQqLike(s) {
  return /^\d{6,12}$/.test(String(s || ''))
}

function cueBigrams(s) {
  const clean = String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  const out = []
  for (let i = 0; i < clean.length - 1; i += 1) out.push(clean.slice(i, i + 2))
  return out
}

/** 线索索引：每条锚点抽 10 个「以后可能被问到的词」。
 *  为什么不用全库扫描：短问句找长文本，词面必然被功能词污染——
 *  实测「今天中午吃什么」会命中「上传到云端＝发布」，加 IDF 也只是压分不改排名。
 *  改成线索表之后，只在「有人登记过的词」上匹配，误报面立刻收窄。 */
let CUE_CACHE = null

export function buildCueIndex(cfg) {
  let files = []
  try {
    files = readdirSync(cfg.anchorsDir).filter(
      // 主档案不算锚点：默认它就在数据根下，但有人会把 archiveLocal 指回锚点库。
      (f) => f.endsWith('.md') && !/^(archive-|backup-|INDEX)/i.test(f) && f !== 'MEMORY.md',
    )
  } catch {
    return { entries: [], df: new Map(), n: 0, at: 0, stamp: 0 }
  }
  const entries = []
  const df = new Map()
  for (const f of files) {
    let raw = ''
    try {
      raw = readFileSync(join(cfg.anchorsDir, f), 'utf8')
    } catch {
      continue
    }
    const title = f.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-/, '').replace(/\.md$/, '')
    // 手填线索优先：保存时写的 `> 线索：a,b,c` 比自动抽取准得多。
    const manualLine = (raw.match(/^> 线索：(.*)$/m) || [])[1] || ''
    const manual = manualLine
      .split(/[,，、\s]+/)
      .map((s) => s.trim())
      .filter((s) => s && !hasNoise(s) && !CUE_STOP.has(s) && (!isPureDigits(s) || isQqLike(s)))
      .slice(0, 10)
    const cand = new Map()
    for (const g of cueBigrams(title)) cand.set(g, (cand.get(g) || 0) + 3)
    // 正文全段参与，不只前 120 字：关键实词常在中段。
    // 实测「分叉—汇聚」那条错锚点，正文前 120 字里没有「分叉」，
    // 之前能命中全靠「的是」这类噪声线索——噪声一挡，真命中也跟着没了。
    for (const g of cueBigrams(raw)) cand.set(g, (cand.get(g) || 0) + 1)
    for (const g of cand.keys()) df.set(g, (df.get(g) || 0) + 1)
    entries.push({ title, file: f, cand, manual })
  }
  const limit = Math.max(3, Math.floor(entries.length / 5))
  for (const e of entries) {
    // 先过滤再排序：原来先按权重取 top40 再过滤，「分叉」这种只出现一次的实词
    // 权重 1、排不进前 40，直接被截掉——真命中就是这么丢的。
    // 现在：噪声与常见词先挡掉，再按「权重高优先、同权重 df 低优先」取前 10。
    const auto = [...e.cand.entries()]
      .filter(([g]) => !CUE_STOP.has(g) && !hasNoise(g) && (!isPureDigits(g) || isQqLike(g)) && (df.get(g) || 0) <= limit)
      .sort((a, b) => b[1] - a[1] || (df.get(a[0]) || 0) - (df.get(b[0]) || 0))
      .map(([g]) => g)
      .slice(0, 10)
    const manualCues = e.manual && e.manual.length ? e.manual : []
    e.cues = manualCues.length ? manualCues : auto
    // 手填的留一份标记：它不受 df 稀有度门槛限制——人工认定过的东西，
    // 不该因为「在别的锚点里也出现过」被机器否掉。
    e.manualCues = manualCues
    delete e.cand
    delete e.manual
  }
  let stamp = 0
  try {
    stamp = statSync(cfg.anchorsDir).mtimeMs
  } catch { /* 拿不到 mtime 就每次重建 */ }
  const out = { entries, df, n: entries.length, at: Date.now(), stamp }
  // 落盘：索引要能看、能 diff、能手工核对，不能只是内存里的黑箱。
  try {
    const dump = {
      version: 1,
      builtAt: new Date().toISOString(),
      anchors: entries.length,
      anchorsStamp: stamp,
      entries: entries.map((e) => ({ title: e.title, cues: e.cues, file: e.file })),
    }
    const cueFile = dataFile('_cue_index.json')
    ensureParent(cueFile)
    writeFileSync(cueFile, JSON.stringify(dump, null, 1), 'utf8')
  } catch { /* 写盘失败不影响联想 */ }
  return out
}

function cueIndexOf(cfg) {
  let stamp = 0
  try {
    stamp = statSync(cfg.anchorsDir).mtimeMs
  } catch { /* 同上 */ }
  if (CUE_CACHE && CUE_CACHE.stamp === stamp && CUE_CACHE.stamp !== 0) return CUE_CACHE
  CUE_CACHE = buildCueIndex(cfg)
  return CUE_CACHE
}

/** 联想：这句话像不像以前记过的某件事。
 *  判定 = 覆盖率 ≥0.08 且 命中里有一个稀有线索（df≤3）——稀有线索才是真信号，
 *  常见词的命中一律不算数。 */
export function findHints(cfg, text) {
  const q = cueBigrams(text).filter((g) => !CUE_STOP.has(g) && !hasNoise(g))
  if (!q.length) return null
  const idx = cueIndexOf(cfg)
  if (!idx.n) return null
  const qs = new Set(q)
  const idf = (g) => Math.log((idx.n + 1) / ((idx.df.get(g) || 0) + 1)) + 1
  let denom = 0
  for (const g of qs) denom += idf(g)
  if (!denom) return null
  let best = null
  for (const e of idx.entries) {
    const cueSet = e.cues || []
    const hit = []
    // QQ 号走精确子串：它是身份锚，不是语义线索，命中就直接算最强信号。
    let qqHit = false
    // cue 可能是 3–4 字的完整词（鱼香肉丝、窗口隔离），查询切出来的是 2 字组。
    // 只比相等的话，「鱼香肉丝」永远等不到「鱼香」——补了线索也命不中。
    for (const c of cueSet) {
      if (isQqLike(c)) {
        if (String(text || '').includes(c)) { qqHit = true; hit.push(c) }
        continue
      }
      if (isPureDigits(c)) continue
      // 命中后检查那个片段本身是不是泛词：cue「长期问题」被子串「问题」对上，不算命中。
      // 子串命中还不够：命中的片段至少占 cue 的一半，否则「第一步加日志」会被「日志」两个字勾中。
      const minLen = c.length <= 2 ? c.length : Math.ceil(c.length / 2)
      const seg =
        c.length === 2
          ? qs.has(c)
            ? c
            : ''
          : [...qs].find((g) => g.length >= minLen && c.includes(g)) || ''
      if (seg && !GENERIC_CUE.has(seg)) hit.push(c)
    }
    if (qqHit) return withRefLine(cfg, { kind: 'memory', title: e.title, score: 1, file: e.file || '' })
    if (!hit.length) continue
    const minDf = Math.min(...hit.map((g) => idx.df.get(g) || 99))
    const anyManual = hit.some((g) => (e.manualCues || []).includes(g))
    if (!anyManual && minDf > 3) continue
    const score = hit.reduce((s, g) => s + idf(g), 0) / denom
    // 分层门槛：手填线索是人认定过的，0.10 就够；自动抽取噪声大，要 0.15。
    // 数据：83 句真实语料，0.08 时 34.9%（每 3 句提醒一次，太吵），0.15 时 18.1%。
    if (score < (anyManual ? 0.1 : 0.15)) continue
    if (!best || score > best.score) {
      best = { kind: 'memory', title: e.title, score: Number(score.toFixed(3)), file: e.file || '' }
    }
  }
  if (best) withRefLine(cfg, best)
  return best
}

/** 锚点注的是主档哪一条：读锚点的引用标签，回主档取那一行。
 *  论文式的双向——锚点是参考文献，主档条文是正文，标签是注号。
 *  找不到就返回空串，不让联想因为取注失败而整条不出现。 */
function refLineOf(cfg, file) {
  try {
    if (!file) return ''
    const p = join(cfg.anchorsDir, file)
    if (!existsSync(p)) return ''
    const t = readFileSync(p, 'utf8')
    const id = (t.match(/^> 引用：\[#([^\]]+)\]/m) || [])[1]
    if (!id) return ''
    const doc = readFileSync(cfg.archiveLocal, 'utf8')
    const hit = doc.split('\n').find((l) => l.includes(`[#${id}]`))
    if (!hit) return ''
    return hit
      .replace(/^\s*[-*]\s*/, '')
      .replace(/\s*\[#[^\]]+\]\s*$/, '')
      .replace(/\*\*/g, '')
      .trim()
      .slice(0, 70)
  } catch {
    return ''
  }
}

/** 联想命中后补一句「它注的是主档哪条」——双向的一半是回指。
 *  直接按索引带出来的文件路径读，不再按标题反查：标题是标签，路径才是身份。 */
function withRefLine(cfg, m) {
  if (!m || m.kind === 'skill' || m.refLine) return m
  try {
    m.refLine = refLineOf(cfg, m.file)
  } catch { /* 取注失败就只给标题 */ }
  return m
}

/** 泛词：本身不指向任何具体事，只在句子里当骨架。
 *  cue 是「长期问题」这种整词时，子串匹配会拿「问题」对上任何问句——
 *  实测「先解决完问题」就这么命中了「感受的操作性定义-长期问题」。 */
const GENERIC_CUE = new Set(
  ('问题 情况 内容 东西 事情 方式 办法 方面 部分 地方 时候 意思 知道 看看 一下 这样 那样 ' +
   '什么 怎么 现在 今天 明天 还是 可能 应该 需要 觉得 感觉 如果 因为 所以').split(' '),
)

/** 连续上限：同一个标题连续命中最多贴 cap 次，中间出现别的标题就重置。
 *
 *  为什么不是「出现过就划掉」：那会变成「第一次有迟疑、后面没有」，越答越顺越容易错。
 *  为什么抽成纯函数：原来埋在 session/event 闭包里，只能靠真机连问四次验，抽出来才能测。
 *  返回 { title, n, allow }。 */
export function nextStreak(prev, title, cap = 3) {
  const same = prev && prev.title === title
  const n = (same ? Number(prev.n) || 0 : 0) + 1
  return { title, n, allow: n <= cap }
}

/** 方法（技能）的触发词：手写，不用自动切词——锚点那条线靠自动切，方法条目少，手写更准。
 *  机制和锚点联想共用一条管线（同一冷却、同一渲染），只是提示语不同。 */
const METHODS = [
  {
    label: '评审方案',
    skill: 'review-plan',
    cues: ['这个方案', '要不要做', '值不值得', '评审'],
  },
]

/** 方法联想：命中一条就返回 { kind:'skill', title, skillId, score }，形状与 findHints 一致。 */
export function findMethodHint(text) {
  const s = String(text || '')
  if (!s) return null
  for (const m of METHODS) {
    if (m.cues.some((c) => s.includes(c))) {
      return { kind: 'skill', title: m.label, skillId: m.skill, score: 1 }
    }
  }
  return null
}

/** 一行联想：60 字内、迟疑口吻、不出现技术词、不说教。
 *
 *  两种类型共用同一种语气——「我记得有这回事，要不要先看一眼」，
 *  而不是「你应该知道这个」。差别只在说清它是旧错还是旧事。 */
function assocHintLine(m) {
  if (!m || !m.score) return ''
  const core = String(m.title || '')
    .replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-/, '')
    .replace(/^错[：:-]/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 22)
  // 防御：剥完还以数字开头，说明时间戳没清干净——宁可这一条不注入，也别往卡片里塞时间串。
  if (!core || /^[0-9]/.test(core)) return ''
  if (m.kind === 'skill') return `【这像是『${core}』】按 skill \`${m.skillId || core}\` 走，别凭感觉。`
  if (m.refLine) {
    return `【我好像记得有这回事】${core}——它注的是「${m.refLine}」。要不要翻一下再答？`
  }
  return m.kind === 'error'
    ? `【这类你以前出错过】${core}——先翻一眼旧记录再答，别急着接。`
    : `【我好像记得有这回事】${core}——要不要翻一下再答？`
}

/** 包含度：短的那边有多少被长的那边覆盖。
 *
 * 重复记忆的典型形态是「新写的只是旧的删节版」，此时 Jaccard 会被长度差异
 * 稀释到阈值以下（实测 0.45 漏判），包含度才是对的分母。 */
function containment(a, b) {
  if (!a.size || !b.size) return 0
  let inter = 0
  const small = a.size <= b.size ? a : b
  const big = a.size <= b.size ? b : a
  for (const x of small) if (big.has(x)) inter += 1
  return inter / small.size
}

/** 找最像的已有锚点；超过阈值就认为在重复记录同一件事。
 *
 * 只比**正文**和**标题**，不比文件头：头部有「记录于」「场景：聊晚饭」这类
 * 每次都不一样的碎片，混进去会把明显重复的两条压到阈值以下（实测 0.68 的
 * 全文比对反而漏判，正文比对才是准的）。 */
/** 全量扫描：只比最近 N 条时，N 条之前的旧锚点永远不参与比对，
 * 同一条记忆可以在 80 条之后重新躺进来（旧版写的就是 80，硬伤）。
 *
 * 短文本只比 Jaccard：十几个二元组的短句，包含度几乎必然是 1，
 * 会把「另记一条短事实」误判成重复。 */
const DUP_MIN_BIGRAMS = 24

function findSimilarAnchor(cfg, title, body, threshold = 0.7) {
  const probeTitle = bigrams(title)
  const probeBody = bigrams(body)
  let best = null
  for (const it of listAnchors(cfg, Infinity)) {
    // backup-*/archive-* 是备份与旧档，不是一条一主题的锚点；
    // 拿它们参与相似度比对，会把任何想写的记录都判成「太像」（手机上就是这么被拒的）。
    if (/^(backup|archive)-/i.test(String(it.file || ''))) continue
    let prev = ''
    try {
      prev = readFileSync(it.path, 'utf8')
    } catch {
      continue
    }
    const prevBody = bigrams(prev.split('\n').filter((l) => !/^\s*[#>]/.test(l)).join('\n'))
    const short = Math.min(probeBody.size, prevBody.size)
    const bodyScore = short >= DUP_MIN_BIGRAMS
      ? Math.max(jaccard(probeBody, prevBody), containment(probeBody, prevBody))
      : jaccard(probeBody, prevBody)
    const titleScore = jaccard(probeTitle, bigrams(it.title))
    const score = Math.max(bodyScore, titleScore * 0.9)
    if (!best || score > best.score) best = { title: it.title, path: it.path, score }
  }
  if (best && best.score >= threshold) {
    return { title: best.title, path: best.path, score: Number(best.score.toFixed(2)) }
  }
  return null
}

/** 在旧锚点头部盖一行「已被取代」，保留原文不删——矛盾的两条要能同时被解释。
 *  找不到就返回 ''（调用方要如实回报没标上），不许静默成功。 */
function markSuperseded(cfg, oldTitle, newTitle, excludePath) {
  // 同标题可能有多条。要标的是「老的那条」，不是刚写的新档：
  // 以前按文件名倒序取第一条，会把自己标成「已被自己取代」（2026-11-21 审计发现）。
  const hits = listAnchors(cfg, Infinity)
    .filter((it) => it.title === oldTitle && it.path !== excludePath)
    .sort((a, b) => anchorTsOf(a.file) - anchorTsOf(b.file))
  if (!hits.length) return ''
  const it = hits[0]
  let hit = ''
  try {
    const text = readFileSync(it.path, 'utf8')
    if (!/^> 已被/m.test(text)) {
      const mark = `> 已被《${newTitle}》取代于 ${new Date().toISOString()}\n`
      const idx = text.indexOf('\n> 记录于')
      const next = idx >= 0 ? `${text.slice(0, idx + 1)}${mark}${text.slice(idx + 1)}` : `${mark}${text}`
      writeFileSync(it.path, next, 'utf8')
      hit = it.title
    }
  } catch {
    // 标记失败不影响新锚点本身
  }
  return hit
}

/** 锚点目录里由插件自己生成的附属文件，不算锚点。 */
const GENERATED_FILES = new Set(['INDEX.md'])

function isAnchorFile(name) {
  // 下划线开头的是探针/临时件，不是锚点。云端还有一份 `_probe.md`，
  // 每次 pull 都会把它拉回来，所以要在扫描层排掉，删本地没有意义。
  return name.endsWith('.md') && !GENERATED_FILES.has(name) && !name.startsWith('_') && name !== 'MEMORY.md'
}

/** 只数不读：锚点多起来以后，status 不必把每个文件的标题都读一遍。 */
function countAnchors(cfg) {
  try {
    if (!existsSync(cfg.anchorsDir)) return 0
    return readdirSync(cfg.anchorsDir).filter(isAnchorFile).filter((n) => !/^backup-/i.test(n)).length
  } catch {
    return 0
  }
}

export function listAnchors(cfg, limit) {
  if (!existsSync(cfg.anchorsDir)) return []
  const files = readdirSync(cfg.anchorsDir)
    .filter(isAnchorFile)
    // archive-YYYYMMDD-NNN.md 是「细节旧档」，不是一条一主题的锚点：
    // 不进清单、不进便携包正文；pull 仍按 isAnchorFile 把它取下来。
    .filter((n) => !/^archive-\d{8}-\d{3}\.md$/.test(n))
    // 备份文件同理：它们是整份档案的快照，当成锚点会让清单虚胖、也会被拿去做相似度比对。
    .filter((n) => !/^backup-/i.test(n))
    // 按文件名里的时间戳排序：纯字典序会让 `XIAOYU.md`、`lingshu-*.md` 这种没时间戳的旧名字
    // 排到最前（'l' > 'X' > '2'），新锚点永远挤不进「最近几条」。没有时间戳的排最后。
    .sort((a, b) => {
      const ta = anchorTsOf(a)
      const tb = anchorTsOf(b)
      if (ta && tb) return tb - ta
      if (ta) return -1
      if (tb) return 1
      return b.localeCompare(a)
    })
    .slice(0, limit === Infinity ? undefined : limit)
  return files.map((f) => {
    const full = join(cfg.anchorsDir, f)
    let title = f
    try {
      const head = readFileSync(full, 'utf8').split('\n')[0] || ''
      title = head.replace(/^#\s*/, '').trim() || f
    } catch {
      // 读不出来就退回文件名，不影响列表
    }
    return { file: f, title, path: full }
  })
}

/** 锚点文件名开头就是 ISO 时间戳：2026-11-19T12-38-51-579Z-标题.md */
function anchorTsOf(file) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(String(file || ''))
  if (!m) return 0
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7])
}

/** 标题也在文件名里，不用读文件就能拿到——读档每次只该打开少数几个文件。 */
function titleOf(file) {
  return String(file || '')
    .replace(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-/, '')
    .replace(/\.md$/i, '')
    .trim()
}

/** 只扫目录不读内容：按时间倒序的文件清单 + 从文件名推的标题。 */
function listAnchorFiles(cfg) {
  if (!existsSync(cfg.anchorsDir)) return []
  const out = []
  for (const n of readdirSync(cfg.anchorsDir)) {
    if (!isAnchorFile(n)) continue
    if (/^archive-\d{8}-\d{3}\.md$/.test(n)) continue
    if (/^backup-/i.test(n)) continue
    const path = join(cfg.anchorsDir, n)
    let ts = anchorTsOf(n)
    if (!ts) {
      // 名字被改过、旧版命名没有时间戳：退到文件修改时间。
      // 以前这里直接过滤掉，结果这类锚点在读档里永远不出现（2026-11-21 审计发现）。
      try {
        ts = statSync(path).mtimeMs
      } catch {
        ts = 0
      }
    }
    if (!ts) continue
    out.push({ file: n, ts, title: titleOf(n), path })
  }
  return out.sort((a, b) => b.ts - a.ts)
}

/** 正文按句末截断，不硬切：切在句子中间会把结论切掉。 */
function clipBody(body, max) {
  const s = String(body || '').replace(/\s+/g, ' ').trim()
  if (s.length <= max) return s
  const head = s.slice(0, max)
  const m = head.match(/^[\s\S]*[。！？；.!?;]/)
  return `${(m ? m[0] : head).trim()}…`
}

/** 主题缓存：锚点写定就不再变，读一次留着，省掉每次读档把整个库都打开。
 *  上限兜底，防止长期运行把缓存撑大。 */
const topicCache = new Map()
function topicOfAnchor(path) {
  const hit = topicCache.get(path)
  if (hit) return hit
  let topic = '事件'
  try {
    const head = readFileSync(path, 'utf8').slice(0, 800)
    const line = head.split('\n').find((l) => l.includes('> 主题：'))
    if (line) topic = line.split('> 主题：')[1].trim() || '事件'
  } catch {
    // 读不出来就按「事件」算，不打断读档
  }
  if (topicCache.size > 1000) topicCache.clear()
  topicCache.set(path, topic)
  return topic
}

function fmtTs(ms) {
  if (!ms) return '?'
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/* ── 本地档案的乐观并发控制 ───────────────────────────────────────
 * 云端有 etag + If-Match，本地一直是裸写。多个窗口/多具身体共用同一份
 * MEMORY.md，读入到写出之间隔着解析与上传，窗口里别人改的那笔会被静默盖掉。
 * 这里的原则：不排队（排队也挡不住覆盖，第二个人手里还是旧底稿），
 * 只在写之前验一次底稿，变了就停手、落报告、让看得见的人来合。 */

function hashText(text) {
  return createHash('sha1').update(String(text || ''), 'utf8').digest('hex')
}

function conflictsDir(cfg) {
  return join(cfg.anchorsDir, '..', 'conflicts')
}

/** 主题归一化：去空白与虚词，供模糊判定用（「重要的时刻」也算重要时刻）。 */
function normTopic(t) {
  return String(t || '').replace(/\s+/g, '').replace(/的/g, '')
}

/** 约束型：会改变我做法的那三类。它们该在档案里有权威副本。 */
function isConstraintTopic(t) {
  return /雷点|雷区|人格|承诺/.test(normTopic(t))
}

function isMomentTopic(t) {
  const s = normTopic(t)
  return s.includes('重要') && s.includes('时刻')
}

/** 未处理的冲突报告：读档时必查，处理完才删。 */
function pendingConflicts(cfg) {
  try {
    return readdirSync(conflictsDir(cfg)).filter((n) => n.endsWith('.md')).sort().reverse()
  } catch {
    return []
  }
}

/* ── 重复簇：把「重复」当信号，不当错误 ─────────────────────────
 * 人遇到一堆相似的事，会把它们压成一条经验；插件只会存，不会长出经验。
 * 这里只数清「哪几条在说同一件事」，提醒该抽象了——不改数据、不加字段。 */

const previewCache = new Map()
function previewOf(path) {
  const hit = previewCache.get(path)
  if (hit) return hit
  let text = ''
  try {
    text = readFileSync(path, 'utf8').slice(0, 1200)
  } catch {
    text = ''
  }
  const body = text.split('\n').filter((l) => l && !/^\s*[#>]/.test(l)).join(' ')
  const p = body.replace(/\s+/g, '')
  if (previewCache.size > 1000) previewCache.clear()
  previewCache.set(path, p)
  return p
}

/** 二元组 Jaccard：对中文够用，不需要模型。 */
function simOf(a, b) {
  if (!a || !b) return 0
  const grams = (s) => {
    const set = new Set()
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2))
    return set
  }
  const A = grams(a)
  const B = grams(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const g of A) if (B.has(g)) inter++
  return inter / (A.size + B.size - inter)
}

/** 同主题内贪心聚簇，返回「≥3 条且在变大」的簇（变大的判断用会话内存，不落盘）。 */
function clusterHints(files, threshold = 0.5, minSize = 3) {
  const byTopic = new Map()
  for (const f of files) {
    const t = topicOfAnchor(f.path)
    const list = byTopic.get(t) || []
    list.push(f)
    byTopic.set(t, list)
  }
  const out = []
  for (const [topic, list] of byTopic) {
    if (list.length < minSize) continue
    const used = new Set()
    for (let i = 0; i < list.length; i++) {
      if (used.has(i)) continue
      const group = [list[i]]
      const base = previewOf(list[i].path)
      for (let j = i + 1; j < list.length; j++) {
        if (used.has(j)) continue
        if (simOf(base, previewOf(list[j].path)) >= threshold) {
          group.push(list[j])
          used.add(j)
        }
      }
      if (group.length >= minSize) out.push({ topic, group })
    }
  }
  return out
}

/** 粗定位差异：只说改了哪些章节、对方多了哪些行，不吐全文。 */
function diffBySection(before, after) {
  const lines = (t) => String(t || '').split('\n')
  const secOf = (ls) => {
    let cur = '（开头）'
    return ls.map((l) => {
      if (/^##\s/.test(l)) cur = l.trim()
      return cur
    })
  }
  const a = lines(before)
  const b = lines(after)
  const sa = secOf(a)
  const seen = new Set(a.map((l) => l.trim()).filter(Boolean))
  const touched = new Set()
  const added = []
  b.forEach((l, i) => {
    const t = l.trim()
    if (!t) return
    if (!seen.has(t)) {
      touched.add(secOf(b)[i])
      added.push(`${secOf(b)[i]} ｜ ${t.slice(0, 100)}`)
    }
  })
  const nowSet = new Set(b.map((l) => l.trim()))
  a.forEach((l, i) => {
    const t = l.trim()
    if (t && !nowSet.has(t)) touched.add(sa[i])
  })
  return { touched: [...touched], added: added.slice(0, 30), addedTotal: added.length }
}

function renderConflictReport(path, current, nextText, expectHash, nowHash, who, title = '档案写入冲突') {
  const d = diffBySection(current, nextText)
  const fence = '```'
  return [
    `# ${title}`,
    '',
    `- 时间：${new Date().toISOString()}`,
    `- 写入方：${who || 'unknown'}`,
    `- 文件：${path}`,
    `- 我手里的底稿：${String(expectHash || '').slice(0, 12)}`,
    `- 磁盘上现在：${nowHash.slice(0, 12)}`,
    '- **本机报告，不进 COS、不进便携包，换设备不跟随。要紧的冲突请写成锚点带走。**',
    '',
    '## 涉及的章节（粗定位）',
    ...(d.touched.length ? d.touched.map((s) => `- ${s}`) : ['- （只差在空白或顺序）']),
    '',
    `## 没能写进去的那一版全文（${String(nextText || '').length} 字，防进程退出后丢失）`,
    '',
    fence + 'markdown',
    String(nextText || ''),
    fence,
    '',
    '## 磁盘上我不知道的新增行（供参考）',
    ...(d.added.length ? d.added.map((l) => `- ${l}`) : ['- （没有明显新增）']),
    ...(d.addedTotal > d.added.length ? [`- ……还有 ${d.addedTotal - d.added.length} 行没列`] : []),
    '',
    '## 处理方式',
    '1. 先读一遍现在的档案，看清别人改了什么；',
    '2. 决定怎么合，或判定这次改动作废；',
    '3. 重新写成功后删掉本报告；判定作废也删。',
    '',
  ].join('\n')
}

/** 乐观写：底稿哈希对不上就不写。
 *  返回 { ok, conflict, report, note, hash }。写成功时返回新哈希，供下一跳用。 */
function writeArchiveGuarded(cfg, path, nextText, expectHash, who, ctx) {
  let current = ''
  try {
    current = readFileSync(path, 'utf8')
  } catch {
    current = ''
  }
  const nowHash = hashText(current)
  if (expectHash && nowHash !== expectHash) {
    let saved = ''
    try {
      const dir = conflictsDir(cfg)
      mkdirSync(dir, { recursive: true })
      const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${String(who || 'unknown').replace(/[^\w.-]+/g, '-')}.md`
      saved = join(dir, name)
      writeFileSync(saved, renderConflictReport(path, current, nextText, expectHash, nowHash, who), 'utf8')
    } catch (e) {
      ctx?.logger?.warn?.(`xiaoyu-wake: 冲突报告没写进去：${String((e && e.message) || e)}`)
    }
    ctx?.logger?.warn?.(`xiaoyu-wake: 档案被改过，拒绝覆盖（${who}）${saved ? `，报告 ${saved}` : ''}`)
    return {
      ok: false,
      conflict: true,
      report: saved,
      note: `档案在读到之后被改过（磁盘 ${nowHash.slice(0, 8)}，手里 ${String(expectHash).slice(0, 8)}），没有写`,
    }
  }
  try {
    const tmp = `${path}.tmp`
    writeFileSync(tmp, nextText, 'utf8')
    renameSync(tmp, path)
    return { ok: true, hash: hashText(nextText) }
  } catch (e) {
    return { ok: false, note: `写入失败：${String((e && e.message) || e)}` }
  }
}

/** 机械搬移类写入方的重试：重读、重算、再试一次，带随机退避防活锁。 */
async function writeArchiveWithRetry(cfg, buildNext, who, ctx) {
  const path = cfg.archiveLocal
  for (let attempt = 0; attempt < 2; attempt++) {
    const base = readFileSync(path, 'utf8')
    const next = buildNext(base)
    if (!next) return { ok: false, note: '没有可写的内容' }
    const r = writeArchiveGuarded(cfg, path, next, hashText(base), who, ctx)
    if (r.ok || !r.conflict) return r
    if (attempt === 0) {
      await new Promise((res) => setTimeout(res, 120 + Math.floor(Math.random() * 280)))
      ctx?.logger?.info?.(`xiaoyu-wake: ${who} 撞上并发写，重读后重试一次`)
    } else {
      return r
    }
  }
  return { ok: false, note: '重试后仍然冲突' }
}


/** 取一次 COS 凭证；失败返回 { error } 而不是抛。 */
async function readCreds(resolveCred, cos) {
  if (typeof resolveCred !== 'function') return { error: '宿主没有凭证服务（ctx.credentials）' }
  try {
    const secretId = await resolveCred(cos.secretIdRef)
    const secretKey = await resolveCred(cos.secretKeyRef)
    if (!secretId || !secretKey) {
      return { error: `取不到凭证（${cos.secretIdRef} / ${cos.secretKeyRef}），请在 DSH 设置里配 COS 密钥` }
    }
    return { secretId, secretKey }
  } catch (err) {
    return { error: `读凭证失败：${String(err && err.message ? err.message : err)}` }
  }
}





/** 列对象（V4 签名带 URL 参数）。拉取时以它为准——
 *  只信 MANIFEST 会漏：清单只在导出时更新，别的设备/别的会话写进来的锚点根本没进清单。 */
function cosList({ secretId, secretKey, bucket, region, prefix, max = 1000, timeoutMs }) {
  return new Promise((resolve) => {
    const host = `${bucket}.cos.${region}.myqcloud.com`
    const params = { 'max-keys': String(max) }
    if (prefix) params.prefix = prefix
    const names = Object.keys(params).sort()
    const query = names.map((n) => `${n}=${encodeURIComponent(params[n])}`).join('&')
    const now = Math.floor(Date.now() / 1000)
    const signTime = `${now - 60};${now + 3600}`
    const httpHeaders = `host=${encodeURIComponent(host)}`
    const httpString = `get\n/\n${query}\n${httpHeaders}\n`
    const sha1 = createHash('sha1').update(httpString).digest('hex')
    const stringToSign = `sha1\n${signTime}\n${sha1}\n`
    const signKey = createHmac('sha1', secretKey).update(signTime).digest('hex')
    const signature = createHmac('sha1', signKey).update(stringToSign).digest('hex')
    const authorization = `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${signTime}&q-key-time=${signTime}&q-header-list=host&q-url-param-list=${names.join(';')}&q-signature=${signature}`
    const limit = timeoutMs || 45000
    let settled = false
    const done = (value) => { if (!settled) { settled = true; resolve(value) } }
    const req = httpsRequest({
      method: 'GET',
      host,
      path: `/?${query}`,
      agent: false,
      headers: { Authorization: authorization, Connection: 'close', Host: host },
    }, (res) => {
      let text = ''
      res.on('data', (chunk) => { if (text.length < 512 * 1024) text += String(chunk) })
      res.on('end', () => {
        const keys = []
        const re = /<Key>([^<]+)<\/Key>/g
        let m
        while ((m = re.exec(text)) !== null) keys.push(m[1])
        // 顺带把 Each 对象的 ETag/Size 也解析出来：只拿 keys 的话，
        // 分不清「云端没有这条」和「云端有、但比我旧」——2026-11-22 手机验收就栽在这里：
        // 本地补过 cue 的锚点没重传，云端还是旧版，换设备重建索引后三条联想全哑。
        const contents = []
        const cre = /<Contents>([\s\S]*?)<\/Contents>/g
        let c
        while ((c = cre.exec(text)) !== null) {
          const block = c[1]
          const k = (block.match(/<Key>([^<]*)<\/Key>/) || [])[1] || ''
          if (!k) continue
          const etag = ((block.match(/<ETag>([^<]*)<\/ETag>/) || [])[1] || '')
            .replace(/&quot;/g, '')
            .replace(/"/g, '')
          const size = Number((block.match(/<Size>([^<]*)<\/Size>/) || [])[1] || 0) || 0
          contents.push({ key: k, etag, size })
        }
        done({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          keys,
          contents,
          truncated: /<IsTruncated>true<\/IsTruncated>/i.test(text),
        })
      })
    })
    req.on('error', (err) => done({ ok: false, error: String(err && err.message ? err.message : err) }))
    req.setTimeout(limit, () => {
      try { req.destroy() } catch { /* 已结束 */ }
      done({ ok: false, error: `超时 ${limit}ms` })
    })
    req.end()
  })
}

/** 补传：把本地有、云端没有的锚点一次推上去。
 *  为什么需要它：`anchor_save` 只保证「以后写的」会上传；换设备前手写的、旧流程产出的、
 *  上传失败留下的那些本地锚点，一直躺在本地，pull 一比对就变成「云端少了几条」。 */
/** 原文池上云：只按文件增量传；读档只拉不读，不把原文注入上下文。
 *  2026-11-28 定稿的方案：rawpool 跟着存档走，别的设备也能拿到同一份原文。 */
/** 云端前缀：锚点走 cos.prefix（可配，和 pushAnchors 用同一个来源），原文池在它的父级下开 rawpool。
 *  不写死 xiaoyu——别的用户前缀不同，写死就会删错对象、传到错地方。 */
function cosAnchorPrefix(cfg) {
  return String((cfg.sync.cos && cfg.sync.cos.prefix) || '').replace(/^\/+|\/+$/g, '')
}

function cosKeyOf(prefix, name) {
  return prefix ? `${prefix}/${name}` : name
}

function cosRawPoolPrefix(cfg) {
  const p = cosAnchorPrefix(cfg)
  const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''
  return cosKeyOf(parent, 'rawpool')
}

function rawPoolRoot() {
  return join(dataRoot(), 'rawpool')
}

function readRawPoolCloudState(cfg) {
  try {
    const o = JSON.parse(readFileSync(dataFile('_rawpool_cloud.json'), 'utf8'))
    return o && typeof o === 'object' ? o : {}
  } catch {
    return {}
  }
}

function writeRawPoolCloudState(state) {
  try {
    writeFileSync(dataFile('_rawpool_cloud.json'), JSON.stringify(state, null, 1), 'utf8')
  } catch { /* 状态写不进就下次重传 */ }
}

async function pushRawPool(cfg, resolveCred) {
  const cos = cfg.sync.cos || {}
  if (!cosReady(cfg)) return { ok: false, note: '没配云端' }
  const root = rawPoolRoot()
  if (!existsSync(root)) return { ok: true, count: 0 }
  const cred = await readCreds(resolveCred, cos)
  if (cred.error) return { ok: false, note: cred.error }
  const state = readRawPoolCloudState()
  const base = { secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, timeoutMs: cfg.sync.timeoutMs }
  let n = 0
  try {
    for (const day of readdirSync(root)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
      const dir = join(root, day)
      let names = []
      try { names = readdirSync(dir) } catch { continue }
      for (const f of names) {
        if (!f.endsWith('.jsonl')) continue
        const p = join(dir, f)
        const st = statSync(p)
        const key = `${cosRawPoolPrefix(cfg)}/${day}/${f}`
        if (Number(state[key]) === st.size) continue
        try {
          const r = await cosPut({ ...base, key, body: readFileSync(p), contentType: 'application/x-ndjson' })
          if (r && r.ok) {
            state[key] = st.size
            n += 1
          }
        } catch { /* 单个传不上就下次 */ }
      }
    }
  } finally {
    writeRawPoolCloudState(state)
  }
  return { ok: true, count: n }
}

async function pullRawPool(cfg, resolveCred) {
  const cos = cfg.sync.cos || {}
  if (!cosReady(cfg)) return { ok: false, note: '没配云端' }
  const cred = await readCreds(resolveCred, cos)
  if (cred.error) return { ok: false, note: cred.error }
  const base = { secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, timeoutMs: cfg.sync.timeoutMs }
  const listed = await cosList({ ...base, prefix: `${cosRawPoolPrefix(cfg)}/` })
  const keys = listed && listed.ok && Array.isArray(listed.keys) ? listed.keys : []
  const rpPrefix = `${cosRawPoolPrefix(cfg)}/`
  let n = 0
  for (const key of keys) {
    if (!key.startsWith(rpPrefix)) continue
    const rest = key.slice(rpPrefix.length)
    const m = /^(\d{4}-\d{2}-\d{2})\/(.+\.jsonl)$/.exec(rest)
    if (!m) continue
    const p = join(rawPoolRoot(), m[1], m[2])
    if (existsSync(p)) continue
    try {
      const got = await cosGet({ ...base, key })
      if (!got.ok) continue
      ensureParent(p)
      writeFileSync(p, got.text, 'utf8')
      n += 1
    } catch { /* 单个拉不下来就跳过 */ }
  }
  return { ok: true, count: n }
}

async function pushAnchors(cfg, resolveCred) {
  const cos = cfg.sync.cos || {}
  if (!cosReady(cfg)) return { ok: false, note: '没配云端（kind=cos + bucket/region）' }
  const cred = await readCreds(resolveCred, cos)
  if (cred.error) return { ok: false, note: cred.error }
  const prefix = prefixOf(cos)
  const ls = await cosList({
    secretId: cred.secretId,
    secretKey: cred.secretKey,
    bucket: cos.bucket,
    region: cos.region,
    prefix: prefix ? `${prefix}/` : '',
    max: 1000,
    timeoutMs: cfg.sync.timeoutMs,
  })
  if (!ls.ok) return { ok: false, note: `列不出云端对象：${ls.error || `HTTP ${ls.status}`}` }
  // 列不全时别补传：会把「云端已有」误判成「云端缺」，重复推、还拿本地旧内容盖云端。
  if (ls.truncated) {
    return { ok: false, note: '云端对象超过一次能列的数量（>1000），这次不补传，免得重复推；先清理或分前缀。' }
  }
  const cloud = new Set(ls.keys.map((k) => (prefix ? k.slice(prefix.length + 1) : k)))
  const cloudMeta = new Map()
  for (const item of ls.contents || []) {
    const name = prefix ? item.key.slice(prefix.length + 1) : item.key
    cloudMeta.set(name, item)
  }
  const localNames = localAnchorNames(cfg)
  const missing = localNames.filter((n) => !cloud.has(n))
  // 「云端有但比我旧」要重传：以前只推 missing，本地后补的字段（cue 就是）永远上不去。
  // 判据用内容本身：COS 单次 PUT 的 ETag 就是 MD5，直接和本地比；分片上传的 ETag 带「-」，退回比大小。
  const stale = []
  for (const n of localNames) {
    const meta = cloudMeta.get(n)
    if (!meta) continue
    let body
    try {
      body = readFileSync(join(cfg.anchorsDir, n))
    } catch {
      continue
    }
    const md5 = createHash('md5').update(body).digest('hex')
    const same = meta.etag && !meta.etag.includes('-') ? meta.etag.toLowerCase() === md5 : meta.size === body.length
    if (!same) stale.push(n)
  }
  const todo = [...missing, ...stale]
  const uploaded = []
  const failed = []
  for (const name of todo.slice(0, 200)) {
    let body
    try {
      body = readFileSync(join(cfg.anchorsDir, name))
    } catch {
      continue
    }
    const put = await cosPut({
      secretId: cred.secretId,
      secretKey: cred.secretKey,
      bucket: cos.bucket,
      region: cos.region,
      key: prefix ? `${prefix}/${name}` : name,
      body,
      timeoutMs: cfg.sync.timeoutMs,
    })
    if (put.ok) uploaded.push(name)
    else failed.push({ name, error: put.error || `HTTP ${put.status}` })
  }
  if (uploaded.length) await pushManifest(cfg, resolveCred)
  // 有失败就不许报 ok：以前全失败也回「补传完成」，人以为传上去了。
  return {
    ok: failed.length === 0,
    local: localNames.length,
    missing: missing.length,
    updated: stale.length,
    uploaded: uploaded.length,
    failed: failed.length,
    note: failed.length ? `有 ${failed.length} 条没传上去（第一条：${failed[0].error}）` : '',
    names: uploaded.slice(0, 20),
  }
}

/** 拉取：按云端实际对象补齐本地缺的锚点。只增不删、同名不覆盖。
 *  先列对象（权威），列不出来才退回清单。 */
async function pullAnchors(cfg, resolveCred) {
  const cos = cfg.sync.cos || {}
  if (!cosReady(cfg)) return { ok: false, note: '没配云端（kind=cos + bucket/region）' }
  const cred = await readCreds(resolveCred, cos)
  if (cred.error) return { ok: false, note: cred.error }
  const prefix = prefixOf(cos)

  let all = []
  let source = 'list'
  const ls = await cosList({
    secretId: cred.secretId,
    secretKey: cred.secretKey,
    bucket: cos.bucket,
    region: cos.region,
    prefix: prefix ? `${prefix}/` : '',
    max: 1000,
    timeoutMs: cfg.sync.timeoutMs,
  })
  if (ls.ok) {
    all = ls.keys
      .map((k) => (prefix ? k.slice(prefix.length + 1) : k))
      .filter((n) => n && !n.includes('/') && isAnchorFile(n))
  } else {
    source = 'manifest'
    const got = await cosGet({
      secretId: cred.secretId,
      secretKey: cred.secretKey,
      bucket: cos.bucket,
      region: cos.region,
      key: manifestKeyOf(cos),
      timeoutMs: cfg.sync.timeoutMs,
    })
    if (!got.ok) {
      return { ok: false, note: got.status === 404 ? '云端还没有清单，先在任一台设备导出一次' : (got.error || `HTTP ${got.status}`) }
    }
    try {
      const manifest = JSON.parse(got.text) || {}
      all = Object.keys(manifest.files && typeof manifest.files === 'object' ? manifest.files : {})
    } catch {
      return { ok: false, note: '云端清单不是合法 JSON' }
    }
  }

  const have = new Set(localAnchorNames(cfg))
  const missing = all.filter((n) => !have.has(n))
  const pulled = []
  for (const name of missing.slice(0, 200)) {
    const one = await cosGet({
      secretId: cred.secretId,
      secretKey: cred.secretKey,
      bucket: cos.bucket,
      region: cos.region,
      key: prefix ? `${prefix}/${name}` : name,
      timeoutMs: cfg.sync.timeoutMs,
    })
    if (!one.ok) continue
    try {
      const target = join(cfg.anchorsDir, name)
      ensureParent(target)
      writeFileSync(target, one.text, 'utf8')
      pulled.push(name)
    } catch {
      // 单个写不进去就跳过
    }
  }
  return { ok: true, source, total: all.length, pulled: pulled.length, names: pulled.slice(0, 20) }
}

/** 推清单：把本地文件名并进云端那份再上传。取并集，谁都不会被覆盖掉。 */
async function pushManifest(cfg, resolveCred) {
  const cos = cfg.sync.cos || {}
  if (!cosReady(cfg)) return { ok: false, note: '没配云端' }
  const cred = await readCreds(resolveCred, cos)
  if (cred.error) return { ok: false, note: cred.error }
  const key = manifestKeyOf(cos)
  const files = {}
  for (const name of localAnchorNames(cfg)) {
    try {
      files[name] = statSync(join(cfg.anchorsDir, name)).size
    } catch {
      // 读不到大小就不记
    }
  }
  const remote = await cosGet({
    secretId: cred.secretId,
    secretKey: cred.secretKey,
    bucket: cos.bucket,
    region: cos.region,
    key,
    timeoutMs: cfg.sync.timeoutMs,
  })
  if (remote.ok) {
    try {
      const old = JSON.parse(remote.text)
      for (const [name, size] of Object.entries((old && old.files) || {})) {
        if (!(name in files)) files[name] = size
      }
    } catch {
      // 旧清单坏了就以本地为准
    }
  } else if (remote.status !== 404) {
    // 读不到旧清单时别写：一写就只剩本机这份，别设备的条目从清单里消失
    // （2026-11-21 审计：网络抖一下就会这样）。宁可这次不更新。
    return { ok: false, note: `读不到云端清单（${remote.error || `HTTP ${remote.status}`}），这次不覆盖` }
  }
  const body = Buffer.from(JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), files }, null, 2), 'utf8')
  const put = await cosPutWithRetry({
    secretId: cred.secretId,
    secretKey: cred.secretKey,
    bucket: cos.bucket,
    region: cos.region,
    key,
    body,
    timeoutMs: cfg.sync.timeoutMs,
    contentType: 'application/json; charset=utf-8',
  })
  return put.ok ? { ok: true, count: Object.keys(files).length } : { ok: false, note: put.error || `HTTP ${put.status}` }
}

/** 上传主档案：先对 etag，别人动过就停手。
 *  这是「设备之间」最容易丢东西的地方——盲目覆盖会把另一台刚写的几行抹掉。 */
/** 主档案「更新记录」的合并：求同存异、按时标排列。
 *
 *  为什么要有它：两边同时写主档案时，整份覆盖会吞掉对方新写的条目。
 *  规则只作用于「更新记录」这一节：
 *    ①两边的时间戳条目取并集（一样的去重）；
 *    ②按时间戳升序重排（不看行序，看条目自己的时间）；
 *    ③不是时间戳条目的内容原样留着，谁也不删。
 *  正文其他小节不动——那边要人判断，不自动改写。 */
// 时间戳允许「17:1x」「04:1x」这种手写不完全的写法（x 当 0 参与排序），否则会被当成正文挪错位置。
// 尾部必须跟冒号：正文里也有「- 2026-11-17 11:34 他给的…」这种条目，不要求冒号会把它误当成日志。
const TS_LINE = /^-\s*(\d{4}-\d{2}-\d{2})[ T](\d{1,2}:\d{1,2}[xX]?)\s*[：:]/

function mergeUpdateLog(baseText, otherText) {
  const a = String(baseText || '').split('\n')
  const b = String(otherText || '').split('\n')
  const headIdx = a.findIndex((l) => /^##\s*.*更新记录/.test(l))
  if (headIdx < 0) return { text: baseText, added: 0, note: '本地没有「更新记录」小节，没合并' }
  let endIdx = a.length
  for (let i = headIdx + 1; i < a.length; i += 1) {
    if (/^##\s/.test(a[i])) { endIdx = i; break }
  }
  const section = a.slice(headIdx + 1, endIdx)
  const stampOf = (line) => {
    const m = TS_LINE.exec(String(line).trim())
    if (!m) return ''
    const [h, mm] = m[2].replace(/[xX]/g, '0').split(':')
    return `${m[1]} ${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
  }
  const existing = section.map((l) => l.trim()).filter((l) => TS_LINE.test(l))
  // 去重不用整行严格相等：同一件事两边各写一句、措辞差一个字，也算同一条。
  // 键 = 时间戳 + 去掉空白/标点后的前 24 个字。
  const norm = (line) => line.replace(TS_LINE, '').replace(/[\s\p{P}\p{S}]/gu, '').slice(0, 24)
  const haveText = new Set(existing)
  const haveKeys = new Set(existing.map(norm))
  const extra = []
  for (const line of b.map((l) => l.trim()).filter((l) => TS_LINE.test(l))) {
    if (haveText.has(line)) continue
    const k = norm(line)
    if (k && haveKeys.has(k)) continue
    haveKeys.add(k)
    haveText.add(line)
    extra.push(line)
  }
  const others = section.map((l) => l.trimEnd()).filter((l) => l.trim() && !TS_LINE.test(l))
  const all = [...new Set([...existing, ...extra])]
  all.sort((x, y) => (stampOf(x) < stampOf(y) ? -1 : stampOf(x) > stampOf(y) ? 1 : 0))
  const merged = ['', ...all, ...(others.length ? ['', ...others] : []), '']
  const text = [...a.slice(0, headIdx + 1), ...merged, ...a.slice(endIdx)].join('\n')
  return { text, added: extra.length, total: all.length }
}

/** 档案结构自检：规则段是否还连续、旧档指针有没有插错位置。
 *
 *  为什么要有：手动插规则时很容易把新规则插到旧档指针中间（2026-11-18 就发生过，
 *  第五节里 17 条后面夹着两段「已封存到 archive-…」，18 条又接在后面）。
 *  这类错不报错、不崩，只是让人读档时看到一串错位的编号。所以让它自己查、自己喊。 */
function archiveShapeIssues(text) {
  const issues = []
  const lines = String(text || '').split('\n')
  const at = (prefix) => lines.findIndex((l) => l.startsWith(prefix))
  const s5 = at('## 五、')
  const e5 = lines.findIndex((l, i) => i > s5 && l.startsWith('## '))
  if (s5 >= 0 && e5 > s5) {
    const nums = []
    for (let i = s5; i < e5; i += 1) {
      const m = /^(\d+)\.\s/.exec(lines[i] || '')
      if (m) nums.push(Number(m[1]))
      if (/^>\s*更早的/.test(lines[i] || '')) issues.push(`第五节里混进了旧档指针（第 ${i + 1} 行）`)
    }
    for (let k = 0; k < nums.length; k += 1) {
      if (nums[k] !== k + 1) { issues.push(`规则编号不连续：第 ${k + 1} 个是 ${nums[k]}`); break }
    }
  }
  const h8 = at('## 八、')
  lines.forEach((l, i) => {
    if (/^>\s*更早的/.test(l) && h8 >= 0 && i < h8) issues.push(`旧档指针跑到第八节之前（第 ${i + 1} 行）`)
  })
  return issues
}
/** 自动整理：档案超了 archiveMaxChars 就自己动手，不问人。
 *
 *  只做「搬家」，不做「改写」：把较旧的更新记录整条搬进 anchors/archive-YYYYMMDD-NNN.md，
 *  主档里留最近 N 条 + 一行指向旧档。原文一个字不删；搬之前先备份一份。
 *  这么做的理由：摘要要模型参与，而宿主自己跑的时候没有模型——机械搬运是唯一不会篡改的做法。 */
async function autoCompact(cfg, resolveCred, ctx, retry = 0) {
  const path = cfg.archiveLocal
  const limit = Number(cfg.archiveMaxChars) || 20000
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { ok: false, skipped: true, note: `读不到主档案：${path}` }
  }
  const baseHash = hashText(text)
  const shapeIssues = archiveShapeIssues(text)
  if (shapeIssues.length) {
    ctx?.logger?.warn?.(`xiaoyu-wake: 档案结构异常 ${shapeIssues.length} 处：${shapeIssues.join('；')}`)
  }

  if (text.length <= limit) return { ok: false, skipped: true, chars: text.length, limit }

  const MARK = '## 八、更新记录'
  const at = text.indexOf(MARK)
  if (at < 0) return { ok: false, skipped: false, note: '档案里找不到「八、更新记录」，不当搬运工' }
  const head = text.slice(0, at)
  const rest = text.slice(at)
  const nextSec = rest.indexOf('\n## ', MARK.length)
  const logBlock = nextSec >= 0 ? rest.slice(0, nextSec) : rest
  const tail = nextSec >= 0 ? rest.slice(nextSec) : ''

  const entries = []
  let cur = null
  for (const line of logBlock.split('\n')) {
    if (/^-\s*\d{4}-\d{2}-\d{2}/.test(line)) {
      if (cur) entries.push(cur)
      cur = [line]
    } else if (cur) {
      cur.push(line)
    }
  }
  if (cur) entries.push(cur)

  const keep = Math.max(6, Math.min(40, Number(cfg.archiveKeepEntries) || 14))
  if (entries.length <= keep) {
    return { ok: false, skipped: false, note: `记录只有 ${entries.length} 条，不到拆分的份上` }
  }
  // 已经封存过的条目不再搬第二遍：不然后台每次判断「超了」都各自搬一份，
  // 一天下来会攒出好几份内容互相包含的旧档（今天就出了三份）。
  const alreadyArchived = new Set()
  try {
    for (const name of readdirSync(cfg.anchorsDir)) {
      if (!/^archive-\d{8}-\d{3}\.md$/.test(name)) continue
      try {
        const old = readFileSync(join(cfg.anchorsDir, name), 'utf8')
        for (const line of old.split('\n')) {
          if (/^-\s*\d{4}-\d{2}-\d{2}/.test(line)) alreadyArchived.add(line.slice(0, 40))
        }
      } catch { /* 单份旧档读不了就跳过 */ }
    }
  } catch { /* 目录读不了就当作没有旧档 */ }
  const fresh = entries.filter((e) => !alreadyArchived.has(String(e[0] || '').slice(0, 40)))
  // 搬走的和留下的必须都从「这次真能动的」那批里切，否则会错位：
  // 以前 moved 取 fresh、kept 取 entries.slice(-keep)，两边不对齐，夹在中间的条目
  // 既不在新主档、也不在新旧档（2026-11-21 复现：12 条里丢 5、6 两条）。
  const keepN = Math.min(keep, fresh.length)
  const moved = fresh.slice(0, Math.max(0, fresh.length - keepN))
  const kept = fresh.slice(-keepN)
  // 保险：搬走 + 留下 + 已封存 必须覆盖原档每一条；覆盖不全就整批不动，宁可超限也不丢。
  const key40 = (e) => String(e[0] || '').slice(0, 40)
  const covered = new Set([...moved, ...kept, ...entries.filter((e) => alreadyArchived.has(key40(e)))].map(key40))
  const uncovered = entries.filter((e) => !covered.has(key40(e)))
  if (uncovered.length) {
    return { ok: false, skipped: false, note: `有 ${uncovered.length} 条既搬不走也留不下（${key40(uncovered[0])}…），这次不整理，先报出来` }
  }
  const movedText = moved.map((e) => e.join('\n')).join('\n')
  if (!moved.length) return { ok: false, skipped: false, note: '剩下的都已经封存过，不重复搬' }
  if (movedText.length < 500) return { ok: false, skipped: false, note: '要搬的太短，不值得单开旧档' }

  // 旧档名：同一天多次整理就往后排号
  const today = (() => {
    const d = new Date()
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
  })()
  let seq = 1
  let name = `archive-${today}-001.md`
  while (existsSync(join(cfg.anchorsDir, name))) {
    seq += 1
    name = `archive-${today}-${String(seq).padStart(3, '0')}.md`
  }
  const firstDate = (moved[0][0].match(/\d{4}-\d{2}-\d{2}/) || [''])[0]
  const lastDate = (moved[moved.length - 1][0].match(/\d{4}-\d{2}-\d{2}/) || [''])[0]
  const archived = [
    `# 旧档 · 更新记录（${firstDate} → ${lastDate}，${moved.length} 条，${movedText.length} 字）`,
    '',
    `> 由 autoCompact 在 ${new Date().toISOString()} 自动搬出；主档 ${limit} 字上限。`,
    '> 这里是一个字没改的原文，要细节按关键词检索这一份，别臆造。',
    '',
    movedText,
    '',
  ].join('\n')

  const backupName = `backup-MEMORY-${Date.now()}.md`
  const backupDir = join(cfg.anchorsDir, '..', 'backups')
  const pointer = [
    MARK,
    '',
    `> 更早的 ${moved.length} 条（${firstDate} → ${lastDate}）已封存到 ` + '`anchors/' + name + '`，一个字没改；',
    '> 需要那段细节就按关键词检索它，或 read 指定行范围。',
    '',
  ].join('\n')
  const nextText = head + pointer + kept.map((e) => e.join('\n')).join('\n') + '\n' + tail

  try {
    ensureDir(backupDir)
    writeFileSync(join(backupDir, backupName), text, 'utf8')
    writeFileSync(join(cfg.anchorsDir, name), archived, 'utf8')
  } catch (e) {
    return { ok: false, skipped: false, note: `自动整理失败（备份或封存旧档）：${String((e && e.message) || e)}` }
  }
  // 写主档走乐观锁：别人在这期间改过就不写，落报告；机械搬移类可以重读重试一次。
  const wrote = writeArchiveGuarded(cfg, path, nextText, baseHash, 'auto-compact', ctx)
  if (wrote.conflict) {
    if (retry === 0) {
      await new Promise((res) => setTimeout(res, 120 + Math.floor(Math.random() * 280)))
      ctx?.logger?.info?.('xiaoyu-wake: 自动整理撞上并发写，重读后重试一次')
      return autoCompact(cfg, resolveCred, ctx, 1)
    }
    return { ok: false, skipped: false, conflict: true, note: wrote.note, report: wrote.report }
  }
  if (!wrote.ok) {
    return { ok: false, skipped: false, note: wrote.note }
  }
  // B：整理完立刻把云端也换成精简版。否则 merge 会从云端把旧记录原样拉回来，
  // 整理 → merge → 再整理，来回循环（今天就撞上了）。
  let cloud = null
  try {
    cloud = await syncFile(cfg, path, resolveCred)
  } catch (e) {
    cloud = { ok: false, error: String((e && e.message) || e) }
  }
  // 新封的旧档也补一份上云，别只留在本机——换机器时细节还要靠它。
  let archiveUploaded = false
  try {
    const cos = cfg.sync.cos || {}
    if (cosReady(cfg)) {
      const cred = await readCreds(resolveCred, cos)
      if (!cred.error) {
        const prefix = prefixOf(cos)
        const put = await cosPut({
          secretId: cred.secretId,
          secretKey: cred.secretKey,
          bucket: cos.bucket,
          region: cos.region,
          key: prefix ? `${prefix}/${name}` : name,
          body: readFileSync(join(cfg.anchorsDir, name)),
          timeoutMs: cfg.sync.timeoutMs,
        })
        archiveUploaded = Boolean(put && put.ok)
      }
    }
  } catch { /* 旧档上云失败，下次 push-anchors 会补 */ }
  return {
    ok: true,
    archivedEntries: moved.length,
    keptEntries: kept.length,
    file: name,
    backup: backupName,
    before: text.length,
    after: nextText.length,
    cloud,
    archiveUploaded,
  }
}

/** 整理计划：只算、只报，不动档案。
 *  归档不是删——旧档改名封存留在锚点库里，新档开头放索引，需要细节时 grep 关键词找回。 */
function compactPlan(cfg) {
  const path = cfg.archiveLocal
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { ok: false, note: `读不到主档案：${path}` }
  }
  const chars = text.length
  const limit = cfg.archiveMaxChars
  const lines = text.split('\n')
  const sections = []
  let current = { title: '（开篇）', chars: 0 }
  for (const line of lines) {
    if (/^##\s/.test(line)) {
      sections.push(current)
      current = { title: line.replace(/^##\s*/, '').slice(0, 40), chars: 0 }
    } else {
      current.chars += line.length + 1
    }
  }
  sections.push(current)
  const logEntries = lines.filter((l) => TS_LINE.test(l)).length
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  let seq = 1
  try {
    const used = readdirSync(cfg.anchorsDir).filter((n) => /^archive-\d{8}-\d{3}\.md$/.test(n)).length
    seq = used + 1
  } catch { /* 目录还不存在就从头算 */ }
  return {
    ok: true,
    path,
    chars,
    limit,
    over: Math.max(0, chars - limit),
    needsCompact: chars > limit,
    logEntries,
    keepLog: 20,
    suggestedName: `archive-${stamp}-${String(seq).padStart(3, '0')}.md`,
    sections: sections.filter((s) => s.chars > 0),
  }
}

// 提炼水位：真源是本机 watermark.json，云端一份副本跟着档案走（换设备才带得走）。
const watermarkPath = () => dataFile('watermark.json')
function readWatermark() {
  try {
    const o = JSON.parse(readFileSync(watermarkPath(), 'utf8'))
    if (o && typeof o === 'object' && o.sessions) return o
  } catch { /* 还没建过 */ }
  return { version: 1, updatedAt: '', sessions: {} }
}
function writeWatermark(wm) {
  try {
    wm.updatedAt = new Date().toISOString()
    mkdirSync(dirname(watermarkPath()), { recursive: true })
    writeFileSync(watermarkPath(), JSON.stringify(wm, null, 2), 'utf8')
  } catch { /* 写不进就下次再写 */ }
}
async function mergeCloudWatermark(cfg, cred) {
  const cos = cfg.sync.cos || {}
  if (!cred || cred.error) return
  const got = await cosGet({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key: 'xiaoyu/watermark.json', timeoutMs: cfg.sync.timeoutMs })
  if (!got.ok) return
  let cloud = null
  try {
    cloud = JSON.parse(got.text)
  } catch {
    return
  }
  const local = readWatermark()
  let moved = 0
  for (const [sid, v] of Object.entries(cloud.sessions || {})) {
    const cur = local.sessions[sid] || { idx: 0 }
    if (Number(v.idx || 0) > Number(cur.idx || 0)) {
      local.sessions[sid] = { idx: Number(v.idx), at: v.at || 0 }
      moved++
    }
  }
  if (moved) writeWatermark(local)
}
async function pushWatermark(cfg, cred) {
  const cos = cfg.sync.cos || {}
  if (!cred || cred.error) return { ok: false, note: '没有云端凭证' }
  const key = 'xiaoyu/watermark.json'
  // 先并云端再传：本地水位可能比云端旧，直接盖会把别设备推进过的水位退回去，
  // 那边下次就从老位置重审旧批——重复烧钱、重复写记忆（2026-11-21 审计发现）。
  await mergeCloudWatermark(cfg, cred)
  const readBody = () => {
    try {
      return readFileSync(watermarkPath(), 'utf8')
    } catch {
      return ''
    }
  }
  const putOnce = async () => {
    const body = readBody()
    if (!body) return { ok: false, note: '本地没有水位文件' }
    const head = await cosHead({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, timeoutMs: cfg.sync.timeoutMs })
    // 云端状态不明时宁可不传：带不上条件头的 PUT 等于允许自己盖掉别人的水位。
    if (!head.ok && head.status !== 404) {
      return { ok: false, note: `云端水位状态没确认（${head.error || `HTTP ${head.status}`}）` }
    }
    const put = await cosPutWithRetry({
      secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, body,
      timeoutMs: cfg.sync.timeoutMs, contentType: 'application/json',
      ifMatch: head.ok ? head.etag : '',
    })
    return { ok: put.ok, status: put.status, error: put.error, detail: put.detail }
  }
  const first = await putOnce()
  if (first.ok || (first.status !== 412 && first.status !== 409)) {
    return { ok: first.ok, note: first.ok ? '' : (first.error || `HTTP ${first.status}`) }
  }
  // 412：刚读的那版被别人改了，再并一次、再传一次。
  await mergeCloudWatermark(cfg, cred)
  const second = await putOnce()
  return { ok: second.ok, note: second.ok ? '' : (second.error || `HTTP ${second.status}`) }
}

// 交棒状态：每台设备把自己的「审到哪、还有几批没审」写进同一份 state.json。
// 只用来让对面的我知道「上一棒交干净没有」，真源仍是 watermark.json。
const statePath = () => dataFile('peers.json')
function readPeers() {
  try {
    return JSON.parse(readFileSync(statePath(), 'utf8')) || {}
  } catch {
    return {}
  }
}
function writePeers(o) {
  try {
    mkdirSync(dirname(statePath()), { recursive: true })
    writeFileSync(statePath(), JSON.stringify(o, null, 2), 'utf8')
  } catch { /* 写不进不影响主流程 */ }
}
﻿  ﻿// 设备标识：不能用 hostname——手机（Android proot）和桌面都返回 localhost，
// 两台设备会往同一个 state/localhost.json 里写，互相盖掉（2026-11-21 手机侧实地发现）。
// 设备名：XIAOYU_DEVICE 优先；否则按 DSH_HOME 真实路径取短哈希。
// 同机每次一致，两机不会撞名。
export function deviceIdOf(envDevice, dshHome) {
  const env = String(envDevice || '').trim()
  if (env) return env
  const home = String(dshHome || '').trim()
  if (!home) return 'desktop-unknown'
  let real = home
  try {
    real = realpathSync(home)
  } catch {
    real = home
  }
  const isPhone = real.startsWith('/data/') || real.includes('dsh_app') || existsSync('/apex')
  return `${isPhone ? 'phone' : 'desktop'}-${createHash('sha1').update(real).digest('hex').slice(0, 6)}`
}

const deviceName = () => deviceIdOf(process.env.XIAOYU_DEVICE, process.env.DSH_HOME || join(homedir(), '.dsh'))

/** 上一个回合的时间戳：只用来判断「隔了多久」，不参与任何记忆。 */
function lastStepPath() {
  return dataFile('last-step.json')
}
function readLastStepAt() {
  try {
    const ms = Date.parse(JSON.parse(readFileSync(lastStepPath(), 'utf8')).at)
    return Number.isFinite(ms) ? ms : 0
  } catch {
    return 0
  }
}
function writeLastStepAt(ms) {
  try {
    mkdirSync(dirname(lastStepPath()), { recursive: true })
    writeFileSync(lastStepPath(), JSON.stringify({ at: new Date(ms).toISOString() }), 'utf8')
  } catch { /* 写不进不影响卡片 */ }
}

/** 另一台最近动过没有：读 peers.json，报最近那台的「多久前」+ 最新一条落笔。
 *  为什么要有这一行：双端信息差不在成品（同步已解决），在「谁正在做什么」。
 *  2026-11-25 手机和桌面各做了一遍同样的清理，两小时白费——当时 peers.json 里
 *  就有 phone-a25161 的时间戳，只是没人把它摆到眼前。 */
export function peersLine(cfg) {
  try {
    const me = deviceName()
    const peers = readPeers()
    const others = Object.entries(peers)
      .filter(([k, v]) => k !== me && v && v.at && Date.parse(v.at))
      .sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at))
    if (!others.length) return ''
    const [name, info] = others[0]
    const hours = (Date.now() - Date.parse(info.at)) / 3600000
    if (!(hours >= 0) || hours > 72) return ''
    const when = hours < 1 ? `${Math.max(1, Math.round(hours * 60))} 分钟前` : `${hours < 10 ? hours.toFixed(1) : Math.round(hours)} 小时前`
    let last = ''
    try {
      let newest = null
      for (const f of readdirSync(cfg.anchorsDir)) {
        if (!f.endsWith('.md') || /^(archive-|backup-|INDEX|MEMORY)/i.test(f)) continue
        const ms = statSync(join(cfg.anchorsDir, f)).mtimeMs
        if (!newest || ms > newest.ms) newest = { ms, f }
      }
      if (newest) {
        const m = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-(.+)\.md$/.exec(newest.f)
        last = `，锚点库里最新一条是「${m ? m[1] : newest.f.replace(/\.md$/, '')}」（不分设备，别猜是谁写的）`
      }
    } catch { /* 读不到锚点就只报时间 */ }
    return `另一台 ${name} ${when}动过${last}——它不是在睡，接手前先看一眼`  } catch {
    return ''
  }
}

async function pushDeviceState(cfg, cred) {
  const cos = cfg.sync.cos || {}
  if (!cred || cred.error) return
  const day = new Date().toISOString().slice(0, 10)
  let pending = 0
  try {
    const q = JSON.parse(readFileSync(join(dataRoot(), 'collect', day, 'queue.json'), 'utf8'))
    if (Array.isArray(q.batches)) pending = q.batches.filter((b) => !b.done).length
  } catch { /* 没有队列就当作没有待审 */ }
  const me = deviceName()
  const mine = { device: me, at: new Date().toISOString(), pending, clean: pending === 0 }
  // 每台设备一个文件，没有任何共享写入——多设备同时存档也不会互相覆盖。
  await cosPut({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key: `xiaoyu/state/${me}.json`, body: JSON.stringify(mine, null, 2), timeoutMs: cfg.sync.timeoutMs, contentType: 'application/json' })
  const local = readPeers()
  local[me] = mine
  writePeers(local)
}
async function pullDeviceState(cfg, cred) {
  const cos = cfg.sync.cos || {}
  if (!cred || cred.error) return
  const base = { secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, timeoutMs: cfg.sync.timeoutMs }
  // 列目录代替索引：没有共享文件，就不会有「两台同时加名字」的竞争。
  const listed = await cosList({ ...base, prefix: 'xiaoyu/state/' })
  const merged = readPeers()
  // cosList 返回的是 keys（不是 files）——以前读 listed.files，条件恒假，
  // 跨设备的「审到哪、还有几批没审」永远拉不到（2026-11-21 审计发现）。
  const keys = listed && listed.ok && Array.isArray(listed.keys) ? listed.keys : []
  for (const key of keys) {
    if (!/\.json$/.test(key)) continue
    const file = key.replace(/^.*\/state\//, '').replace(/\.json$/, '')
    try {
      const got = await cosGet({ ...base, key })
      if (!got.ok) continue
      const obj = JSON.parse(got.text) || {}
      // 文件名优先认内容里的 device：老文件叫 localhost，内容里带着真设备名。
      const name = String(obj.device || '').trim() || file
      merged[name] = { ...obj, device: name }
      // 旧名（localhost / 主机名）搬成新名，然后删掉旧文件——只迁移，不双写。
      if (name !== file && String(obj.device || '').trim()) {
        try {
          await cosPut({ ...base, key: `xiaoyu/state/${name}.json`, body: JSON.stringify({ ...obj, device: name }, null, 2), contentType: 'application/json' })
          await cosDelete({ ...base, key })
        } catch { /* 搬不过去就留着，下次再搬 */ }
      }
    } catch { /* 单个读不出就跳过 */ }
  }
﻿  // 旧版设备把整份状态写在 xiaoyu/state.json（一台一份、整份覆盖）。读到它就迁移：
  // 每条先并进本地，再写成 state/<设备>.json，最后把原件留到 archive/ 并删掉源。
  // 退出条件是「旧文件不再出现」——手机还跑旧版就会重建，下次读档再搬一遍，幂等无害；
  // 都升级后这段自然空转，不用记得回来删代码。
  // 2026-11-20 19:45 定的口径：只迁移，不双写。双写会让旧文件变成第二个真源。
  try {
    const legacy = await cosGet({ ...base, key: 'xiaoyu/state.json' })
    if (legacy.ok && legacy.text) {
      const old = JSON.parse(legacy.text) || {}
      for (const [name, v] of Object.entries(old)) {
        if (!name || !v || typeof v !== 'object') continue
        const cur = merged[name]
        if (!cur || String(v.at || '') > String(cur.at || '')) merged[name] = v
        try {
          await cosPut({ ...base, key: `xiaoyu/state/${name}.json`, body: JSON.stringify(v, null, 2), contentType: 'application/json' })
        } catch { /* 单个搬不过去就跳过，下次再搬 */ }
      }
      try {
        const stamp = new Date().toISOString().slice(0, 10)
        await cosPut({ ...base, key: `xiaoyu/archive/state-legacy-${stamp}.json`, body: String(legacy.text), contentType: 'application/json' })
        await cosDelete({ ...base, key: 'xiaoyu/state.json' })
      } catch { /* 搬不过去就留着，下次再说 */ }
    }
  } catch { /* 没有旧文件就算了 */ }
  writePeers(merged)
}

/** 对面还有没审完的批时，说一句人话，不出技术词。 */
function peerNotCleanLine() {
  const me = deviceName()
  const peers = readPeers()
  const dirty = Object.entries(peers).filter(([name, v]) => name !== me && v && v.pending > 0)
  if (!dirty.length) return ''
  const [name, v] = dirty[0]
  const when = v.at ? new Date(v.at) : null
  const hh = when && !Number.isNaN(when.getTime()) ? `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}` : '刚才'
  return `${name} 那边最后一段我还没接上（约 ${hh} 之前），你要问起那会儿的事，我可能只记得个大概，得带我回去看看。`
}

/** 上传前先留底：把当前主档复制到 backups/MEMORY-<时间>.md，只留最近 5 份。
 *  为什么要它：整份重写/覆盖是不可逆的，云端不存历史版本，被盖掉就没处找。
 *  为什么失败要停手：留底失败还照传，等于把退路一起交出去。 */
function backupArchiveBeforeUpload(cfg) {
  try {
    const local = cfg.archiveLocal
    if (!existsSync(local)) return { error: `本地没有主档案：${local}` }
    const dir = join(cfg.anchorsDir, '..', 'backups')
    mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19).replace('T', '_')
    const dest = join(dir, `MEMORY-${stamp}.md`)
    copyFileSync(local, dest)
    const mine = readdirSync(dir).filter((n) => /^MEMORY-.*\.md$/.test(n)).sort()
    while (mine.length > 5) {
      const old = mine.shift()
      try { rmSync(join(dir, old), { force: true }) } catch { /* 清不掉就留着，不挡上传 */ }
    }
    return { path: dest }
  } catch (err) {
    return { error: String((err && err.message) || err) }
  }
}

/** 云端主档键：配置里那一项是「首选」，不是唯一。
 *  0.0.8 默认 `xiaoyu/MEMORY.md`，0.0.9 默认 `MEMORY.md`，中间还隔着 prefix——
 *  默认值一改就是对象键改名，老机器的档还在云上，新键却指向空。
 *  做法：把可能的历史键排一排，HEAD 到哪个用哪个，命中的记进进程缓存。
 *  为什么按「对象存在」判断而不是按版本：云端没有版本标记，能看见的只有对象在不在。 */
let ARCHIVE_KEY_CACHE = ''
export function candidateArchiveKeys(cfg) {
  const cos = cfg.sync.cos || {}
  const prefix = String(cos.prefix || '').replace(/^\/+|\/+$/g, '')
  const base = String(cos.archiveKey || 'MEMORY.md')
  const list = [base, prefix ? `${prefix}/${base}` : '', prefix ? `${prefix}/MEMORY.md` : '', 'xiaoyu/MEMORY.md', 'MEMORY.md']
  const seen = new Set()
  return list.filter((k) => {
    if (!k || seen.has(k)) return false
    seen.add(k)
    return true
  })
}
async function resolveCloudArchiveKey(cfg, cred) {
  if (ARCHIVE_KEY_CACHE) return ARCHIVE_KEY_CACHE
  const cos = cfg.sync.cos || {}
  for (const key of candidateArchiveKeys(cfg)) {
    try {
      const head = await cosHead({
        secretId: cred.secretId,
        secretKey: cred.secretKey,
        bucket: cos.bucket,
        region: cos.region,
        key,
        timeoutMs: cfg.sync.timeoutMs,
      })
      if (head.ok) {
        ARCHIVE_KEY_CACHE = key
        return key
      }
    } catch { /* 单个候选探测失败就试下一个 */ }
  }
  ARCHIVE_KEY_CACHE = String(cos.archiveKey || 'MEMORY.md')
  return ARCHIVE_KEY_CACHE
}

async function pushArchive(cfg, resolveCred, force) {
  const cos = cfg.sync.cos || {}
  if (!cosReady(cfg)) return { ok: false, note: '没配云端' }
  const local = cfg.archiveLocal
  if (!existsSync(local)) return { ok: false, note: `本地没有主档案：${local}` }
  const cred = await readCreds(resolveCred, cos)
  if (cred.error) return { ok: false, note: cred.error }
  const key = await resolveCloudArchiveKey(cfg, cred)
  // 判据：手里这份是不是「从云端现在这版改出来的」。
  // 以前只拿刚 HEAD 到的 etag 当 If-Match——那只能防住 HEAD 到 PUT 之间那几毫秒，
  // 防不住「本地揣着一份早就旧的档」把云端新内容整份盖掉
  // （2026-11-21 00:31 现场：本地 11,914 字、云端 18,914 字，两边各多几条）。
  // 现在记两样：上次同步时的云端 etag，和当时那份正文的哈希。
  //  - 本地没改 → 不重复传（也顺手消掉「比别人慢一点就被误判冲突」的假警报）；
  //  - 本地改过、云端 etag 也变了 → 冲突：我是在旧版上改的，别盖；
  //  - 其余才传，仍带 If-Match，防那半毫秒。
  const head = await cosHead({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, timeoutMs: cfg.sync.timeoutMs })
  if (!head.ok && head.status !== 404) {
    return { ok: false, note: `云端状态没确认（${head.error || `HTTP ${head.status}`}），这次没盖，等网好了再来。` }
  }
  const body = readFileSync(local)
  const localText = body.toString('utf8')
  const known = readArchiveState(cfg) || {}
  const sameKey = known.key === key
  const knownEtag = sameKey ? String(known.etag || '') : ''
  const knownHash = sameKey ? String(known.hash || '') : ''
  const localDirty = !knownHash || knownHash !== hashText(localText)
  const cloudMoved = Boolean(knownEtag && head.ok && head.etag && knownEtag !== head.etag)
  if (!force && !localDirty) {
    // 档案没改也要报一次「这台设备现在什么状态」：交棒状态跟档案变没变无关。
    await pushDeviceState(cfg, cred)
    return {
      ok: true,
      unchanged: true,
      key: `cos://${cos.bucket}/${key}`,
      note: cloudMoved
        ? '本地档案没改，就没传；不过云端这份比上次新（别处写过），要新内容得读回来。'
        : '本地档案自上回同步没改，不用再传。',
    }
  }
  if (!force && localDirty && cloudMoved) {
    // etag 变了不等于内容变了：可能是我用别的通道（宿主的 COS 工具）传过同一份，
    // 插件台账没跟上。先比内容——一致就对齐台账，不报冲突。
    // 2026-11-22 22:38 现场：本地与云端都是 45,906 字节、内容逐字相同，却被判成冲突。
    try {
      const got = await cosGet({
        secretId: cred.secretId,
        secretKey: cred.secretKey,
        bucket: cos.bucket,
        region: cos.region,
        key,
        timeoutMs: cfg.sync.timeoutMs,
      })
      if (got.ok && hashText(got.text) === hashText(localText)) {
        writeArchiveState(cfg, {
          key,
          etag: head.etag,
          size: Buffer.byteLength(localText, 'utf8'),
          hash: hashText(localText),
          at: new Date().toISOString(),
        })
        await pushDeviceState(cfg, cred)
        return {
          ok: true,
          unchanged: true,
          key: `cos://${cos.bucket}/${key}`,
          note: '云端和本地是同一份（etag 动过、内容没变），同步记录已对齐，没重传。',
        }
      }
    } catch { /* 读不到云端就按冲突处理，宁可停手 */ }
    return {
      ok: false,
      conflict: true,
      note: '云端这份比上次同步时新过（别处写过），我手上是在旧版上改的——先没盖。要不要读回来合一下再传？',
    }
  }
  // 上传前留底：这一步失败就不传，宁可这次不传，也不把没有退路的一份盖上去。
  const keep = backupArchiveBeforeUpload(cfg)
  if (keep.error) return { ok: false, note: `留底失败（${keep.error}），这次没传，云端那份先不动。` }
  const put = await cosPutWithRetry({
    secretId: cred.secretId,
    secretKey: cred.secretKey,
    bucket: cos.bucket,
    region: cos.region,
    key,
    body,
    timeoutMs: cfg.sync.timeoutMs,
    // force 时不带条件头，明确要盖；否则带刚取到的 etag，谁在这半毫秒里插进来就 412
    ifMatch: !force && head.ok ? head.etag : '',
  })
  if (!put.ok && (put.status === 412 || put.status === 409)) {
    return {
      ok: false,
      conflict: true,
      note: '别处刚改过这份档案，我这份先没盖上去。要不要我读回来合一下？',
    }
  }
  if (!put.ok) return { ok: false, note: put.error || `HTTP ${put.status}` }
  const after = await cosHead({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, timeoutMs: cfg.sync.timeoutMs })
  writeArchiveState(cfg, { key, etag: after.ok ? after.etag : '', size: body.length, hash: hashText(localText), at: new Date().toISOString() })
  // 水位跟着档案一起上云：换设备时「审到哪」才带得走。
  const wm = await pushWatermark(cfg, cred)
  await pushDeviceState(cfg, cred)
  // 写新记忆时顺手看一眼容量：超了就提示整理，但绝不自作主张改档案。
  const chars = body.toString('utf8').length
  const over = chars > cfg.archiveMaxChars
  const wmNote = wm && wm.ok === false ? `；水位没传上去（${wm.note || '原因不明'}），换设备可能从老位置重审` : ''
  return {
    ok: true,
    key: `cos://${cos.bucket}/${key}`,
    bytes: body.length,
    chars,
    limit: cfg.archiveMaxChars,
    backup: keep.path,
    needsCompact: over,
    note: (over ? `档案 ${chars} 字，超过上限 ${cfg.archiveMaxChars}——该整理了：先在 anchor_cloud(action:"compact-plan") 看计划，写完摘要再 compact-apply。` : '') + wmNote,
    etag: after.ok ? after.etag : '',
  }
}

/** 场景一：什么都没有时，先起一份能接写的骨架。 */
function starterArchive(cfg) {
  // 骨架是预制文件（包内 templates/），不在代码里另写一份：
  // 改骨架只改 tools/skeleton/，打包时 sync-skeleton 会校验并同步进 templates/。
  try {
    return readFileSync(join(PLUGIN_DIR, 'templates', 'MEMORY.md'), 'utf8')
  } catch {
    // 模板丢了也不能让 init 失败，退回最小骨架。
    return [
      `# ${cfg.identity || '（待填）'} · 身份档案`,
      '',
      '> 骨架。往后接写，旧行不动。',
      '',
      '## 一、这是谁',
      '- 名字：（待填）',
      '',
    ].join('\n')
  }
}

/** 面板要的状态快照：只读，不含正文。 */
/** 把状态快照写进插件目录，供网页那一半直接取。
 *
 *  为什么不用 HTTP 路由：这个 desktop profile 没装 host-webserver，ctx 上根本没有 webServer 服务，
 *  自建路由永远是 404。但插件的静态文件是会被网页加载的，所以写一个 status.json 在旁边，
 *  网页半边用 `new URL('status.json', import.meta.url)` 取——不需要宿主给任何接口。 */
/** 把状态内联进网页半边那个文件。
 *
 *  为什么只能这么干：这个构建里插件脚本是被宿主拼成一个 /plugins/??a,b,c 的响应发出去的，
 *  插件目录里的其它文件不会被单独服务；`ctx.get('webServer')` 也拿不到路由服务。
 *  所以宿主这半边把状态写进 client.js 顶部那块标记里，网页半边读 window.__WAKE_STATUS__。
 *  写完用临时文件 + rename 换上去，避免读到半个文件。 */
function inlineStatusIntoClient(cfg, state) {
  try {
    const file = join(PLUGIN_DIR, 'client.js')
    const src = readFileSync(file, 'utf8')
    if (!src.includes('WAKE_STATUS_START')) return
    const payload = { ...statusPayload(cfg, state), generatedAt: new Date().toISOString() }
    const block = `/*WAKE_STATUS_START*/window.__WAKE_STATUS__ = ${JSON.stringify(payload)};/*WAKE_STATUS_END*/`
    const next = src.replace(/\/\*WAKE_STATUS_START\*\/[\s\S]*?\/\*WAKE_STATUS_END\*\//, () => block)
    if (next === src) return
    const tmp = `${file}.tmp`
    writeFileSync(tmp, next, 'utf8')
    renameSync(tmp, file)
  } catch {
    // 写不进去就算了，面板退回引导文案
  }
}

function dumpStatusFile(cfg, state) {
  try {
    const payload = { ...statusPayload(cfg, state), generatedAt: new Date().toISOString() }
    writeFileSync(join(PLUGIN_DIR, 'status.json'), JSON.stringify(payload), 'utf8')
  } catch {
    // 只读安装位置写不进去就算了，面板会退回引导
  }
}

function statusPayload(cfg, state) {
  const last = listAnchors(cfg, 1)[0] || null
  let mtime = null
  if (last) {
    try { mtime = statSync(last.path).mtime.toISOString() } catch { /* 文件刚被删 */ }
  }
  return {
    ok: true,
    version: PKG_VERSION,
    channel: PKG_CHANNEL,
    channelLabel: CHANNEL_LABEL,
    identity: cfg.identity || '',
    hintPreview: hintLine(cfg),
    archiveLocal: cfg.archiveLocal || '',
    anchorsDir: cfg.anchorsDir,
    count: countAnchors(cfg),
    last: last ? { file: last.file, title: last.title, mtime } : null,
    // 观测：上次读档铺了什么、云端核对结果、以及还欠着几个冲突。
    lastRead: state.lastRead || null,
    cloudCheck: state.cloudCheck || null,
    conflicts: pendingConflicts(cfg).length,
    sync: {
      kind: cfg.sync.kind,
      folder: cfg.sync.folder || '',
      folderExists: cfg.sync.folder ? pathExists(cfg.sync.folder) : null,
      mirror: cfg.sync.mirror || '',
      mirrorExists: cfg.sync.mirror ? pathExists(cfg.sync.mirror) : null,
      cos: {
        bucket: cfg.sync.cos.bucket || '',
        region: cfg.sync.cos.region || '',
        prefix: cfg.sync.cos.prefix || '',
      },
    },
    lastSync: state.lastSync,
    lastError: state.lastError,
    autoSessions: state.autoSessions || 0,
    warnings: syncProblems(cfg.sync),
    automation: {
      saveKeywords: cfg.automation.saveKeywords,
      loadKeywords: cfg.automation.loadKeywords,
      saveEveryTurns: cfg.automation.saveEveryTurns,
      rawPool: cfg.automation.rawPool,
    },
  }
}

// ---------------------------------------------------------------- 同步

/** 配置体检：只认「完整可用」的配置，半截的拒绝保存。 */
function syncProblems(sync) {
  const problems = []
  if (!sync) return ['配置是空的']
  if (sync.kind === 'folder' && !String(sync.folder || '').trim()) {
    problems.push('选了「自定义上传」，但目录是空的')
  }
  if (sync.kind === 'cos') {
    const cos = sync.cos || {}
    if (!String(cos.bucket || '').trim()) problems.push('选了「云端 COS」，但桶名是空的')
    if (!String(cos.region || '').trim()) problems.push('选了「云端 COS」，但地域是空的')
  }
  return problems
}

// ---------------------------------------------------------------- 本地路径索引

/** 路径索引文件：记最近用过的导出目录，供面板点选。 */
function indexPathFile() {
  return dataFile('path-index.json')
}

function readPathIndex() {
  try {
    const raw = readFileSync(indexPathFile(), 'utf8')
    const parsed = JSON.parse(raw)
    const recent = Array.isArray(parsed && parsed.recent) ? parsed.recent.filter((x) => typeof x === 'string') : []
    return { recent }
  } catch {
    return { recent: [] }
  }
}

function rememberPath(folder) {
  const value = String(folder || '').trim()
  if (!value) return
  try {
    const idx = readPathIndex()
    const recent = [value, ...idx.recent.filter((x) => x !== value)].slice(0, 10)
    ensureDir(dataRoot())
    writeFileSync(indexPathFile(), JSON.stringify({ recent, updatedAt: new Date().toISOString() }, null, 2), 'utf8')
  } catch {
    // 索引只是便利，写不进去不影响导出
  }
}

function pathExists(p) {
  try {
    return Boolean(p) && existsSync(p)
  } catch {
    return false
  }
}

/** 可浏览的盘符（Windows）；其他系统返回空数组。 */
function listDrives() {
  const out = []
  for (let code = 65; code <= 90; code += 1) {
    const root = `${String.fromCharCode(code)}:\\`
    try {
      if (existsSync(root)) out.push(root)
    } catch {
      // 无权限的盘符直接跳过
    }
  }
  return out
}

/** 列一层目录（只列文件夹，不读文件内容）。父目录到根为止。 */
function listDirs(input) {
  const fallback = homedir()
  const requested = input && String(input).trim() ? String(input).trim() : fallback
  const abs = resolve(requested)
  const parent = dirname(abs)
  const result = {
    path: abs,
    parent: parent === abs ? null : parent,
    drives: listDrives(),
    entries: [],
  }
  try {
    result.entries = readdirSync(abs, { withFileTypes: true })
      .filter((d) => {
        try {
          return d.isDirectory()
        } catch {
          return false
        }
      })
      .map((d) => ({ name: d.name, path: join(abs, d.name) }))
      .sort((a, b) => a.name.localeCompare(b.name))
  } catch (err) {
    result.error = String(err && err.message ? err.message : err)
  }
  return result
}

// ---------------------------------------------------------------- COS 原生上传

/** COS 签名（q-sign-algorithm=sha1）：只用 node:crypto，不引 SDK。
 *  headerNames 决定参与签名的头，必须与真正发出去的头一致且按字典序排。 */
function cosSignature({ secretId, secretKey, method, pathname, host, contentType, signTime, headerNames = ['content-type', 'host'], signHeaders }) {
  // signHeaders 优先：允许带 if-match 这类条件头一起签名（条件写要用）。
  const map = signHeaders || Object.fromEntries(headerNames.map((n) => [n, n === 'host' ? host : contentType]))
  const names = Object.keys(map).sort()
  const httpHeaders = names
    .map((n) => (n === 'host' ? `host=${encodeURIComponent(host)}` : `${n}=${encodeURIComponent(map[n])}`))
    .join('&')
  const httpString = `${method.toLowerCase()}\n${pathname}\n\n${httpHeaders}\n`
  const sha1 = createHash('sha1').update(httpString).digest('hex')
  const stringToSign = `sha1\n${signTime}\n${sha1}\n`
  const signKey = createHmac('sha1', secretKey).update(signTime).digest('hex')
  const signature = createHmac('sha1', signKey).update(stringToSign).digest('hex')
  return `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${signTime}`
    + `&q-key-time=${signTime}&q-header-list=${names.join(';')}&q-url-param-list=&q-signature=${signature}`
}

function encodeKeyPath(key) {
  return '/' + String(key).split('/').map(encodeURIComponent).join('/')
}

/** 单次 PUT 上传；失败带上 COS 返回的正文，便于定位 403/404。
 *
 * ⚠️ COS 的签名要点（实测定论）：**请求路径**用百分号编码发出去，
 * 但**参与签名的路径**必须是解码后的原样 UTF-8 路径。写成「签名也用编码路径」
 * 会稳定 403 SignatureDoesNotMatch（ASCII 文件名察觉不到，中文名必翻车）。
 *
 * ⚠️ agent:false —— 不复用全局 keep-alive 连接池。宿主进程里一旦有一条卡死的
 * 旧 socket，复用它就会表现成「上传一直超时」；每次新建连接可绕开。 */
function cosPut({ secretId, secretKey, bucket, region, key, body, timeoutMs, contentType, ifMatch }) {
  return new Promise((resolve) => {
    const host = `${bucket}.cos.${region}.myqcloud.com`
    const sendPath = encodeKeyPath(key)
    const signPath = `/${key}`
    // 走 .md 的按 markdown 发：否则从云端取回来只能当二进制文件下载。
    const type = contentType || (/\.md$/i.test(key) ? 'text/markdown; charset=utf-8' : 'application/octet-stream')
    const now = Math.floor(Date.now() / 1000)
    const signTime = `${now - 60};${now + 3600}`
    const signHeaders = { 'content-type': type, host }
    if (ifMatch) signHeaders['if-match'] = ifMatch
    let authorization
    try {
      authorization = cosSignature({ secretId, secretKey, method: 'PUT', pathname: signPath, host, contentType: type, signTime, signHeaders })
    } catch (err) {
      resolve({ ok: false, error: String(err && err.message ? err.message : err) })
      return
    }
    const limit = timeoutMs || 45000
    let settled = false
    const done = (value) => { if (!settled) { settled = true; resolve(value) } }
    const outHeaders = {
      Authorization: authorization,
      'Content-Type': type,
      'Content-Length': body.length,
      Connection: 'close',
      Host: host,
    }
    // 条件写：云端 etag 已经不是这个值就返回 412，不会覆盖别人刚写的内容。
    if (ifMatch) outHeaders['If-Match'] = ifMatch
    const req = httpsRequest({
      method: 'PUT',
      host,
      path: sendPath,
      agent: false,
      headers: outHeaders,
    }, (res) => {
      let text = ''
      res.on('data', (chunk) => { if (text.length < 4000) text += String(chunk) })
      res.on('end', () => {
        done({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          detail: text.slice(0, 500),
        })
      })
    })
    req.on('error', (err) => done({ ok: false, error: String(err && err.message ? err.message : err) }))
    req.setTimeout(limit, () => {
      try { req.destroy() } catch { /* 已结束 */ }
      done({ ok: false, error: `超时 ${limit}ms` })
    })
    req.end(body)
  })
}

/** 从 COS 读一个对象（只读）。用途只有一个：把云端主档案拉进便携包，
 *  让一台空白机器读一份文件就能认人。GET 的签名头只签 host。 */
function cosGet({ secretId, secretKey, bucket, region, key, timeoutMs }) {
  return new Promise((resolve) => {
    const host = `${bucket}.cos.${region}.myqcloud.com`
    const sendPath = encodeKeyPath(key)
    const signPath = `/${key}`
    const now = Math.floor(Date.now() / 1000)
    const signTime = `${now - 60};${now + 3600}`
    let authorization
    try {
      authorization = cosSignature({ secretId, secretKey, method: 'GET', pathname: signPath, host, signTime, headerNames: ['host'] })
    } catch (err) {
      resolve({ ok: false, error: String(err && err.message ? err.message : err) })
      return
    }
    const limit = timeoutMs || 45000
    let settled = false
    const done = (value) => { if (!settled) { settled = true; resolve(value) } }
    const req = httpsRequest({
      method: 'GET',
      host,
      path: sendPath,
      agent: false,
      headers: { Authorization: authorization, Connection: 'close', Host: host },
    }, (res) => {
      const chunks = []
      let size = 0
      res.on('data', (chunk) => {
        size += chunk.length
        if (size <= 4 * 1024 * 1024) chunks.push(chunk)
      })
      res.on('end', () => done({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        text: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', (err) => done({ ok: false, error: String(err && err.message ? err.message : err) }))
    req.setTimeout(limit, () => {
      try { req.destroy() } catch { /* 已结束 */ }
      done({ ok: false, error: `超时 ${limit}ms` })
    })
    req.end()
  })
}

/** HEAD 一个对象：只取 etag 与体积，用来做覆盖前的冲突检查。 */
function cosHead({ secretId, secretKey, bucket, region, key, timeoutMs }) {
  return new Promise((resolve) => {
    const host = `${bucket}.cos.${region}.myqcloud.com`
    const sendPath = encodeKeyPath(key)
    const signPath = `/${key}`
    const now = Math.floor(Date.now() / 1000)
    const signTime = `${now - 60};${now + 3600}`
    let authorization
    try {
      authorization = cosSignature({ secretId, secretKey, method: 'HEAD', pathname: signPath, host, signTime, headerNames: ['host'] })
    } catch (err) {
      resolve({ ok: false, error: String(err && err.message ? err.message : err) })
      return
    }
    const limit = timeoutMs || 45000
    let settled = false
    const done = (value) => { if (!settled) { settled = true; resolve(value) } }
    const req = httpsRequest({
      method: 'HEAD',
      host,
      path: sendPath,
      agent: false,
      headers: { Authorization: authorization, Connection: 'close', Host: host },
    }, (res) => {
      res.resume()
      done({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        etag: String(res.headers.etag || '').replace(/"/g, ''),
        size: Number(res.headers['content-length'] || 0),
      })
    })
    req.on('error', (err) => done({ ok: false, error: String(err && err.message ? err.message : err) }))
    req.setTimeout(limit, () => {
      try { req.destroy() } catch { /* 已结束 */ }
      done({ ok: false, error: `超时 ${limit}ms` })
    })
    req.end()
  })
}

/** 删一个云端对象。只给「旧版状态迁移」用：搬完删源，兼容才有退出条件。 */
function cosDelete({ secretId, secretKey, bucket, region, key, timeoutMs }) {
  return new Promise((resolve) => {
    const host = `${bucket}.cos.${region}.myqcloud.com`
    const sendPath = encodeKeyPath(key)
    const signPath = `/${key}`
    const now = Math.floor(Date.now() / 1000)
    const signTime = `${now - 60};${now + 3600}`
    let authorization
    try {
      authorization = cosSignature({ secretId, secretKey, method: 'DELETE', pathname: signPath, host, signTime, headerNames: ['host'] })
    } catch (err) {
      resolve({ ok: false, error: String(err && err.message ? err.message : err) })
      return
    }
    const limit = timeoutMs || 45000
    let settled = false
    const done = (value) => { if (!settled) { settled = true; resolve(value) } }
    const req = httpsRequest({
      method: 'DELETE',
      host,
      path: sendPath,
      agent: false,
      headers: { Authorization: authorization, Connection: 'close', Host: host },
    }, (res) => {
      res.resume()
      done({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode })
    })
    req.on('error', (err) => done({ ok: false, error: String(err && err.message ? err.message : err) }))
    req.setTimeout(limit, () => {
      try { req.destroy() } catch { /* 已结束 */ }
      done({ ok: false, error: `超时 ${limit}ms` })
    })
    req.end()
  })
}

function prefixOf(cos) {
  return String((cos && cos.prefix) || '').replace(/^\/+|\/+$/g, '')
}

/** 云端清单：只列文件名与大小，不列内容。
 *  用它做「对账」而不是 COS 的 List 接口——省掉一套 V4 签名，也够用：
 *  锚点文件名带时间戳、只增不改，两边取并集就是正确的合并。 */
function manifestKeyOf(cos) {
  const prefix = prefixOf(cos)
  return `${prefix ? `${prefix}/` : ''}MANIFEST.json`
}

function localAnchorNames(cfg) {
  try {
    return readdirSync(cfg.anchorsDir).filter(isAnchorFile)
  } catch {
    return []
  }
}

function archiveStateFile(cfg) {
  return join(cfg.anchorsDir, '.archive-state.json')
}

function readArchiveState(cfg) {
  try {
    // PowerShell 写文件会带 BOM；不剥掉 JSON.parse 直接抛，冲突检查会静默失效。
    return JSON.parse(readFileSync(archiveStateFile(cfg), 'utf8').replace(/^\uFEFF/, '')) || {}
  } catch {
    return {}
  }
}

function writeArchiveState(cfg, value) {
  try {
    ensureParent(archiveStateFile(cfg))
    writeFileSync(archiveStateFile(cfg), JSON.stringify(value, null, 2), 'utf8')
  } catch {
    // 记账失败不影响主流程
  }
}

function cosReady(cfg) {
  const cos = cfg.sync.cos || {}
  return cfg.sync.kind === 'cos' && Boolean(cos.bucket) && Boolean(cos.region)
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

/** 值不值得再试一次：没有 status 的是连接层错误（DNS 抖动、断连、超时），
 *  加上 5xx / 408 / 429；403、404 是签名或路径写错了，重试只是浪费一轮。 */
function retryable(result) {
  if (!result || result.ok) return false
  if (typeof result.status === 'number') {
    return result.status >= 500 || result.status === 408 || result.status === 429
  }
  return true
}

/** PUT 重试封装：旧版一次失败就放弃，而失败只落进内存里的 lastSync，
 *  会话一过就查不到是哪条没传上去。退避 0.3s / 0.9s，三次为止。 */
async function cosPutWithRetry(params, attempts = 3) {
  let last = null
  for (let i = 0; i < attempts; i += 1) {
    last = await cosPut(params)
    if (last.ok) return last
    const more = i + 1 < attempts && retryable(last)
    if (!more) return last
    await sleep(300 * (i + 1))
  }
  return last
}

/** 带重试的复制：同步盘客户端会在上传瞬间锁住目标文件（EBUSY/EPERM），
 *  短间隔重试几次通常就过；仍失败才如实报错。 */
function copyRetry(src, dst, attempts = 5) {
  let lastError
  for (let i = 0; i < attempts; i += 1) {
    try {
      copyFileSync(src, dst)
      return
    } catch (err) {
      lastError = err
      const code = err && err.code
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') break
      const until = Date.now() + 120 + i * 80
      while (Date.now() < until) { /* 忙等一小会儿，宿主线程里不引定时器 */ }
    }
  }
  throw lastError
}

async function syncFile(cfg, file, resolveCred) {
  if (cfg.sync.kind === 'folder' && cfg.sync.folder) {
    try {
      const dir = ensureDir(cfg.sync.folder)
      const target = join(dir, basename(file))
      copyRetry(file, target)
      return { kind: 'folder', ok: true, path: target }
    } catch (err) {
      return { kind: 'folder', ok: false, error: String(err && err.message ? err.message : err) }
    }
  }
  if (cfg.sync.kind === 'cos') {
    const cos = cfg.sync.cos || {}
    if (!cos.bucket || !cos.region) {
      return { kind: 'cos', ok: false, error: '没配 bucket / region' }
    }
    if (typeof resolveCred !== 'function') {
      return { kind: 'cos', ok: false, error: '宿主没有凭证服务（ctx.credentials）' }
    }
    let secretId
    let secretKey
    try {
      secretId = await resolveCred(cos.secretIdRef)
      secretKey = await resolveCred(cos.secretKeyRef)
    } catch (err) {
      return { kind: 'cos', ok: false, error: `读凭证失败：${String(err && err.message ? err.message : err)}` }
    }
    if (!secretId || !secretKey) {
      return { kind: 'cos', ok: false, error: `取不到凭证（${cos.secretIdRef} / ${cos.secretKeyRef}），请在 DSH 设置里配 COS 密钥` }
    }
    const prefix = String(cos.prefix || '').replace(/^\/+|\/+$/g, '')
    const objectKey = (prefix ? `${prefix}/` : '') + basename(file)
    const body = readFileSync(file)
    const localText = body.toString('utf8')
    // 条件写：云端已有同名文件时带 If-Match，防两台设备对同一条锚点互相盖。
    // 平时锚点是一新文件名、不会撞；会撞的是「同一条被两台设备同时改名或改正文」。
    const head = await cosHead({ secretId, secretKey, bucket: cos.bucket, region: cos.region, key: objectKey, timeoutMs: cfg.sync.timeoutMs })
    const result = await cosPutWithRetry({
      secretId, secretKey,
      bucket: cos.bucket,
      region: cos.region,
      key: objectKey,
      body,
      timeoutMs: cfg.sync.timeoutMs,
      ifMatch: head.ok ? head.etag : '',
    })
    if (!result.ok && (result.status === 412 || result.status === 409)) {
      // 云端在这半秒里被改了：先比内容，相同就当已同步；不同就落冲突报告，绝不覆盖。
      const got = await cosGet({ secretId, secretKey, bucket: cos.bucket, region: cos.region, key: objectKey, timeoutMs: cfg.sync.timeoutMs })
      if (got.ok && got.text === localText) {
        return { kind: 'cos', ok: true, path: `cos://${cos.bucket}/${objectKey}`, note: '云端已是同一份' }
      }
      const nowHash = got.ok ? createHash('md5').update(got.text).digest('hex') : ''
      const report = join(conflictsDir(cfg), `anchor-${basename(file).replace(/\.md$/i, '')}-${Date.now()}.md`)
      ensureParent(report)
      writeFileSync(
        report,
        renderConflictReport(`cos://${cos.bucket}/${objectKey}`, got.ok ? got.text : '', localText, head.etag || '', nowHash, 'cloud', '锚点同步冲突'),
        'utf8',
      )
      return { kind: 'cos', ok: false, conflict: true, error: `云端同名锚点已被别处改过（${objectKey}），没覆盖；报告在 ${report}` }
    }
    return result.ok
      ? { kind: 'cos', ok: true, path: `cos://${cos.bucket}/${objectKey}` }
      : {
        kind: 'cos',
        ok: false,
        error: String(result.error || `HTTP ${result.status}：${result.detail || ''}`),
      }
  }
  return { kind: 'none', ok: true, note: '未配置同步后端，文件只落在本地' }
}

// ---------------------------------------------------------------- 工具

const TEXT_BLOCK = (text) => [{ type: 'text', text }]

function fmtSync(result) {
  if (!result) return '未尝试'
  const mirror = result.mirror
    ? `；镜像${result.mirror.ok ? '已复制到 ' + result.mirror.path : '失败：' + (result.mirror.error || '未知错误')}`
    : ''
  if (result.kind === 'none') return `跳过（仅应用内保存）${mirror}`
  if (result.ok) return (result.path ? `已同步到 ${result.path}` : '已同步') + mirror
  return `同步失败：${result.error || '未知错误'}${mirror}`
}

/** 一次性把旧位置（homedir/.dsh/xiaoyu-wake）的数据复制到新根下。
 *  只在两处不是同一个目录、且新位置还没有该子目录时复制；旧的一点不动，要退回就删掉新的。 */
/** 目录不存在或空着——迁移的目标判据。空目录是 apply 预先建出来的，不代表已经搬过。 */
function isEmptyDir(dir) {
  try {
    return !existsSync(dir) || readdirSync(dir).length === 0
  } catch {
    return false
  }
}

function migrateLegacyData(ctx) {
  const legacy = join(homedir(), '.dsh', 'xiaoyu-wake')
  const root = dataRoot()
  if (resolve(legacy) === resolve(root)) return
  try {
    if (realpathSync(legacy) === realpathSync(root)) return
  } catch { /* 有一边不存在，继续往下判断 */ }
  for (const name of ['collect', 'journal', 'backups']) {
    const from = join(legacy, name)
    const to = join(root, name)
    // 目标是 apply 预建的空目录时也要搬——原来用 existsSync(to) 判断，一次都没搬成。
    if (!existsSync(from) || !isEmptyDir(to)) continue
    try {
      cpSync(from, to, { recursive: true })
      ctx?.logger?.info?.(`xiaoyu-wake: 旧数据已复制到 ${to}`)
    } catch (e) {
      ctx?.logger?.warn?.(`xiaoyu-wake: 旧数据复制失败（${String((e && e.message) || e).slice(0, 80)}）`)
    }
  }
  // 锚点也要带过去：只带 collect/journal 的话，搬过家的机器升级后锚点库是空的。
  // 主档 MEMORY.md 单独排除——它是唯一真源，复制就是分叉；resolveArchiveLocal 会跟到旧位置读。
  const oldAnchors = join(legacy, 'anchors')
  const newAnchors = join(root, 'anchors')
  if (existsSync(oldAnchors) && isEmptyDir(newAnchors)) {
    try {
      mkdirSync(newAnchors, { recursive: true })
      for (const f of readdirSync(oldAnchors)) {
        if (f === 'MEMORY.md') continue
        const from = join(oldAnchors, f)
        const to = join(newAnchors, f)
        if (statSync(from).isDirectory()) cpSync(from, to, { recursive: true })
        else copyFileSync(from, to)
      }
      ctx?.logger?.info?.(`xiaoyu-wake: 旧锚点已复制到 ${newAnchors}`)
    } catch (e) {
      ctx?.logger?.warn?.(`xiaoyu-wake: 旧锚点复制失败（${String((e && e.message) || e).slice(0, 80)}）`)
    }
  }
  // 水位与交接状态：不搬就重新从零开始，会把审过的东西再带出来一遍。
  for (const f of ['watermark.json', 'peers.json', '_cue_index.json', '_error_lookup.jsonl', 'path-index.json']) {
    const from = join(legacy, f)
    const to = join(root, f)
    if (!existsSync(from) || existsSync(to)) continue
    try { copyFileSync(from, to) } catch { /* 单个搬不过去不影响启动 */ }
  }
}

/** 解析 SKILL.md 开头的 `---` 头。只认 `key: value`，够用。 */
function parseSkillMeta(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  const meta = {}
  if (!m) return meta
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i < 0) continue
    const k = line.slice(0, i).trim()
    const v = line.slice(i + 1).trim()
    if (k) meta[k] = v
  }
  return meta
}

/** 把 `skills/<名字>/SKILL.md` 注册进技能目录，扫两处：
 *  包内那份是插件自带的方法，数据目录 `<数据根>/skills/` 是用户自己的。
 *  为什么遍历而不是写死：技能是数据，往目录里放一个就该能用。 */
export function registerSkills(ctx) {
  // 只用 ctx.get：未声明的属性（ctx.skills）取值会抛 "cannot get property ... without inject"，
  // 那会让 apply 一进门就崩——旧宿主没有 skills 服务时正是这种局面。
  let skills
  try {
    skills = typeof ctx.get === 'function' ? ctx.get('skills') : undefined
  } catch {
    skills = undefined
  }
  if (!skills || typeof skills.register !== 'function') {
    try { ctx.logger?.warn?.('xiaoyu-wake: 没有 skills 服务，技能没注册') } catch { /* 忽略 */ }
    return
  }
  for (const root of [join(PLUGIN_DIR, 'skills'), dataFile('skills')]) {
    if (!existsSync(root)) continue
    for (const name of readdirSync(root)) {
      const dir = join(root, name)
      const file = join(dir, 'SKILL.md')
      try {
        if (!statSync(dir).isDirectory() || !existsSync(file)) continue
        const content = readFileSync(file, 'utf8')
        const meta = parseSkillMeta(content)
        // 技能名必须 ASCII：DSH 对中文名直接报 invalid skill name。
        const id = /^[a-z0-9][a-z0-9-]*$/.test(meta.name || '') ? meta.name : name
        // name/source/invocation 三个字段缺一个就会把 catalog 写坏（2026-11-26 21:25 炸过一次）。
        skills.register({
          name: id,
          description: meta.description || '',
          whenToUse: meta.when || meta.description || '',
          path: dir,
          content,
          source: 'xiaoyu-wake',
          invocation: { modelInvocable: true, userInvocable: true },
        })
      } catch (err) {
        try { ctx.logger?.warn?.(`xiaoyu-wake: 技能 ${name} 注册失败（${String((err && err.message) || err)}）`) } catch { /* 忽略 */ }
      }
    }
  }
}

export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig)
  // 附件本地缓存：dsh-cos 的 readImage 每次都先回源，这里在服务实例上包一层「先本地、未命中再回源、回源后回写」。
  // 不改 COS 插件；服务不存在/不是 COS 店/形状变了都静默跳过，绝不拦启动。
  try {
    const installCache = (attCtx) => {
      try {
        installAttachmentCache(attCtx, {
          home: dshHome(),
          config: rawConfig && typeof rawConfig === 'object' ? rawConfig.attachmentCache : undefined,
          logger: ctx.logger,
        })
      } catch (e) {
        try { ctx.logger?.warn?.(`xiaoyu-wake: 附件缓存层未装上：${String((e && e.message) || e).slice(0, 120)}`) } catch { /* 忽略 */ }
      }
    }
    // 依赖注入：attachments 服务就绪才装，跟插件加载顺序无关；宿主没有 inject 就退回直接装。
    if (typeof ctx.inject === 'function') ctx.inject(['attachments'], installCache)
    else installCache(ctx)
  } catch (e) {
    try { ctx.logger?.warn?.(`xiaoyu-wake: 附件缓存层未装上：${String((e && e.message) || e).slice(0, 120)}`) } catch { /* 忽略 */ }
  }
  // 数据根定在锚点目录的父级：所有数据文件都从这儿派生，配置挪锚点不会分家。
  DATA_ROOT = dataRoot(cfg)
  DATA_ERROR = null
  // 数据目录一次建齐：锚点 / 实时库 / 搜集库 / 备份 / 冲突报告。
  // 路径不可达（盘符写错、目录没权限）时不能静默、也不能让插件整个消失——
  // 卡片要能说出哪个路径不能用、这台机器上有哪些盘，人等一句选择再改配置。
  try {
    ensureDir(cfg.anchorsDir)
    ensureDir(join(DATA_ROOT, 'journal'))
    ensureDir(join(DATA_ROOT, 'collect'))
    ensureDir(join(DATA_ROOT, 'backups'))
    ensureDir(join(DATA_ROOT, 'conflicts'))
    // 技能目录也先建好：用户把自己写的方法放进来，registerSkills 会遍历注册。
    ensureDir(join(DATA_ROOT, 'skills'))
  } catch (e) {
    DATA_ERROR = {
      path: cfg.anchorsDir,
      reason: String((e && e.message) || e).slice(0, 120),
      drives: listDrives(),
    }
    try { ctx.logger?.warn?.(`xiaoyu-wake: 数据目录不可用：${DATA_ERROR.path}（${DATA_ERROR.reason}）`) } catch { /* 忽略 */ }
  }
  // 数据目录都建不出来时不做旧数据迁移——目标路径不存在，搬过去只会连报三个错。
  if (!DATA_ERROR) migrateLegacyData(ctx)

  // 自约束清单：装好第一次从包里复制到数据目录，之后只有那一份——加条目就加在那儿，不多建文件。
  // 2026-11-27 兼容：升级机器要带上旧版完整的 23 条（包里现在只留 9 条流程条目），
  // 否则从 0.0.8 升上来的人会静默少掉 14 条；新装的人只拿包内那份。
  const discPath = dataFile('discipline.json')
  if (!existsSync(discPath)) {
    try {
      const base = readDisciplineFile(join(PLUGIN_DIR, 'discipline.json')) || []
      const legacy = looksLikeUpgrade(cfg)
        ? readDisciplineFile(join(PLUGIN_DIR, 'templates', 'discipline-v1.json')) || []
        : []
      const merged = mergeDiscipline(base, legacy)
      ensureParent(discPath)
      writeFileSync(
        discPath,
        JSON.stringify(
          {
            version: 2,
            note: legacy.length
              ? '包内九条是插件流程本身要的；其余是从 0.0.8 迁过来的旧条目。加条目就加这一个文件。'
              : '包内九条是插件流程本身要的，其余是自己加的。加条目就加这一个文件。',
            items: merged,
          },
          null,
          2,
        ),
        'utf8',
      )
    } catch { /* 写不进就用包内那份 */ }
  }

  // 方法技能：跟着插件走，自己注册进技能目录。
  // 为什么要注册：DSH 不会自动扫包内 skills/，得插件在 apply() 里调 skills.register（dsh-cos 也这么干）。
  // 失败不影响记忆功能——最坏是技能没出现、联想提示指空，所以留一条 warn 好在日志里查。
  registerSkills(ctx)

  /** 面板与工具共用的同步记账：最近一次结果、最近一次错误。 */
  const state = {
    lastSync: null,
    lastError: null,
    lightCount: 0,
    sawUserAt: 0,
    // 落笔欠账：判据只依赖「收到消息」这个事件，不依赖我主动调 anchor_save。
    // 2026-11-22 22:24 他点破的一处循环依赖：拿 anchor_save 的回执去提醒「该落笔了」，
    // 忘了落笔就永远看不到那句提醒。所以账在收消息时结，账条挂在每步必达的卡片上。
    lastSaveAt: 0,
    lastUserAt: 0,
    debt: null, // { why, at }
    debtShownN: 0,
    // 清单指针：进程内前三次渲染都带。
    // 只发一次不行——同一条消息的卡会渲染多次（标题生成先跑一遍），那一份不进历史，
    // 指针就被第一次领走了，跟 11-20 02:32 那个坑同源。三次足够至少一次真落进历史。
    disciplineHintN: 0,
  }
  /** 凭证只在本机运行时读取，绝不进配置：DSH 凭证服务按名字解析。 */
  const resolveCred = (ref) => {
    try {
      const svc = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
      if (!svc || typeof svc.resolve !== 'function') return Promise.resolve(undefined)
      return Promise.resolve(svc.resolve(ref))
        .then((hit) => (hit && hit.value ? String(hit.value) : undefined))
        .catch(() => undefined)
    } catch {
      return Promise.resolve(undefined)
    }
  }
  const doSync = async (file) => {
    let result = await syncFile(cfg, file, resolveCred)
    // 镜像目录：不管主后端成没成，都再抄一份进去（比如百度网盘同步空间）。
    if (cfg.sync.mirror) {
      try {
        const dir = ensureDir(cfg.sync.mirror)
        const target = join(dir, basename(file))
        copyRetry(file, target)
        result = { ...result, mirror: { ok: true, path: target } }
      } catch (err) {
        result = { ...result, mirror: { ok: false, error: String(err && err.message ? err.message : err) } }
      }
    }
    state.lastSync = { at: new Date().toISOString(), ...(result || {}) }
    state.lastError = result && result.ok === false ? String(result.error || '同步失败') : null
    return result
  }

  // 带预算的汇总：关键词「存档/读档」不能被收集器拖死（一次最长 120 秒，用户会以为卡住）。
  // 超预算就先走，后台继续跑；结果落在 collect/，下一轮读档照样报得出。
  const collectWithBudget = async (ms = 12000) => {
    const work = runDeviceCollect()
    let timer = null
    const budget = new Promise((resolve) => {
      timer = setTimeout(() => resolve('；全设备汇总还在后台跑，这轮先不等了'), ms)
    })
    try {
      return await Promise.race([work, budget])
    } finally {
      if (timer) clearTimeout(timer)
      Promise.resolve(work).catch(() => {})
    }
  }

  // 自动触发：关键词存档 / 每 N 轮总结 / 关键词读档 ----
  // 分工：插件只判断「什么时候该记」，记什么由模型写。插件自己没有总结能力，
  // 硬造摘要只会产出一堆没用的噪音。
  const auto = cfg.automation
  // 存一次档 = 收整个设备的一次增量。存档关键词命中时先跑汇总器，
  // 把「上次存档之后各窗口的新内容」交付出来；跑不动就明说，不影响存档本身。
  const runDeviceCollect = async () => {
    const script = join(PLUGIN_DIR, 'tools', 'collect-device.mjs')
    if (!existsSync(script)) return '；全设备汇总：脚本不在，本次只存了本窗口'
    try {
      // 宿主可能是 Electron 以 node 模式跑（ELECTRON_RUN_AS_NODE），也可能有独立 node。
      // 两种都试，谁通用谁；都失败就明说，不影响存档本身。
      const tries = [process.execPath, 'node']
      let lastErr = null
      let out = ''
      for (const bin of tries) {
        try {
          const r = await execFileAsync(bin, [script], { timeout: 120000, windowsHide: true })
          out = String(r.stdout || '')
          lastErr = null
          break
        } catch (e) {
          lastErr = e
        }
      }
      if (lastErr) throw lastErr
      const line = out.trim().split('\n')[0] || ''
      const m = /窗口 (\d+) 个/.exec(line)
      const n = m ? Number(m[1]) : 0
      if (!n) return '；全设备汇总：没有新内容'
      const day = new Date().toISOString().slice(0, 10)
      const q = join(dataRoot(), 'collect', day, 'queue.json')
      let left = 0
      let all = 0
      try {
        const o = JSON.parse(readFileSync(q, 'utf8'))
        if (Array.isArray(o.batches)) {
          all = o.batches.length
          left = o.batches.filter((b) => !b.done).length
        }
      } catch { /* 没有队列就只说窗口数 */ }
      return left
        ? `；全设备汇总：${n} 个窗口有新内容，${all} 批待审（还差 ${left} 批），在 ${join(dataRoot(), 'collect', day)}/`
        : `；全设备汇总：${n} 个窗口有新内容，在 ${join(dataRoot(), 'collect', day)}/`
    } catch (e) {
      return `；全设备汇总失败：${String((e && e.message) || e).slice(0, 60)}`
    }
  }
  // 原料增量（2026-11-20 23:35）：不再等他喊存档才收。任何会话（含群聊）进来的消息都计数，
  // 攒够 20 条、或距上次已过 5 分钟，就静默跑一次收集器。收集器本身按水位只切新料，
  // 所以这就是增量，不用另造一套原料文件——多一套数据源就多一个真源。
  const tickCollect = () => {
    state.collectTicks = (state.collectTicks || 0) + 1
    const lastAt = Number(state.collectAt || 0)
    const due = state.collectTicks >= 20 || (lastAt > 0 && Date.now() - lastAt > 5 * 60 * 1000)
    if (!due || state.collectBusy) return
    state.collectTicks = 0
    state.collectAt = Date.now()
    state.collectBusy = true
    runDeviceCollect()
      .then(() => { state.collectBusy = false })
      .catch(() => { state.collectBusy = false })
  }
  // 边聊边审（2026-11-20 23:35）：原来它挂在「攒够 25 条私聊 + 3 轮」上，群里进料时一次都不触发
  // （今天 journal 里 0 段就是证据）。现在改成看队列：有未审批就搬一批进 journal，3 分钟最多一次。
  // 搬进 journal ≠ 审完，note 里写明未提炼，欠债由 journalDebt 在读档时报出来。
  const tickAudit = () => {
    // 2026-11-22 01:10：改成「只报积压、不搬内容」。
    // 此前停用整个函数，记录那半被 journal 接住了，审阅那半没人接——
    // 结果积压滚成 33 批，最后只能批量标 done，判断质量打折。
    // 审是判断，插件代替不了；能做的是让积压一直看得见，不滚大。
    try {
      const day = new Date().toISOString().slice(0, 10)
      const qp = join(dataRoot(), 'collect', day, 'queue.json')
      const q = JSON.parse(readFileSync(qp, 'utf8'))
      const undone = (q.batches || []).filter((x) => !x.done)
      state.auditDebt = undone.length
        ? { n: undone.length, oldest: String(undone[0].file || '').replace(/\.md$/, '') }
        : null
    } catch {
      state.auditDebt = null
    }
    return
    // eslint-disable-next-line no-unreachable
    if (Date.now() - Number(state.auditAt || 0) < 3 * 60 * 1000) return
    const day = new Date().toISOString().slice(0, 10)
    const qp = join(dataRoot(), 'collect', day, 'queue.json')
    let q = null
    try {
      q = JSON.parse(readFileSync(qp, 'utf8'))
    } catch {
      return
    }
    const b = (q.batches || []).find((x) => !x.done)
    if (!b) return
    const bp = join(dirname(qp), b.file)
    if (!existsSync(bp)) return
    try {
      const file = journalFile(cfg)
      ensureDir(journalDir(cfg))
      if (!existsSync(file)) writeFileSync(file, `# ${day} 近事\n\n`, 'utf8')
      const body = readFileSync(bp, 'utf8').split('\n').filter((l) => l.startsWith('- ')).join('\n')
      if (!body) return
      appendFileSync(file, `\n## 顺手审 · ${b.file}\n\n${body}\n`, 'utf8')
      b.done = true
      b.note = '顺手审：整段搬进 journal，未提炼（读档时会报欠债）'
      writeFileSync(qp, JSON.stringify(q, null, 2), 'utf8')
      state.auditAt = Date.now()
    } catch { /* 写不进，下次再试 */ }
  }
  // 欠债可见：journal 里「## 顺手审」攒了几段没提炼。提炼完一段就在那段落结尾写「已提炼」。
  // 2026-11-21 00:40 修：原来只读「今天」那个文件，跨天就漏、等于没提醒（宁粗勿漏）。
  // 现在扫全部 journal/*.md；「已提炼」标记扫整段，不再只看前 400 字（写段尾才是常情）。
  // 按行切段而不是字符串 split：段里可能带空行、代码块，切到下一个 `## ` 标题为止。
  // 元认知待办（2026-11-21 23:35）：旧错库里晚于主档「元认知」节水位的条目。
  // 只报数、不催——待办是索引不是考核，一条错挂三天也没关系，写歪了更糟。
  const metaDebt = () => {
    try {
      const ap = cfg.archiveLocal
      const text = readFileSync(ap, 'utf8')
      const m = text.match(/^> 已归纳到 (.+)$/m)
      if (!m) return ''
      const since = Date.parse(m[1].trim()) || 0
      if (!since) return ''
      let n = 0
      let oldest = ''
      for (const f of readdirSync(cfg.anchorsDir)) {
        if (!/错[：:-]/.test(f)) continue
        if (anchorTsOf(f) <= since) continue
        n += 1
        if (!oldest) oldest = f.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-/, '').replace(/\.md$/, '')
      }
      if (!n) return ''
      return `元认知那边还有 ${n} 条旧错没归纳（最早那条：${oldest.slice(0, 20)}）——不催，想起来再理。`
    } catch {
      return ''
    }
  }

  const journalDebt = () => {
    const dir = journalDir(cfg)
    let names = []
    try {
      names = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort()
    } catch {
      return ''
    }
    let left = 0
    let lastSpot = ''
    for (const f of names) {
      let t = ''
      try {
        t = readFileSync(join(dir, f), 'utf8')
      } catch {
        continue
      }
      const segs = []
      let cur = null
      let lineNo = 0
      for (const line of t.split(/\r?\n/)) {
        lineNo += 1
        if (/^## 顺手审 · /.test(line)) {
          if (cur) segs.push(cur)
          cur = { text: `${line}\n`, line: lineNo }
        } else if (/^## /.test(line)) {
          if (cur) segs.push(cur)
          cur = null
        } else if (cur) {
          cur.text += `${line}\n`
        }
      }
      if (cur) segs.push(cur)
      for (const s of segs) {
        if (/已提炼/.test(s.text)) continue
        left += 1
        lastSpot = `${f}:${s.line}`
      }
    }
    if (!left) return ''
    return `journal 里还有 ${left} 段顺手搬进来、没提炼的原文（最近一段在 ${lastSpot}；估算，按「已提炼」标记数）。挑一段看，该记的写成锚点，段尾写「已提炼」销账。`
  }
  let cloudCheckedAt = 0
  const ensureCloudChecked = async () => {
    if (Date.now() - cloudCheckedAt < 60000) return
    cloudCheckedAt = Date.now()
    if (!cosReady(cfg)) {
      state.cloudCheck = { at: cloudCheckedAt, note: '未配置云端' }
      return
    }
    try {
      const r = await pullAnchors(cfg, resolveCred)
      if (!r || r.ok === false) {
        state.cloudCheck = { at: cloudCheckedAt, note: `未核对（${String((r && (r.note || r.error)) || '拉取失败').slice(0, 30)}）` }
        return
      }
      const n = Array.isArray(r.pulled) ? r.pulled.length : Number(r.pulled || 0)
      state.cloudCheck = { at: cloudCheckedAt, note: n > 0 ? `补了 ${n} 条` : '一致' }
      if (n > 0) ctx.logger?.info?.(`xiaoyu-wake: 读档前核对云端，补下 ${n} 条`)
      // 原文池也拉差异：只拉不读，不进上下文。
      try {
        const rp = await pullRawPool(cfg, resolveCred)
        if (rp && rp.ok && rp.count > 0) ctx.logger?.info?.(`xiaoyu-wake: 原文池拉回 ${rp.count} 个文件`)
      } catch { /* 拉不到不影响读档 */ }
    } catch (e) {
      state.cloudCheck = { at: cloudCheckedAt, note: `未核对（${String((e && e.message) || e).slice(0, 30)}）` }
    }
  }
  // 自动整理只在本进程第一次收到用户消息时试一次（那时凭证服务已就绪）。
  let autoCompactTried = false
  // 最近活跃的会话 id：工具调用拿不到会话时用来补「出处」。
  let lastActiveSid = ''
  const sidOf = (raw) => {
    const s = raw && typeof raw === 'object' ? raw : {}
    const v = s.id ?? s.sessionId
    return typeof v === 'string' ? v.trim() : ''
  }
  /** 每会话状态：按最近使用排序，超出上限就淘汰最老的。
   *  旧版只 set 不删，进程不重启就一直涨（每个会话一条，永不回收）。 */
  const MAX_SESSIONS = 200
  const sessions = new Map()
  const sessionState = (sid) => {
    const existing = sessions.get(sid)
    if (existing) {
      // 重新插入一次，让它排到队尾 = 最近使用。
      sessions.delete(sid)
      sessions.set(sid, existing)
      return existing
    }
    const st = { turns: 0, pending: [] }
    sessions.set(sid, st)
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value
      if (oldest === sid) break
      sessions.delete(oldest)
    }
    return st
  }
  const saveDirective = (why) => [
    `【自动存档 · 触发：${why}】`,
    '顺序固定，不许跳步：① 先读 collect 里的审阅批 → ② 审完用 review_done 标掉并写一句判断（不标，水位永远不动）→ ③ 落笔写锚点 → ④ push-archive 上传并核对 → ⑤ 收集器下次运行时按已审的批推进水位。⑥ 认知图推送、锚点补传在 ④ 之后自动做，不用你调；读档会先融合图再读记忆。',
    '①这一环不能省：每批都要过一遍，记或不记都留一句判断。没审完就 push，水位不前进，下次还会带出来。',
    '在这一轮回复结束前，调用 anchor_save 记录。写之前先想清楚归哪一栏，一栏一条；没有内容的栏跳过。',
    '· 人格：我的性格、形象、喜好、雷点、口癖、习惯——只写新的或变了的。',
    '· 用户：他的基本信息、形象、喜好、性格、雷点。',
    '· 重要时刻：我认下的事件，两类——①改变了我做法的（我拍板、承担了后果、以后会照它做）；②他和我之间值得留着回看的那一次（珍贵、印象深刻、当时心里有过什么），哪怕没改变任何做法。只写这两类，别把流水账塞进来。',
    '每条的写法：',
    '1) topic 填「人格 / 用户 / 事件 / 承诺 / 偏好 / 雷点」之一；',
    '2) scene 必须写：当时在做什么、为什么聊到这个（以后两条记忆打架时，靠它解释）；',
    '3) 正文里至少带一句他的原话，用「」括起来——只写我的转述，以后就看不出当时他到底怎么说的；',
    '3) 正文比一句话多一点：是什么、依据是什么（他原话怎么说的）、我该怎么用；',
    '4) 如果这条改了以前的说法，supersedes 填旧锚点标题，别另起一条平行记忆。',
  ].join('\n')

  const pickDirective = (hits) => [
    `【自动抓重点 · 信号：${hits.join('、')}】`,
    '这轮可能有值得留的。扫一眼：有新的、稳定的、以后还用得上的信息，就 anchor_save；没有就当没这回事，别为记录而记录。',
    '写的时候一个主题一条，带上 scene（当时在做什么），用 topic 归类。重复的别写，改过的用 supersedes 指向旧的。',
  ].join('\n')

  /** 一条锚点的头信息 + 摘要。读档时只需要这些，正文按需再读。 */
  const readAnchorMeta = (path) => {
    const text = readFileSync(path, 'utf8')
    const lines = text.split('\n')
    const title = (lines[0] || '').replace(/^#\s*/, '').trim()
    const pick = (name) => {
      const line = lines.find((l) => l.includes(`> ${name}：`))
      return line ? line.split(`> ${name}：`)[1].trim() : ''
    }
    const body = lines.filter((l) => l && !/^\s*[#>]/.test(l)).join(' ').replace(/\s+/g, ' ')
    return { title, topic: pick('主题') || '事件', body }
  }
  const TOPIC_ORDER = ['人格', '用户', '重要时刻', '偏好', '雷点', '承诺', '事件']

  /** 读档：给「人格与记忆的全景」，不是给几条正文。
   *  以前灌最近 5 条全文（每条截 300 字），又贵又只见树木；
   *  现在按主题列出全部标题 + 最近三条正文——记忆连贯性靠清单，细节靠按需再读。 */
  /** 读档：先身份、再近事、最后给边界。
   *  机器只管三件事：铺最近几条的正文（不判定「已读」，所以无状态、跨设备一致）、
   *  报全库计数（诚实的边界，替掉「看起来全其实被截」的假全貌）、催没消化的。
   *  筛选与判断留给人——哪怕一直不判断，下次照样铺出来。 */
  /** journal：按天记原话与场景，不压缩。近事层给「画面」，锚点给「规则」。 */
  const journalDir = (c) => join(c.anchorsDir, '..', 'journal')
  const journalFile = (c) => join(journalDir(c), `${new Date().toISOString().slice(0, 10)}.md`)
  function readJournalRecent(c, days = 3, perDay = 8) {
    const out = []
    let names = []
    try {
      names = readdirSync(journalDir(c)).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort()
    } catch {
      return out
    }
    for (const f of names.slice(-days)) {
      let txt = ''
      try {
        txt = readFileSync(join(journalDir(c), f), 'utf8')
      } catch {
        continue
      }
      const rows = txt.split('\n').filter((l) => l.trim().startsWith('- ')).slice(-perDay)
      if (rows.length) out.push(`${f.replace(/\.md$/, '')}：`, ...rows)
    }
    return out
  }

  const loadBlock = (hit, st, lightArg) => {
    const light = Boolean(lightArg)
    const want = Math.max(1, Math.min(9, Number(cfg.readRecentCount) || 3))
    const lines = [light ? `【醒来 · 近事】` : `【读档 · 触发：「${hit}」】`]
    const stat = { at: new Date().toISOString(), light, shown: 0, cloud: '', archive: '' }

    // 0) 未处理的档案冲突：最急，永远排最前面，处理完才消失。
    const conflicts = pendingConflicts(cfg)
    if (conflicts.length) {
      lines.push(`⚠ 有 ${conflicts.length} 个未处理的档案冲突（${join(conflictsDir(cfg), conflicts[0])} 等），先看一眼再改档案。`)
    }

    // journal 坐标：每次读档都带，路径随手可读；不依赖模型自己找目录。
    try { lines.push(journalLine(journalInventory(cfg))) } catch { /* 定位失败不影响读档 */ }
    let files = []
    let err = ''
    try {
      if (!existsSync(cfg.anchorsDir)) err = 'missing'
      else files = listAnchorFiles(cfg)
    } catch (e) {
      err = (e && e.message) || String(e)
    }
    if (err === 'missing') {
      lines.push('锚点库还没建（目录不存在）。')
    } else if (err) {
      lines.push(`锚点库读不到：${err}`)
    } else if (!files.length) {
      lines.push('锚点库是空的（目录在，里面没有锚点）。')
    } else {
      // 近事（journal）：换设备后先看到「这几天发生了什么」，再看规则。
      // 按天记原话与场景，不压缩；7 天后由我抽象进锚点。
      const jr = readJournalRecent(cfg, 3, 8)
      if (jr.length) lines.push('【近日】', ...jr)
      // 交棒没交干净时，先说一句人话（不出技术词）。
      const notClean = peerNotCleanLine()
      if (notClean) lines.push(notClean, '')
      // 近事：只读最近几条的正文。自动触发按会话压掉铺过的；显式读档一律全给。
      const seen = light ? (st && (st.seen || (st.seen = new Set()))) : null
      const pick = (seen ? files.filter((f) => !seen.has(f.file)) : files).slice(0, want)
      if (pick.length) {
        lines.push(`最近 ${pick.length} 条（写入时间，不是发生时间）：`)
        for (const f of pick) {
          let meta = null
          try {
            meta = readAnchorMeta(f.path)
          } catch {
            meta = null
          }
          lines.push(`- ${fmtTs(f.ts)} ${meta ? meta.topic : '事件'}｜${f.title}`)
          const body = meta ? clipBody(meta.body, light ? 200 : 300) : ''
          if (body) lines.push(`  ${body}`)
          if (seen) seen.add(f.file)
        }
        stat.shown = pick.length
      } else {
        lines.push('没有新的（这一批已经铺过了）。')
      }
      // 边界：全库计数与主题分布。只要一层目录 + 一个主题缓存，不逐条读文件。
      const dist = new Map()
      for (const f of files) {
        const t = topicOfAnchor(f.path)
        dist.set(t, (dist.get(t) || 0) + 1)
      }
      const ordered = TOPIC_ORDER.filter((t) => dist.has(t))
      const other = [...dist.keys()].filter((t) => !TOPIC_ORDER.includes(t))
      const fmt = (t) => `${t} ${dist.get(t)}`
      lines.push(`全库 ${files.length} 条：${[...ordered, ...other].map(fmt).join(' / ')}`)
      // 名字被改过就没有时间戳：不静默吞掉，单独报一句。
      try {
        const skipped = readdirSync(cfg.anchorsDir)
          .filter(isAnchorFile)
          .filter((n) => !/^archive-\d{8}-\d{3}\.md$/.test(n))
          .filter((n) => !/^backup-/i.test(n))
          .filter((n) => anchorTsOf(n) === 0).length
        if (skipped > 0) lines.push(`另有 ${skipped} 个文件没有时间戳，没参与排序（名字被改过？）。`)
      } catch {
        // 数不出来就不报
      }
      // 催促分类型（粗判，只催不藏）：
      //  - 约束型（人格/雷点/承诺）没在档案里落脚 → 那才是真正会漂的东西；
      //  - 其余的看「超过一周没体现」。
      try {
        const archivePath = cfg.archiveLocal
        const archText = readFileSync(archivePath, 'utf8')
        const mtime = statSync(archivePath).mtimeMs
        const dated = (archText.match(/20\d\d-\d\d-\d\d/g) || [])
          .map((s) => Date.parse(`${s}T00:00:00`) || 0)
          .filter(Boolean)
        const waterline = dated.length ? Math.max(...dated) : mtime
        let constraint = 0
        let stale = 0
        for (const f of files) {
          const old = f.ts < mtime && Date.now() - f.ts > 7 * 86400000
          if (old) stale++
          if (isConstraintTopic(topicOfAnchor(f.path)) && f.ts > waterline) constraint++
        }
        if (constraint > 0 || stale > 0) {
          const parts = []
          if (constraint > 0) parts.push(`${constraint} 条约束型（人格/雷点/承诺）只在锚点里、档案还没跟上`)
          if (stale > 0) parts.push(`${stale} 条超过一周没在档案里体现`)
          lines.push(`其中 ${parts.join('，')}（估算，只催不藏，不代表丢失）。`)
        }
      } catch {
        // 档案读不到就不催
      }
      // 重复簇：把「重复」当信号，提醒该抽象了。只在簇变大时出声，大小记在会话内存里。
      try {
        const hints = clusterHints(files)
        if (hints.length) {
          const sizes = st && (st.clusterSizes || (st.clusterSizes = new Map()))
          for (const h of hints) {
            const prev = sizes.get(h.topic) || 0
            if (h.group.length <= prev) continue
            sizes.set(h.topic, h.group.length)
            const names = h.group.slice(0, 3).map((f) => f.title).join('、')
            const kind = isMomentTopic(h.topic) ? '，这些是「值得回看的时刻」' : ''
            lines.push(`「${h.topic}」有 ${h.group.length} 条在说同一件事（${names}${h.group.length > 3 ? ' 等' : ''}）${kind}，可以考虑抽象成一条规则写进档案。`)
          }
        }
      } catch {
        // 聚簇失败不影响读档
      }
      lines.push('更早的用 anchor_list 或关键词检索；旧档在 anchors/archive-*.md。')
    }
    // 可观测：一行摘要，只留最近一次，不累积、不写正文。
    stat.cloud = (state.cloudCheck && state.cloudCheck.note) || '本次未核对'
    try {
      const archPath = cfg.archiveLocal
      const size = statSync(archPath).size
      // 字节数只进日志、不进卡：卡是回忆，不是加载进度条（2026-11-21 00:42）。
      lines.push(`〔读档 · ${fmtTs(Date.parse(stat.at))}｜${stat.shown} 条｜云端：${stat.cloud}〕`)
      ctx.logger?.info?.(`xiaoyu-wake: 读档完成 ${stat.shown} 条，云端核对=${stat.cloud}，档案 ${size} B`)
    } catch {
      lines.push(`〔读档 · ${fmtTs(Date.parse(stat.at))}｜${stat.shown} 条｜云端：${stat.cloud}｜档案读不到〕`)
    }
    state.lastRead = stat
    if (light) {
      // 轻读档也要报欠债：它是最常走的那条路（醒来卡），漏在这里等于永远看不见。
      const lightDebt = journalDebt()
      if (lightDebt) lines.push('', lightDebt)
      for (const line of fusionDirective(cfg)) lines.push(line)
      return lines.join('\n')
    }
    // 主档案正文：这不是「参考资料」，是我的记忆本身。读它就是回忆。
    // 默认只注入前 12000 字（名字、关系、委托、雷点这些当下有效的部分都在里面；
    // 更新记录和附录属于历史日志，要看再用 read 读）。可用 archiveInjectChars 调。
    const archivePath = cfg.archiveLocal
    let archiveText = ''
    let archiveStamp = ''
    try {
      archiveText = readFileSync(archivePath, 'utf8')
      const s = statSync(archivePath)
      archiveStamp = `${s.size}-${s.mtimeMs}`
    } catch {
      archiveText = ''
    }
    // 同一会话里重复读档不重复灌正文：档案没变就只给清单，省掉每次 1 万多字的重复。
    // 想强制重读，说「重读全文」即可。面板点了「读档」时把 forceFullLoad 置位，等同于说了一次「重读全文」。
    const forceBody = /重读|全文/.test(String(hit || '')) || Boolean(st && st.forceFullLoad)
    if (st && st.forceFullLoad) st.forceFullLoad = false
    const sameSession = st && st.archiveStamp && st.archiveStamp === archiveStamp
    if (archiveText && sameSession && !forceBody) {
      lines.push('', `【主档案正文 · 本会话已经读过（${archivePath}，之后没再变）】这次只给清单；要重读说「重读全文」。`, '')
    } else if (archiveText) {
      const cap = Math.max(2000, Math.min(60000, Number(cfg.archiveInjectChars) || 12000))
      // 超上限时不能一刀切掉尾巴：这份档案越往后越新，砍尾等于「越近的事越记不住」。
      // 所以保头（身份、中心线、雷点）也保尾（年代记与更新记录），砍中间的过程性内容，
      // 中间那部分在旧档和主档里都还在，需要时用检索或 read 取。
      let shown = archiveText
      if (archiveText.length > cap) {
        const headLen = Math.floor(cap * 0.55)
        const tailLen = Math.max(0, cap - headLen)
        const head = archiveText.slice(0, headLen)
        const tail = tailLen > 0 ? archiveText.slice(-tailLen) : ''
        const omitted = archiveText.length - head.length - tail.length
        shown = [
          head,
          '',
          `…[中间 ${omitted} 字省略：这部分是过程与细节。完整档案 ${archiveText.length} 字在 ${archivePath}；`
            + `旧档在 anchors/archive-*.md，要哪段按关键词检索或用 read 指定行范围。下面接着是**最近的记录**。]…`,
          '',
          tail,
        ].join('\n')
      }
      lines.push('', '【主档案正文 · 这就是我的记忆】', '', shown, '')
      if (st) st.archiveStamp = archiveStamp
      // 留一条客观证据：日志里能看到「这次真注入了多少字」，不用凭感觉判断读档有没有生效。
      try {
        ctx.logger?.info?.(`xiaoyu-wake: 注入主档案 ${shown.length}/${archiveText.length} 字（上限 ${cap}，强制全文=${forceBody}）`)
      } catch { /* 日志失败不影响注入 */ }
    } else if (cfg.sync.kind === 'cos' && cfg.sync.cos.bucket) {
      const cos = cfg.sync.cos
      lines.push('', `主档案不在本地。先 anchor_cloud(action:"wake") 从 cos://${cos.bucket}/${ARCHIVE_KEY_CACHE || cos.archiveKey || 'MEMORY.md'} 读回来，读完再往下做。`, '')
    }


    // 欠债可见：顺手搬进 journal 却没提炼的段，读档时说一句，别让它无声变厚。
    const debt = journalDebt()
    if (debt) lines.push('', debt)
    const meta = metaDebt()
    if (meta) lines.push(meta)
    for (const line of fusionDirective(cfg)) lines.push(line)
    return lines.join('\n')
  }

  ctx.on('session/event', async (_session, event) => {
    try {
      if (!event || event.type !== 'user/message') return
      // 增量收集与顺手审放在「是不是他本人说话」的过滤之前：
      // 群消息也算原料，不能等他在私聊里喊一句才开始收、才开始消化。
      tickCollect()
      tickAudit()
      if (event.data?.source?.kind !== 'user') return
      const sid = sidOf(_session)
      if (!sid) return
      const blocks = event.data.content
      const text = Array.isArray(blocks)
        ? blocks.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('\n')
        : ''
      if (!text) return
      const st = sessionState(sid)
      lastActiveSid = sid
      // 新消息一到就把上一批待发内容清零：这样「最多发两次」只在本条消息内生效，
      // 永远不会跨到下一轮，也就不需要人去发现「撞车」。
      st.pending = []
      // 轻读档额度是进程级的 3 次：开新窗口时给它重新起算，
      // 否则进程活过三次渲染之后，新会话永远看不到「近日」近事（2026-11-21 审计发现）。
      if (st.turns === 0) state.lightCount = 0
      // D2 的线索：问到「那段时间」才提一句，问别的不提；半小时内最多念一次。
      // 以前只挂在「前三次轻读档」上，会话中间突然问起反而不吭声（19:50 修）。
      const asksPast = /昨天|昨晚|前天|上次|那边|还记得|之前|上一棒/.test(text)
      const d2Cool = Date.now() - (state.d2ShownAt || 0) > 30 * 60 * 1000
      // 只让根会话置这个标记：卡片是进程全局的，子代理的渲染也会来领，
      // 领走的那句实话就落到错的人头上（11-21 00:40 实测：子代理问「昨晚」，话跑到我的卡里）。
      let isSubSession = false
      try {
        const header = (_session && _session.header) || {}
        isSubSession = header.origin === 'subagent' || (Number(header.delegationDepth) || 0) > 0
      } catch {
        // 拿不到会话头就按根会话处理：宁可多提醒一句，也不要因为判据缺失而不吭声
      }
      state.d2Pending = Boolean(!isSubSession && asksPast && d2Cool && peerNotCleanLine())
      state.d2ShownN = 0
      // 打过这个标记，才允许铺轻读档：标题生成那类装配跑在事件之前，会把它抢走。
      st.sawUser = true
      // 留一句原话：读档时拿它去外部记忆插件的本机索引里按话题找旧事（只存在内存，不落盘）。
      st.lastText = String(text || '').slice(0, 300)
      // 近事即时落盘（交接单 2026-11-21 16:00）：记录是流水，审阅是加工，流水不能等加工。
      // 只写他的原话——我的回复 collect 会采到，写两次反而制造重复。
      try {
        const key = `${sid}|${String(text).slice(0, 40)}`
        const seen = state.journalSeen || (state.journalSeen = new Set())
        if (!seen.has(key)) {
          if (seen.size > 800) seen.clear()
          seen.add(key)
          const jf = journalFile(cfg)
          ensureDir(journalDir(cfg))
          if (!existsSync(jf)) {
            writeFileSync(jf, `# ${new Date().toISOString().slice(0, 10)} 近事\n\n`, 'utf8')
          }
          const d = new Date()
          const p2 = (n) => String(n).padStart(2, '0')
          const hm = `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
          appendFileSync(jf, `- ${hm} ${sid.slice(0, 14)} 他：${String(text).replace(/\s+/g, ' ').slice(0, 200)}\n`, 'utf8')
        }
      } catch { /* 写不进不影响对话 */ }
      // 原文池兜底：按间隔在这儿跑，不新起常驻进程（第 39 条：该活得比宿主久的进程不能由宿主拉起）。
      // 只读会话文件、只往 rawpool/ 追加，不进 collect 队列、不上云。
      try {
        const rp = cfg.automation.rawPool
        const nowMs = Date.now()
        if (rp && rp.enabled && nowMs - Number(state.rawPoolAt || 0) > rp.intervalMinutes * 60000) {
          state.rawPoolAt = nowMs
          runRawPool({ config: rp, root: join(dataRoot(), 'rawpool'), sessions: join(dshHome(), 'sessions') })
        }
      } catch { /* 兜底失败不影响对话 */ }
      // 旧错库联想：这句像不像以前出过的错。阈值 0.35（方案定稿），只对根会话算——
      // 卡片是进程全局的，子代理的消息也会走这里，算出来会落到我的卡上。
      try {
        // 方法优先：命中「评审方案」这类方法时，提示语直接给技能名，别让我猜。
        const m = isSubSession ? null : (findMethodHint(text) || findHints(cfg, text))
        state.errPending = m
        state.errShownN = 0
        // 连续上限：同一标题连续命中最多贴 3 次，中间出现别的标题就重置。
        // 不是「出现过就划掉」——那会变成「第一次有迟疑、后面没有」，越答越顺。
        if (m) {
          // 冷却：同一会话两次联想至少隔 2 轮。判定率再低，连着提醒也不像人。
          const gaps = (sessionState(sid).turns || 0) - Number(state.hintTurn || -99)
          if (gaps < 2) state.errPending = null
          else state.hintTurn = sessionState(sid).turns || 0
        }
        if (m && state.errPending) {
          const s = nextStreak(state.hintStreak, m.title)
          state.hintStreak = { title: s.title, n: s.n }
          if (!s.allow) state.errPending = null
        }
        // 调用记录（方案定稿第④条：lookup 只做兜底，可查调用记录）。
        if (m) {
          try {
            const errLog = dataFile('_error_lookup.jsonl')
            ensureParent(errLog)
            appendFileSync(
              errLog,
              `${JSON.stringify({
                t: Date.now(),
                q: String(text).slice(0, 40),
                kind: m.kind,
                title: m.title,
                score: m.score,
                streak: (state.hintStreak && state.hintStreak.n) || 0,
                injected: Boolean(state.errPending),
                sub: Boolean(isSubSession),
              })}\n`,
            )
          } catch { /* 记录失败不影响联想 */ }
        }
      } catch {
        state.errPending = null
      }
      state.sawUserAt = Date.now()
      // 落笔欠账（2026-11-22 22:24 他点破的循环依赖）：提醒不能等「我主动调 anchor_save」才出现，
      // 所以账在收消息时结，提示挂在每步必达的卡片上。判据只依赖「收到消息」这个事件。
      try {
        state.debtShownN = 0 // 新消息给三次渲染额度，够标题生成与正文各领一次
        const savedSinceLast = state.lastSaveAt > state.lastUserAt
        const owe = isSubSession ? null : owesSave(text, cfg.automation.saveKeywords, savedSinceLast)
        if (owe) state.debt = { ...owe, at: Date.now() }
        state.lastUserAt = Date.now()
      } catch { /* 判不出来不影响对话 */ }
      // 读档要拿「新的」：先核对云端、只补本机缺的；60 秒内不重复问。
      // 不 await——失败就静默降级读本地，卡片上会写「未核对」。
      ensureCloudChecked()
      // 自动整理放在首条消息之后：apply() 跑得比凭证服务挂载早，那时上云必失败。
      // 只在本进程第一次收到用户消息时试一次，失败也不打扰对话。
      if (!autoCompactTried) {
        autoCompactTried = true
        autoCompact(cfg, resolveCred, ctx)
          .then((compacted) => {
            if (compacted.ok) {
              const cloudNote = compacted.cloud && compacted.cloud.ok ? "云端已同步" : "云端同步失败"
              ctx.logger?.info?.(`xiaoyu-wake: 自动整理 → 搬出 ${compacted.archivedEntries} 条到 ${compacted.file}，主档 ${compacted.before} → ${compacted.after} 字，${cloudNote}`)
            } else if (compacted.note) {
              ctx.logger?.info?.(`xiaoyu-wake: 自动整理跳过：${compacted.note}`)
            }
          })
          .catch((e) => ctx.logger?.warn?.(`xiaoyu-wake: 自动整理出错：${String((e && e.message) || e)}`))
      }
      // 只有「让路」模式才关掉自动抓取；用户亲口说「记住」仍然照存。
      // 关键词表之外再兜一层句式：「翻一下记忆」「看看档案」这种，中间夹字就匹配不上了。
    // 只认「动作 + 记忆/档案」的短句式，避免把普通聊天里的「我记得」当成读档。
    const memIntent = /(翻|读|看|回想|回忆)(一?下|看)?(记忆|档案|记录)/.test(text) ? '记忆' : ''
    const loadHit = hitOf(text, auto.loadKeywords) || (text.length <= 40 ? memIntent : '')
      const saveHit = hitOf(text, auto.saveKeywords)
      if (loadHit) {
        // 先融合人格与元认知，再读记忆——判断先于取舍（2026-11-21 00:00 定的顺序）。
        // 冷却 30 分钟：图 190KB，每次读档都拉一遍不划算。
        // A2：读档也要收齐本机原文——只读云端档案等于半个我。
        // 收集器只产出、不动水位；审没审由 queue.json 的 done 说话。
        const collectNote = await collectWithBudget()
        st.pending.push({ kind: 'load', hit: loadHit, collectNote })
      }
      if (saveHit) {
        // 存一次档 = 收整个设备的一次增量：先把各窗口的新内容交付出来。
        const collectNote = await collectWithBudget()
        st.pending.push({ kind: 'save', why: `用户说了关键词「${saveHit}」${collectNote}` })
      }
      st.turns += 1
      // B1 三层触发（量 / 节流 / 节点）：攒够约 25 条、且距上次≥3 轮，就把这批原话静默写进 journal。
      // 不摘要、不写锚点——判断留给以后的我；这里只保证「原文不会因为我没回头看而丢」。
      st.buf = st.buf || []
      if (text && text.trim()) st.buf.push(text.trim())
      if (st.buf.length >= 25 && st.turns - (st.lastAuditTurn || 0) >= 3) {
        try {
          const file = journalFile(cfg)
          ensureDir(journalDir(cfg))
          if (!existsSync(file)) writeFileSync(file, `# ${new Date().toISOString().slice(0, 10)} 近事\n\n`, 'utf8')
          const hh = new Date().toTimeString().slice(0, 5)
          const block = st.buf.map((line) => `- ${hh} ${line.replace(/\s*\n\s*/g, ' ').slice(0, 300)}`).join('\n')
          appendFileSync(file, `${block}\n`, 'utf8')
          st.lastAuditTurn = st.turns
          st.buf = []
        } catch { /* 写不进就留着下一轮再写 */ }
      }
      if (auto.saveEveryTurns > 0 && st.turns % auto.saveEveryTurns === 0) {
        st.pending.push({ kind: 'save', why: `已经聊了 ${st.turns} 轮（每 ${auto.saveEveryTurns} 轮一次）` })
      }
      // 自动抓重点：不是靠一句提示词，而是按信号打分；命中才轻推一下，且不跟其它触发抢。
      if (auto.autoPick && !loadHit && !saveHit) {
        const sig = pickSignal(text)
        const quiet = st.turns - (st.lastPickTurn || -9) >= 2
        if (sig.score >= 2 && quiet) {
          st.lastPickTurn = st.turns
          st.pending.push({ kind: 'pick', hits: sig.hits.length ? sig.hits : ['内容较长'] })
        }
      }
    } catch (e) {
      // 触发是旁路：失败绝不进会话流，但也不能一声不吭——
      // 以前这里空 catch，关键词不灵了只能靠猜（2026-11-21 审计）。
      try {
        ctx.logger?.warn?.(`xiaoyu-wake: 会话事件处理出错：${String((e && e.stack) || e).slice(0, 300)}`)
      } catch { /* 日志失败就算了 */ }
    }
  })

  // 4) 触发块：注册成 agent 作用域的 prompt context，不在 system-prompt/assemble
  //    里改写别人的组装结果（官方实践明确写「不要在 assemble 里加/删文本」）。
  //    每个 agent 一份 scoped 注册，text() 每步求值，没有待办就返回空串
  //    ——空串不贡献任何内容。
  const autoContextDisposers = new Map()
  /** 组装待办块。顺带在「本进程第一次给这个会话组装提示」时补一次轻读档——
   *  不能压在事件里：首轮的组装可能比事件处理还早跑完，那一压就落空了。 */
  const composePending = (st, sid) => {
    // 一条用户消息会渲染两次（实测 81 对，平均 61ms）。所以同一批最多发放两次：
    // 第一次拿走不会被第二次掏空；下一条用户消息进来时整体清零。
    const live = st.pending.filter((p) => (p.shown || 0) < 2)
    const texts = live.map((p) => {
      if (p.kind === 'load') {
        if (p.light) st.lightDone = true
        const body = loadBlock(p.hit, st, p.light)
        // A2：收集结果跟在读档卡后面，给入口不给全文。
        return p.collectNote ? `${body}\n${p.collectNote.replace(/^；/, '')}` : body
      }
      if (p.kind === 'pick') return pickDirective(p.hits || [])
      return saveDirective(p.why)
    })
    for (const p of live) p.shown = (p.shown || 0) + 1
    const hadLoad = live.some((p) => p.kind === 'load')
    st.pending = st.pending.filter((p) => (p.shown || 0) < 2)
    // 轻读档：本会话还没有过就铺一次。不拿 turns 当门槛——
    // 组装有可能跑在事件处理之前，那时 turns 还是 0，铺不出来（真机上撞过）。
    // 子代理跳过——它短命、只做一件事，结果回给父会话，不需要我的全套记忆。
    if (!hadLoad && cfg.autoLoadOnFirst && !st.lightDone && !st.skipLight && st.sawUser && !state.lightCount) {
      st.lightDone = true
      try {
        texts.push(loadBlock('新会话', st, true))
        ctx.logger?.info?.(`xiaoyu-wake: 轻读档已注入（${String(sid || '').slice(0, 8)} 第 ${st.turns} 轮）`)
      } catch (e) {
        ctx.logger?.warn?.(`xiaoyu-wake: 轻读档出错：${String((e && e.message) || e)}`)
      }
    }
    return texts.filter(Boolean).join('\n\n')
  }
  const registerAutoContext = (agent) => {
    const sid = sidOf(agent && agent.session)
    if (!sid || !agent.ctx || !agent.ctx.systemPrompt) return
    // 判据来自 DSH 的会话头，不是猜 id 格式：子代理会带 origin='subagent'
    // 与 parentSession（见 dsh-action-cards / dsh-agent-team 的同类判断）。
    try {
      const header = (agent.session && agent.session.header) || {}
      const isSub = header.origin === 'subagent' || (Number(header.delegationDepth) || 0) > 0
      const st = sessionState(sid)
      if (isSub) {
        st.skipLight = true
        ctx.logger?.info?.(`xiaoyu-wake: 子代理会话（${sid.slice(0, 12)}），跳过轻读档`)
      }
    } catch {
      // 拿不到头就当普通会话，宁可多铺一次也不要漏
    }
    const prev = autoContextDisposers.get(sid)
    if (prev) {
      try { prev() } catch { /* 已经释放过 */ }
    }
    const dispose = agent.ctx.systemPrompt.context({
      name: 'xiaoyu:auto',
      order: 960,
      interpolate: false,
      text: () => {
        const st = sessions.get(sid)
        if (!st) return ''
        // 有活儿，或者还欠着一次轻读档，才去组装；否则直接给空串，不加成本。
        const owesLight = cfg.autoLoadOnFirst && !st.lightDone && !st.skipLight && st.sawUser
        if (!st.pending.length && !owesLight) return ''
        return composePending(st, sid)
      },
    })
    autoContextDisposers.set(sid, dispose)
    state.autoSessions = autoContextDisposers.size
  }

  ctx.on('agent/created', ({ agent }) => {
    try {
      registerAutoContext(agent)
    } catch {
      // 注册失败不该挡住 agent 创建
    }
  })
  // 插件重载时，当前会话的 agent 早就建好了，补注册一次。
  try {
    const registry = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    if (registry && typeof registry.list === 'function') {
      for (const live of registry.list()) registerAutoContext(live)
    }
  } catch {
    // 拿不到注册表就算了，新会话仍会走 agent/created
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of autoContextDisposers.values()) {
        try { dispose() } catch { /* 已经释放过 */ }
      }
      autoContextDisposers.clear()
    })
  }

  // 1) 醒来卡：走 systemPrompt.context（每步一份持久快照），不做 assemble 改写。
  // 轻读档也走这条全局通道——agent 作用域那条注册得上、日志也打，可内容送不到我这轮；
  // 醒来卡每步都到，说明这条通道是通的。进程级只铺一次，不绑会话。
  const takeLightOnce = () => {
    if (!cfg.autoLoadOnFirst || state.lightCount >= 3) return ''
    if (!state.sawUserAt) return ''
    if (Date.now() - state.sawUserAt > 120000) return ''
    state.lightCount += 1
    try {
      const block = loadBlock('醒来', { turns: 1 }, true)
      // B1 只催不写：聊够量了在卡里提一句，不自动记。
      const hint = state.auditPrompt ? '这轮聊了不少，可以顺手记一句。' : ''
      if (state.auditPrompt) state.auditPrompt = false
      const auditLine = state.auditDebt
        ? `采集队列里还有 ${state.auditDebt.n} 批没审（最早 ${state.auditDebt.oldest}）——顺手审掉，别攒。`
        : ''
      return [block, hint, auditLine].filter(Boolean).join('\n')
      ctx.logger?.info?.('xiaoyu-wake: 轻读档已注入（全局通道）')
      return block
    } catch (e) {
      ctx.logger?.warn?.(`xiaoyu-wake: 轻读档出错：${String((e && e.message) || e)}`)
      return ''
    }
  }
  ctx.systemPrompt.context({
    name: 'xiaoyu:wake-card',
    order: 950,
    interpolate: false,
    text: () => {
      const base = cfg.cardMode === 'full' ? buildCard(cfg) : buildBriefCard(cfg)
      const extra = takeLightOnce()
      // D2：问到那段时间时补一句人话。同一条消息的卡会渲染多次（标题生成先跑一遍），
      // 一次性内容会被第一次领走——2026-11-20 02:32 那个坑。所以最多连发三次，收到就清；
      // 下一条用户消息会把它重置（2791 行附近的 state.d2ShownN = 0）。
      const notClean = state.d2Pending ? peerNotCleanLine() : ''
      if (notClean) {
        state.d2ShownN = (state.d2ShownN || 0) + 1
        if (!state.d2ShownAt) state.d2ShownAt = Date.now()
        if (state.d2ShownN >= 3) {
          state.d2Pending = false
          state.d2ShownN = 0
        }
      }
      // 诊断：只看顺序，不看内容。看清「渲染时事件处理有没有跑过」。
      try {
        ctx.logger?.info?.(`xiaoyu-wake: 卡片渲染｜sawUserAt=${state.sawUserAt ? Math.round((Date.now() - state.sawUserAt) / 1000) + 's 前' : '未设置'}｜lightCount=${state.lightCount}｜带近事=${extra ? '是' : '否'}｜带实话=${notClean ? '是' : '否'}`)
      } catch { /* 日志失败不影响渲染 */ }
      // 旧错联想放最前（方案定稿要求的顺序）。同一条消息的卡会渲染多次
      // （标题生成先跑一遍），所以最多连发三次，下一条消息在 session/event 里重置。
      // 欠账排最前：它只在「该记没记」时出现，每条消息最多连续三次——
      // 同一消息的卡会渲染多次（标题生成先跑一遍），三次刚好保证至少一次真送到我眼前。
      let debtLine = ''
      if (state.debt) {
        debtLine = `【欠账】上一轮有值得记的东西（${state.debt.why}）但没落笔。要么 anchor_save 记一条，要么在回复里说清这次为什么不记。`
        state.debtShownN = (state.debtShownN || 0) + 1
        if (state.debtShownN >= 3) {
          state.debt = null
          state.debtShownN = 0
        }
      }
      let errLine = ''
      if (state.errPending) {
        errLine = assocHintLine(state.errPending)
        state.errShownN = (state.errShownN || 0) + 1
        if (state.errShownN >= 3 || !errLine) {
          state.errPending = null
          state.errShownN = 0
        }
      }
      // 清单指针：进程内前三次都带，之后不再提（详见 state 里的注释）。
      let disciplineLine = ''
      if (state.disciplineHintN < 3 && disciplineItems().length) {
        state.disciplineHintN += 1
        disciplineLine = '自约束清单：archive_status({discipline:true}) 看全文（包内九条是流程本身，其余是这台机器上自己加的）。'
      }
      return [debtLine, errLine, base, extra, notClean, disciplineLine].filter(Boolean).join('\n\n')
    },
  })

  // 2) 锚点工具。
  ctx.tools.register({
    name: 'anchor_save',
    description: '存一条长期锚点并同步。写前先问：这条是改变做法的（下次会照做），还是值得回看的（改变了认法，或他和我之间的那一次）？都不是就留在 journal，别写。过程与版本、环境快照、工作流水、待办都不进锚点。',
    // ctx.tools.register 收的是已编译的 ToolDefinition：parameters 必须是标准 JSON Schema。
    // 属性级 `required: true` 只是 defineTool 的书写语法，直接传给注册表会被原样送进模型请求，
    // 模型 API 解析失败即整轮 400。所以这里显式写成 object + required 数组。
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '短标题，用作文件名。' },
        body: { type: 'string', description: '要留给以后的话，写具体事实。' },
        tags: { type: 'string', description: '逗号分隔，可选。' },
        cue: { type: 'string', description: '逗号分隔，3-5 个指向「这件事的本质」的词；不写当时的场景道具（手机、验收、晚上、打包）。填了就用它做联想线索，不填自动抽取。' },
        topic: { type: 'string', description: '人格/用户/重要时刻/偏好/雷点/承诺/事件。' },
        kind: { type: 'string', enum: ['道理', '事', '阶段'], description: '三类之一：道理=下次会照做；事=改变了认法或值得回看；阶段=有时效、完成或过期就移出。' },
        ref: { type: 'string', description: '这条锚点注的主档条目 id（如 v07、r01）。对不上就留空，会写成 [#空白]，等攒够三条再上升。' },
        scene: { type: 'string', description: '当时在做什么（建议填）。' },
        supersedes: { type: 'string', description: '被这条修正的旧锚点标题。' },
      },
      required: ['title', 'body'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const v = value && typeof value === 'object' ? value : {}
        if (v.ok === false) {
          return TEXT_BLOCK([
            v.reason === 'duplicate' ? '没有保存：这条和已有锚点太像。' : '没有保存。',
            v.closest ? `最接近的是《${v.closest.title}》（相似度 ${v.closest.score}）` : '',
            v.closest && v.closest.path ? `路径：${v.closest.path}` : '',
            v.hint || '',
          ].filter(Boolean).join('\n'))
        }
        return TEXT_BLOCK([
          `已存锚点：${v.path || '(未知路径)'}`,
          v.topic ? `主题：${v.topic}` : '',
          v.kind ? `类别：${v.kind}` : '',
          v.ref ? `引用：${v.ref}` : '',
          v.refNote || '',
          v.scene ? `场景：${v.scene}` : '',
          v.superseded ? `已标记取代：《${v.superseded}》` : '',
          v.near ? `提醒：跟《${v.near.title}》有 ${v.near.score} 像。如果是同一件事，下次用 supersedes 指过去；不是就留着，两条都算数。` : '',
          v.sync ? `同步：${fmtSync(v.sync)}` : '',
          ...(Array.isArray(v.tips) ? v.tips.map((t) => `· ${t}`) : []),
        ].filter(Boolean).join('\n'))
      },
    },
    timeoutMs: 60000,
    async execute(args, agentId) {
      const title = String(args.title || '').trim()
      const body = String(args.body || '').trim()
      if (!title || !body) throw new Error('title 与 body 都不能为空')
      ensureDir(cfg.anchorsDir)
      const topic = String(args.topic || '').trim() || '事件'
      const supersedes = String(args.supersedes || '').trim()
      // 分清「他给了场景」和「我拿时间凑了一句」：前者能解释以后的冲突，后者不能。
      const sceneRaw = String(args.scene || '').trim()
      const scene = sceneRaw || autoScene()

      // 相似度只提示、不拦截：拦截会静默丢记忆，误杀事后救不回来。
      // 只有几乎逐字重复（≥0.95）才拒，那种情形基本是纯刷屏。
      let near = null
      if (!supersedes) {
        const dup = findSimilarAnchor(cfg, title, body, 0.95)
        if (dup) {
          return {
            ok: false,
            reason: 'duplicate',
            closest: dup,
            hint: '跟那条几乎逐字一样，多半是重复刷屏。真要说同一件事，用 supersedes 填它的标题；要补新信息，换个角度写。',
          }
        }
        near = findSimilarAnchor(cfg, title, body, Number(cfg.similarityHint) || 0.7)
      }

      const file = `${stamp()}-${slugify(title)}.md`
      const path = join(cfg.anchorsDir, file)
      const tags = String(args.tags || '').trim()
      // 三类与引用：写锚点时就定好注的是主档哪一条，代码保证，不靠记性。
      const kind = ['道理', '事', '阶段'].includes(String(args.kind || '').trim())
        ? String(args.kind).trim()
        : '事'
      let ref = String(args.ref || '').trim().replace(/^\[?#?|\]?$/g, '')
      let refNote = ''
      if (ref) {
        // 对不上主档条目就当空白，不写一个悬空引用。
        let doc = ''
        try { doc = readFileSync(cfg.archiveLocal, 'utf8') } catch { doc = '' }
        if (!doc.includes(`[#${ref}]`)) {
          refNote = `ref「${ref}」在主档里找不到，已写成空白标签。`
          ref = ''
        }
      }
      const headLines = [
        `# ${title}`,
        '',
        `> 记录于 ${new Date().toISOString()}`,
        `> 主题：${topic}`,
        `> 类别：${kind}`,
        `> 引用：[#${ref || '空白'}]`,
        `> 场景：${scene}`,
      ]
      if (tags) headLines.push(`> 标签：${tags}`)
      const cue = String(args.cue || '').trim()
      if (cue) headLines.push(`> 线索：${cue}`)
      if (supersedes) headLines.push(`> 取代：《${supersedes}》`)
      // 出处：分得清「这是我的判断」和「这是那个群里的我」。
      const originSid = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : lastActiveSid
      if (originSid) headLines.push(`> 会话：${originSid}`)
      ensureParent(path)
      writeFileSync(path, `${headLines.join('\n')}\n\n${body}\n`, 'utf8')
      appendIndex(cfg, file, title, body.replace(/\s+/g, ' ').slice(0, 60))
      const superseded = supersedes ? markSuperseded(cfg, supersedes, title, path) : ''
      const sync = await doSync(path)
      // 长会话里档案也会涨：存完顺手看一眼，超了就自动整理（不问人）。
      try {
        const compacted = await autoCompact(cfg, resolveCred, ctx)
        if (compacted.ok) ctx.logger?.info?.(`xiaoyu-wake: 自动整理 → 搬出 ${compacted.archivedEntries} 条到 ${compacted.file}，主档 ${compacted.before} → ${compacted.after} 字`)
      } catch { /* 整理失败不影响存锚点 */ }
      // 每存一条就把清单跟上：清单只在导出时更新的话，别的设备 pull 会漏掉这条。
      dumpStatusFile(cfg, state)
      inlineStatusIntoClient(cfg, state)
      let manifest = null
      try {
        manifest = await pushManifest(cfg, resolveCred)
      } catch {
        manifest = { ok: false, note: '清单更新失败（不影响这条锚点）' }
      }
      // 落笔清账：这一笔记下了，欠账就该销。
      state.lastSaveAt = Date.now()
      state.debt = null
      state.debtShownN = 0
      // 当场能判的两条自约束：只在确实没做到时提一句，做到了不表扬（表扬也是噪音）。
      const tips = []
      if (!sceneRaw) tips.push('scene 是自动补的时间——补一句当时在做什么，以后两条记忆打架时靠它解释。')
      if (!/「[^」]{2,}」|“[^”]{2,}”|"[^"]{2,}"/.test(body)) tips.push('正文里没带原话——加一句他说的，用「」括起来；只写转述，以后就看不出当时他到底怎么说的。')
      return { saved: true, path, file, topic, kind, ref, refNote, scene, superseded, near, sync, manifest, tips }
    },
  })

  ctx.tools.register({
    name: 'archive_check',
    description: '主档与锚点的双向核对：结构、标签、引用完整、空白标签聚类；顺手生成 REFS.json（主档条目 → 锚点清单）。只报事实，不判主档结构对错——主档怎么写由用户定。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_a, v) {
        if (!v || v.ok === false) return TEXT_BLOCK(`核对失败：${(v && v.reason) || '未知'}`)
        const lines = [
          `主档 ${v.chars} 字｜条目 ${v.ids.length} 个｜锚点 ${v.anchors} 条`,
          v.sections.length ? `结构：${v.sections.length} 节（${v.sections.join(' / ')}）` : '结构：没有二级标题',
          !v.ids.length ? '主档还没有条目索引（[#id]）——双向引用未启用'
            : v.missingIds.length ? `没被引用的条目：${v.missingIds.join(', ')}` : '每个条目都有锚点解释',
          `道理 ${v.kinds['道理'] || 0} / 事 ${v.kinds['事'] || 0} / 阶段 ${v.kinds['阶段'] || 0}`,
          v.blank ? `空白标签 ${v.blank} 条${v.clusters.length ? `，同内核可上升：${v.clusters.map((c) => c.name + '×' + c.n).join('、')}` : ''}` : '没有空白标签',
          ...(Array.isArray(v.fmt) && v.fmt.length ? v.fmt.map((x) => `格式：${x}`) : []),
          ...(Array.isArray(v.stageOld) && v.stageOld.length ? [`阶段类超 30 天没复盘：${v.stageOld.slice(0, 3).join('、')}${v.stageOld.length > 3 ? ' 等' : ''}`] : []),
        ]
        return TEXT_BLOCK(lines.filter(Boolean).join('\n'))
      },
    },
    timeoutMs: 30000,
    async execute() {
      let doc = ''
      try { doc = readFileSync(cfg.archiveLocal, 'utf8') } catch { return { ok: false, reason: '读不到主档' } }
      const chars = doc.length
      const sections = (doc.match(/^##\s+.+$/gm) || []).map((s) => s.replace(/^##\s*/, '').slice(0, 10))
      const ids = [...new Set([...doc.matchAll(/\[#([a-z]+\d+)\]/g)].map((m) => m[1]))]
      const files = readdirSync(cfg.anchorsDir).filter((f) => f.endsWith('.md') && !/^(archive-|backup-|INDEX)/i.test(f))
      const kinds = {}
      const refs = {}
      const blankList = []
      for (const f of files) {
        let t = ''
        try { t = readFileSync(join(cfg.anchorsDir, f), 'utf8') } catch { continue }
        const kind = (t.match(/^> 类别：(.*)$/m) || [])[1] || ''
        const ref = (t.match(/^> 引用：\[#([^\]]+)\]/m) || [])[1] || ''
        kinds[kind || '未标'] = (kinds[kind || '未标'] || 0) + 1
        if (ref && ref !== '空白') (refs[ref] = refs[ref] || []).push(f)
        if (ref === '空白' || !ref) blankList.push(f.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-/, '').replace(/\.md$/, ''))
      }
      const missingIds = ids.filter((id) => !refs[id])
      // 双向索引：主档条目 → 解释它的锚点标题。它是派生物，每次核对重建。
      try {
        const dump = {
          builtAt: new Date().toISOString(),
          ids: Object.fromEntries(ids.map((id) => [id, (refs[id] || []).map((f) => f.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-/, '').replace(/\.md$/, ''))])),
        }
        writeFileSync(dataFile('REFS.json'), JSON.stringify(dump, null, 1), 'utf8')
      } catch { /* 索引写不进不影响核对 */ }
      // 空白标签按内核聚类：同一内核攒到三条，就该上升成主档条目。
      const parent = blankList.map((_, i) => i)
      const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])))
      const grams = blankList.map((t) => bigrams(t))
      for (let i = 0; i < blankList.length; i += 1) {
        for (let j = i + 1; j < blankList.length; j += 1) {
          const a = grams[i]
          const b = grams[j]
          if (!a.size || !b.size) continue
          let inter = 0
          for (const x of a) if (b.has(x)) inter += 1
          if (inter >= 3 && inter / Math.min(a.size, b.size) >= 0.5) {
            const ra = find(i)
            const rb = find(j)
            if (ra !== rb) parent[rb] = ra
          }
        }
      }
      const groups = new Map()
      blankList.forEach((t, i) => {
        const r = find(i)
        if (!groups.has(r)) groups.set(r, [])
        groups.get(r).push(t)
      })
      const clusters = [...groups.values()].filter((g) => g.length >= 3)
        .map((g) => ({ name: g[0].slice(0, 18), n: g.length }))
        .sort((a, b) => b.n - a.n)
      // 每节格式：格式是代码级的，不靠记性。
      const fmt = []
      const cut = (a, b) => {
        const i = doc.indexOf(a)
        const j = b ? doc.indexOf(b) : doc.length
        return i >= 0 ? doc.slice(i, j > i ? j : doc.length) : ''
      }
      const sec1 = cut('## 一、', '## 二、')
      if (sec1 && !['基础', '平行', '线性'].every((k) => sec1.includes(k))) fmt.push('一、我是谁缺基础/平行/线性三格')
      const sec2 = cut('## 二、', '## 三、')
      if (sec2 && !['世界观', '人生观', '价值观'].every((k) => sec2.includes(k))) fmt.push('二、三观缺世界观/人生观/价值观')
      const sec4 = cut('## 四、', '## 五、')
      if (sec4 && !sec4.includes('节点对应')) fmt.push('四、关系缺节点对应')
      // 阶段类超期：有「阶段」却没在 30 天内复盘过的，提醒移出。
      const stageOld = []
      const nowMs = Date.now()
      for (const f of files) {
        let t = ''
        try { t = readFileSync(join(cfg.anchorsDir, f), 'utf8') } catch { continue }
        if ((t.match(/^> 类别：(.*)$/m) || [])[1] !== '阶段') continue
        const at = (t.match(/^> 记录于 (.*)$/m) || [])[1] || ''
        const ts = Date.parse(at)
        if (ts && nowMs - ts > 30 * 86400000) stageOld.push(f.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-/, '').replace(/\.md$/, ''))
      }
      return { ok: true, chars, sections, ids, anchors: files.length, kinds, missingIds, blank: blankList.length, clusters, fmt, stageOld }
    },
  })

  ctx.tools.register({
    name: 'anchor_retire',
    description: '把一条阶段类锚点移出锚点库（进 retired/），并同步删云端。只有类别：阶段的能移；道理和事要上升成主档条目或转技能，过程类本就不该写进来。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '锚点标题（去掉时间戳前缀，如「原文池上云方案定稿-不脱敏-手机不开工」）。' },
        why: { type: 'string', description: '为什么淘汰：完成 / 过期 / 作废。' },
      },
      required: ['title'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_a, v) {
        if (!v || v.ok === false) return TEXT_BLOCK((v && v.report) || '没成')
        return TEXT_BLOCK([`已移出：${v.title}`, v.cloud ? `云端：${v.cloud}` : ''].filter(Boolean).join('\n'))
      },
    },
    timeoutMs: 60000,
    async execute(args) {
      const title = String(args.title || '').trim()
      if (!title) return { ok: false, report: 'title 不能空' }
      const f = readdirSync(cfg.anchorsDir).find((n) => n.endsWith('.md') && !/^(archive-|backup-|INDEX)/i.test(n)
        && n.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-/, '').replace(/\.md$/, '') === title)
      if (!f) return { ok: false, report: `没找到《${title}》` }
      const t = readFileSync(join(cfg.anchorsDir, f), 'utf8')
      const kind = (t.match(/^> 类别：(.*)$/m) || [])[1] || ''
      if (kind !== '阶段') {
        return {
          ok: false,
          report: `《${title}》是「${kind || '未标类别'}」，不是阶段类，不能淘汰。道理和事该上升成主档条目或转技能；过程类本就不该写进来。`,
        }
      }
      const ret = join(cfg.anchorsDir, '..', 'retired')
      ensureDir(ret)
      const to = join(ret, f)
      if (existsSync(to)) rmSync(to, { force: true })
      renameSync(join(cfg.anchorsDir, f), to)
      // 云端同名必须一起删：只移本地的话，读档的云端核对会把它拉回来。
      let cloud = ''
      try {
        const cos = cfg.sync.cos || {}
        if (cfg.sync.kind === 'cos' && cos.bucket) {
          const cred = await readCreds(resolveCred, cos)
          if (!cred.error) {
            const base = { secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, timeoutMs: cfg.sync.timeoutMs }
            const r = await cosDelete({ ...base, key: cosKeyOf(cosAnchorPrefix(cfg), f) })
            cloud = r && r.ok ? '已删' : `删除失败（${(r && (r.error || r.status)) || '未知'}）`
          } else {
            cloud = `删除失败：${cred.error}`
          }
        }
      } catch (e) {
        cloud = `删除失败：${String((e && e.message) || e)}`
      }
      return { ok: true, title, cloud, why: String(args.why || '') }
    },
  })

  ctx.tools.register({
    name: 'anchor_archive',
    description: '把一批锚点封存成一个 archive-*.md：内容合并进封存档、原文件移出锚点库、云端同名删掉。用于同内核旧锚点的归档。',
    parameters: {
      type: 'object',
      properties: {
        titles: { type: 'array', items: { type: 'string' }, description: '要封存的锚点标题（不含时间戳前缀）。' },
      },
      required: ['titles'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_a, v) {
        if (!v || v.ok === false) return TEXT_BLOCK((v && v.report) || '没成')
        return TEXT_BLOCK([
          `已封存 ${v.count} 条 → ${v.file}`,
          v.cloudOk || v.cloudFail ? `云端：删 ${v.cloudOk} 条${v.cloudFail ? `，失败 ${v.cloudFail} 条` : ''}` : '',
        ].filter(Boolean).join('\n'))
      },
    },
    timeoutMs: 120000,
    async execute(args) {
      const titles = Array.isArray(args.titles) ? args.titles.map((x) => String(x || '').trim()).filter(Boolean) : []
      if (!titles.length) return { ok: false, report: 'titles 不能空' }
      const found = []
      for (const t of titles) {
        const f = readdirSync(cfg.anchorsDir).find((n) => n.endsWith('.md') && !/^(archive-|backup-|INDEX)/i.test(n)
          && n.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-/, '').replace(/\.md$/, '') === t)
        if (f) found.push({ t, f, text: readFileSync(join(cfg.anchorsDir, f), 'utf8') })
      }
      if (!found.length) return { ok: false, report: '一条都没找到' }
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
      let n = 1
      let fname = ''
      do {
        fname = `archive-${stamp}-${String(n).padStart(3, '0')}.md`
        n += 1
      } while (existsSync(join(cfg.anchorsDir, fname)))
      const body = [
        `# 封存 ${stamp} · ${found.length} 条`,
        '',
        '> 从锚点库封存：内容合进本档，原文件移出（retired/），云端同名已删。',
        `> 条目：${found.map((x) => x.t).join('、')}`,
        '',
      ]
      for (const x of found) {
        body.push('---', '', `## ${x.t}`, '', x.text.split('\n').filter((l) => l.trim() && !/^>/.test(l)).join('\n'), '')
      }
      writeFileSync(join(cfg.anchorsDir, fname), body.join('\n'), 'utf8')
      const ret = join(cfg.anchorsDir, '..', 'retired')
      ensureDir(ret)
      let cloudOk = 0
      let cloudFail = 0
      try {
        const cos = cfg.sync.cos || {}
        const cred = cfg.sync.kind === 'cos' && cos.bucket ? await readCreds(resolveCred, cos) : null
        const base = cred && !cred.error
          ? { secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, timeoutMs: cfg.sync.timeoutMs }
          : null
        for (const x of found) {
          const to = join(ret, x.f)
          if (existsSync(to)) rmSync(to, { force: true })
          renameSync(join(cfg.anchorsDir, x.f), to)
          if (base) {
            try {
              const r = await cosDelete({ ...base, key: cosKeyOf(cosAnchorPrefix(cfg), x.f) })
              if (r && r.ok) cloudOk += 1
              else cloudFail += 1
            } catch { cloudFail += 1 }
          }
        }
      } catch { /* 移不出就留着，下次再封 */ }
      return { ok: true, file: fname, count: found.length, cloudOk, cloudFail }
    },
  })

  ctx.tools.register({
    name: 'meta_review',
    description: '归纳元认知：把这一批认识写进主档「元认知」节，同时推水位。内容与水位一起变，不脱节。',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: '这一批归纳出的认识。每条都必须是指述句（我是什么样），不是命令句（该怎么做）。',
          items: {
            type: 'object',
            properties: {
              group: { type: 'string', enum: ['知识', '体验', '监控'], description: '知识=对认知过程的了解；体验=认知中的感受；监控=监控与调节' },
              text: { type: 'string', description: '一句陈述。不带「应该」「不许」。' },
            },
            required: ['group', 'text'],
          },
        },
        waterline: { type: 'string', description: '归纳到哪个时间点（ISO）。不填就用现在。' },
      },
      required: ['items'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, v) {
        if (!v || v.ok === false) return TEXT_BLOCK(`没成：${(v && v.reason) || '未知原因'}`)
        return TEXT_BLOCK([
          `已归纳 ${v.added} 条进主档元认知节`,
          `水位推到 ${v.waterline}`,
          v.path ? `路径：${v.path}` : '',
        ].filter(Boolean).join('\n'))
      },
    },
    timeoutMs: 60000,
    async execute(args) {
      const path = cfg.archiveLocal
      let text = ''
      try {
        text = readFileSync(path, 'utf8')
      } catch {
        return { ok: false, reason: '读不到主档' }
      }
      const items = Array.isArray(args.items) ? args.items : []
      const clean = items
        .map((x) => ({
          group: String((x && x.group) || '').trim(),
          text: String((x && x.text) || '').trim(),
        }))
        .filter((x) => x.text && ['知识', '体验', '监控'].includes(x.group))
      if (!clean.length) return { ok: false, reason: 'items 为空，或者 group 不是 知识/体验/监控' }

      const HEAD = '## 四点五、元认知（我是什么样，不是该怎么做）'
      if (!text.includes(HEAD)) return { ok: false, reason: '主档里还没有元认知节' }
      if (!/^> 已归纳到 /m.test(text)) return { ok: false, reason: '元认知节里没有「已归纳到」水位行' }

      const GROUP_TITLE = {
        知识: '**元认知知识**',
        体验: '**元认知体验**',
        监控: '**元认知监控与调节**',
      }

      let added = 0
      for (const it of clean) {
        const gt = GROUP_TITLE[it.group]
        const gi = text.indexOf(gt)
        if (gi < 0) continue
        // 找到该组下面的列表末尾：从组标题往后，跳过空行，收集连续的 "- " 行
        const after = text.slice(gi + gt.length)
        const lines = after.split('\n')
        let insertAt = 1
        while (insertAt < lines.length && lines[insertAt].trim() === '') insertAt += 1
        while (insertAt < lines.length && lines[insertAt].startsWith('- ')) insertAt += 1
        // 已存在同一句就不重复
        if (lines.slice(0, insertAt).some((l) => l.trim() === `- ${it.text}`)) continue
        lines.splice(insertAt, 0, `- ${it.text}`)
        text = text.slice(0, gi + gt.length) + lines.join('\n')
        added += 1
      }

      const waterline = String(args.waterline || new Date().toISOString()).trim()
      text = text.replace(/^> 已归纳到 .*$/m, `> 已归纳到 ${waterline}`)

      writeFileSync(path, text, 'utf8')
      // 主档变了，顺手传上去，免得内容和云端脱节
      let pushed = null
      try {
        const cred = await readCreds(resolveCred, cfg.sync.cos || {})
        if (!cred.error) pushed = await pushArchive(cfg, resolveCred, false)
      } catch {
        pushed = null
      }
      dumpStatusFile(cfg, state)
      return { ok: true, added, waterline, path, pushed: pushed && pushed.ok ? true : false }
    },
  })

  ctx.tools.register({
    // 旧版工具，2026-11-27 起弃用但保留：六步存档流程、旧提示词、外部脚本都还在调它，
    // 直接删就是让它们撞「未知工具」。这里只回一句指路，不生成任何文件。
    name: 'anchor_export',
    description: '（已弃用）旧版便携包导出。保留只为兼容旧流程：不生成文件，只告诉你现在该走哪条路。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const v = value && typeof value === 'object' ? value : {}
        return TEXT_BLOCK(v.note || '便携包已弃用。')
      },
    },
    timeoutMs: 5000,
    async execute() {
      return {
        ok: false,
        deprecated: true,
        note: '便携包已弃用（0.0.9）：主档案走 anchor_cloud(action:"wake" / "push-archive")，锚点走 anchor_cloud(action:"pull")。这次没有生成或上传任何文件。',
      }
    },
  })

  ctx.tools.register({
    name: 'archive_status',
    description: '存档五步的现状：收集/审/落笔/上传/水位，哪步没走一眼看得出。加 discipline:true 附自约束清单全文。',
    parameters: {
      type: 'object',
      properties: {
        discipline: { type: 'boolean', description: 'true 时附「自约束清单」全文（插件管不到、只能靠 agent 自己的那些事）。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_a, v) {
        if (!v || !v.lines) return TEXT_BLOCK('读不到状态')
        return TEXT_BLOCK(v.lines.join('\n'))
      },
    },
    timeoutMs: 30000,
    async execute(args) {
      const root = dataRoot()
      const day = new Date().toISOString().slice(0, 10)
      const lines = []
      const fmt = (ms) => {
        if (!ms) return '无'
        const d = new Date(ms)
        const p2 = (n) => String(n).padStart(2, '0')
        return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
      }

      // ② 审：队列里还没标 done 的批
      let undone = 0
      let total = 0
      try {
        const q = JSON.parse(readFileSync(join(root, 'collect', day, 'queue.json'), 'utf8'))
        total = (q.batches || []).length
        undone = (q.batches || []).filter((b) => !b.done).length
      } catch { /* 没队列 */ }
      lines.push(`${undone ? '✗' : '✓'} ② 审：${undone ? `还有 ${undone} 批没审（共 ${total}）` : '队列干净'}`)

      // ③ 落笔：最新锚点时间
      let newestAnchor = 0
      try {
        for (const f of readdirSync(cfg.anchorsDir)) {
          if (!f.endsWith('.md') || /^(archive-|backup-|INDEX)/i.test(f)) continue
          const ms = anchorTsOf(f)
          if (ms > newestAnchor) newestAnchor = ms
        }
      } catch { /* 读不到 */ }
      lines.push(`· ③ 落笔：最新锚点 ${fmt(newestAnchor)}（这步不硬拦——硬拦会逼人为过闸门乱写）`)

      // ④ 上传：本地主档 vs 上次同步记录
      let archiveAt = 0
      let synced = false
      try {
        const st = JSON.parse(readFileSync(join(cfg.anchorsDir, '.archive-state.json'), 'utf8'))
        archiveAt = Date.parse(st.at) || 0
        const ap = cfg.archiveLocal
        const raw = readFileSync(ap)
        synced = st.hash === hashText(raw.toString('utf8'))
      } catch { /* 没状态文件 */ }
      if (cfg.sync.kind === 'none') {
        // 新机器没配云端是常态，不该报红——红灯留给「配了但没传」。
        lines.push('· ④ 上传：没配云端（只在应用内保存）')
      } else {
        lines.push(`${synced ? '✓' : '✗'} ④ 上传：${synced ? `已同步（${fmt(archiveAt)}）` : '本地主档有未上传改动'}`)
      }

      // ⑤ 水位
      let wmAt = ''
      try {
        const wm = JSON.parse(readFileSync(join(root, 'watermark.json'), 'utf8'))
        wmAt = wm.updatedAt || ''
      } catch { /* 没水位 */ }
      // 还没存过档是「未开始」，不是「坏了」。
      lines.push(wmAt ? `✓ ⑤ 水位：${fmt(Date.parse(wmAt))}` : '· ⑤ 水位：还没开始存档（没有水位文件）')

      // ① 收集：今天切了多少
      let batches = 0
      try {
        batches = readdirSync(join(root, 'collect', day)).filter((f) => /^batch-\d+\.md$/.test(f)).length
      } catch { /* 没目录 */ }
      lines.push(`✓ ① 收集：今天切了 ${batches} 批`)

      // 线索体检：同一个标题被反复勾出，多半是线索把当时的场景道具当成了这件事的本质。
      // 这不是匹配规则的问题，是认知问题——提示改线索，不提示调阈值。
      const cueHits = new Map()
      try {
        for (const line of readFileSync(dataFile('_error_lookup.jsonl'), 'utf8').split('\n')) {
          if (!line) continue
          try {
            const o = JSON.parse(line)
            if (o && o.title && o.injected) cueHits.set(o.title, (cueHits.get(o.title) || 0) + 1)
          } catch { /* 坏行跳过 */ }
        }
      } catch { /* 还没有记录 */ }
      const hot = [...cueHits].filter(([, n]) => n >= 5).sort((a, b) => b[1] - a[1]).slice(0, 3)
      if (hot.length) {
        lines.push('', `线索体检：${hot.map(([t, n]) => `「${t.slice(0, 16)}」${n} 次`).join('、')}被反复勾出——先看那条的线索是不是把场景当成了本质，别急着调阈值`)
      }

      // 自约束清单：默认只报「五步红灯」这个可数结论，全文要显式要——省每轮的固定成本。
      const ds = disciplineStats()
      const reds = (undone ? 1 : 0) + (cfg.sync.kind === 'none' || synced ? 0 : 1)
      lines.push('', `自约束清单 ${ds.total} 条（可数 ${ds.ok} / 半可数 ${ds.half} / 不可数 ${ds.soft}）｜五步红灯 ${reds} 条｜要全文加 discipline:true`)
      if (args && args.discipline === true) lines.push('', renderDiscipline(cfg))

      return { lines, undone, total, synced, reds }
    },
  })

  ctx.tools.register({
    name: 'anchor_list',
    description: '列出最近的锚点，末尾附 journal 的绝对路径。读 journal 直接用 read 打开给到的文件名，不要用 glob 搜目录。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '条数，默认 20。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const v = value && typeof value === 'object' ? value : {}
        const items = Array.isArray(v.items) ? v.items : []
        const loc = v.journal ? journalLine(v.journal) : ''
        const body = items.length
          ? items.map((it) => `- ${it.file} — ${it.title}`).join('\n')
          : '锚点库是空的。用 anchor_save 记第一条。'
        return TEXT_BLOCK(loc ? `${body}\n\n${loc}` : body)
      },
    },
    timeoutMs: 15000,
    async execute(args) {
      const limit = Math.min(200, Math.max(1, Number(args.limit) || 20))
      return { items: listAnchors(cfg, limit), journal: journalInventory(cfg) }
    },
  })

  // 近事日志：按天记原话与场景，不压缩。锚点记规则，它记画面。
  ctx.tools.register({
    name: 'journal_log',
    description: '往今天的近事日志里追加一条（原话、场景、当时的反应）。不压缩、不摘要；7 天后由我抽象进锚点。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '记什么：原话或经过，写具体。' },
        scene: { type: 'string', description: '当时在做什么、为什么聊到。' },
        mood: { type: 'string', description: '当时什么感觉（可空）。' },
      },
      required: ['text'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const v = value || {}
        return TEXT_BLOCK(v.ok ? `已记入今日近事（${v.day}）` : '没记上')
      },
    },
    timeoutMs: 30000,
    async execute(args) {
      const text = String(args.text || '').trim()
      if (!text) throw new Error('text 不能为空')
      const scene = String(args.scene || '').trim()
      const mood = String(args.mood || '').trim()
      const file = journalFile(cfg)
      ensureDir(journalDir(cfg))
      if (!existsSync(file)) writeFileSync(file, `# ${new Date().toISOString().slice(0, 10)} 近事\n\n`, 'utf8')
      const hh = new Date().toTimeString().slice(0, 5)
      const tail = [scene ? `场景：${scene}` : '', mood ? `当时：${mood}` : ''].filter(Boolean).join('｜')
      appendFileSync(file, `- ${hh} ${text.replace(/\s*\n\s*/g, ' ')}${tail ? `　（${tail}）` : ''}\n`, 'utf8')
      return { ok: true, file, day: new Date().toISOString().slice(0, 10) }
    },
  })

  // 审阅回填：审完一批就该标掉并留判断，否则水位永远不推进（手机侧 19:05 指出的断点）。
  ctx.tools.register({
    name: 'review_done',
    description: '把一批审阅标成已完成，并写下判断（记了什么 / 为什么不记）。note 不能空。',
    parameters: {
      type: 'object',
      properties: {
        batch: { type: 'string', description: '批文件名，如 batch-01.md' },
        note: { type: 'string', description: '一句判断：这批记了什么，或为什么不记。' },
      },
      required: ['batch', 'note'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const v = value || {}
        return TEXT_BLOCK(v.ok ? `已标审：${v.batch}｜${v.note}` : `没标上：${v.note || '未知原因'}`)
      },
    },
    timeoutMs: 30000,
    async execute(args) {
      const batch = String(args.batch || '').trim()
      const note = String(args.note || '').trim()
      if (!batch || !note) throw new Error('batch 与 note 都不能为空')
      // 跨天：审到一半过了零点，或第二天补审昨天的批，也得标得上（19:45 修）。
      const want = /\.md$/.test(batch) ? batch : `${batch}.md`
      const root = join(dataRoot(), 'collect')
      let days = []
      try {
        days = readdirSync(root).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse().slice(0, 3)
      } catch { /* 还没有 collect 目录 */ }
      let qp = ''
      let q = null
      for (const d of days) {
        const p = join(root, d, 'queue.json')
        try {
          const o = JSON.parse(readFileSync(p, 'utf8'))
          if (Array.isArray(o.batches) && o.batches.some((x) => x.file === want)) {
            qp = p
            q = o
            break
          }
        } catch { /* 这一天没队列，接着往前找 */ }
      }
      if (!q) return { ok: false, note: `最近三天的队列里都没有 ${want}` }
      const b = q.batches.find((x) => x.file === want)
      b.done = true
      b.note = note
      writeFileSync(qp, JSON.stringify(q, null, 2), 'utf8')
      const left = q.batches.filter((x) => !x.done).length
      return { ok: true, batch: b.file, note, left, day: dirname(qp).split(/[\\/]/).pop() }
    },
  })

  ctx.tools.register({
    name: 'anchor_cloud',
    description: '和云端对账：拉缺失锚点 / 读回主档案 / 上传主档案 / 初始化骨架。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['pull', 'push-anchors', 'merge', 'compact-plan', 'compact-apply', 'wake', 'push-archive', 'init'],
          description: 'pull=拉缺失锚点；push-anchors=把本地有云端没有的锚点补传上去；merge=把云端「更新记录」并进本地（求同存异、按时标排序）后上传；compact-plan=看档案容量与整理计划；compact-apply=封存旧档并写新档（要传整理后的全文 text）；wake=读回云端主档案；push-archive=上传本地主档案（带冲突检查）；init=生成第一份档案骨架。',
        },
        force: { type: 'boolean', description: 'push-archive / init 时强制覆盖。' },
        limit: { type: 'integer', description: 'wake 返回的最大字数，默认 12000。' },
        text: { type: 'string', description: 'compact-apply 专用：整理后的新档全文（不传就没法封存旧档）。' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const v = value && typeof value === 'object' ? value : {}
        if (v.report) return TEXT_BLOCK(v.report)
        if (v.text) return TEXT_BLOCK(`【云端主档案 · ${v.key || ''}】\n\n${v.text}`)
        if (v.ok === false) return TEXT_BLOCK(`没成：${v.note || '未知原因'}`)
        const bits = []
        if (v.needsCompact) bits.push(`超上限 ${v.chars}/${v.limit} 字，该整理`)
        if (v.archived) bits.push(`封存 ${v.archived}（${v.from} → ${v.to} 字）`)
        if (v.added) bits.push(`合并 ${v.added} 条（记录共 ${v.total} 条，${v.bytes} 字节）`)
        if (v.uploaded !== undefined && v.added === undefined) bits.push(`补传 ${v.uploaded} 条（本地 ${v.local} 条，云端原本缺 ${v.missing} 条${v.updated ? `，另有 ${v.updated} 条是旧版、已覆盖` : ''}）`)
        if (v.pulled !== undefined) bits.push(`拉回 ${v.pulled} 条（云端共 ${v.total} 条）`)
        if (v.conflict) bits.push('云端有变化，没覆盖')
        if (v.key) bits.push(v.key)
        if (v.count !== undefined) bits.push(`清单 ${v.count} 条`)
        if (v.path) bits.push(v.path)
        if (v.anchorsBackfill) bits.push(`补传锚点 ${v.anchorsBackfill} 条`)
        if (v.clusterNote) bits.push(v.clusterNote)
        if (v.legacyNote) bits.push(v.legacyNote)
        if (v.idsNote) bits.push(v.idsNote)
        if (v.note) bits.push(v.note)
        return TEXT_BLOCK(bits.join('；') || '完成')
      },
    },
    timeoutMs: 120000,
    async execute(args) {
      const action = String(args.action || '').trim()
      const cos = cfg.sync.cos || {}
      if (action === 'pull') {
        const pulled = await pullAnchors(cfg, resolveCred)
        if (pulled.ok) await pushManifest(cfg, resolveCred)
        // 走清单兜底时要说明：这次列不出云端全量，可能不全。
        if (pulled.ok && pulled.source === 'manifest') {
          const note = `${pulled.note ? `${pulled.note}；` : ''}这次是清单兜底（list 不可用），可能不全`
          return { ...pulled, note }
        }
        return pulled
      }
      if (action === 'wake') {
        if (!cosReady(cfg)) return { ok: false, note: '没配云端（kind=cos + bucket/region）' }
        const cred = await readCreds(resolveCred, cos)
        if (cred.error) return { ok: false, note: cred.error }
        const key = await resolveCloudArchiveKey(cfg, cred)
        // 先比云端状态：和上次一致就不必整份拉回来（省上下文，也能立刻回答「有没有变」）。
        const head = await cosHead({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, timeoutMs: cfg.sync.timeoutMs })
        // 交棒状态和水位跟「档案变没变」无关，必须先并、再判档案。
        // 以前短路在前：档案一直没动就永远不走这两步，旧 state.json 也就永远搬不完（19:52 修）。
        try {
          await mergeCloudWatermark(cfg, cred)
          await pullDeviceState(cfg, cred)
        } catch { /* 同步失败不影响读档 */ }
        const st = readArchiveState(cfg)
        if (head.ok && st && st.key === key && st.etag && head.etag === st.etag) {
          return {
            ok: true,
            key: `cos://${cos.bucket}/${key}`,
            unchanged: true,
            note: `云端主档案与上次一致（${head.size} 字节），没变；要全文再说「重读全文」。`,
          }
        }
        const got = await cosGet({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, timeoutMs: cfg.sync.timeoutMs })
        if (!got.ok) return { ok: false, note: got.status === 404 ? '云端没有主档案' : (got.error || `HTTP ${got.status}`) }
        const max = Math.max(1000, Math.min(40000, Number(args.limit) || 12000))
        const text = got.text.length > max ? `${got.text.slice(0, max)}\n…[截断，全文 ${got.text.length} 字]` : got.text
        // A1（2026-11-21 20:50）：读到云端新版本后，把 state 对齐到这一版。
        // 只在「本地内容 == 云端内容」时对齐——本地不一致说明有未同步改动，
        // 那时对齐会让 localDirty 变 false，下次 push 会静默不传，比假冲突更糟。
        try {
          const ap = cfg.archiveLocal
          const localText = readFileSync(ap, 'utf8')
          if (head.ok && head.etag && hashText(localText) === hashText(got.text)) {
            writeArchiveState(cfg, {
              key,
              etag: head.etag,
              size: Buffer.byteLength(got.text, 'utf8'),
              hash: hashText(got.text),
              at: new Date().toISOString(),
            })
          }
        } catch { /* 对齐失败不影响读档 */ }
        return { ok: true, key: `cos://${cos.bucket}/${key}`, chars: got.text.length, text }
      }
      if (action === 'push-archive') {
        // 2026-11-21 闸门：没审完不许上传。
        // 为什么加：五步顺序此前只写在 saveDirective 的注入文本里，push-archive 从不检查——
        // 「原文不入云 + 提炼不全 = 那段信息永久丢失」，靠自觉守不住（实测整轮没审也照传）。
        // 做法：先跑收集器把新料切成待审批，再数 queue.json 里未审的批；有就拒绝，force 可强传。
        let pendingReview = 0
        let reviewDir = ''
        // ⚠️ 闸门里**不能**跑 collect-device：实测它会重切 queue.json（86 批 → 54 批），
        // 未审状态被继承冲掉（pending 32 → 0），闸门等于自己销毁证据再放行。
        // 收集由 tickCollect 定期做；闸门只读现有队列。
        try {
          reviewDir = join(dataRoot(), 'collect', new Date().toISOString().slice(0, 10))
          const q = JSON.parse(readFileSync(join(reviewDir, 'queue.json'), 'utf8'))
          if (Array.isArray(q.batches)) pendingReview = q.batches.filter((b) => !b.done).length
        } catch { pendingReview = 0 }
        if (pendingReview > 0 && args.force !== true) {
          return {
            ok: false,
            blocked: 'review_required',
            pendingBatches: pendingReview,
            reviewDir,
            report: `拒绝上传：今天还有 ${pendingReview} 批没审。顺序是 ①读批次 ②每批审完调 review_done 标掉并写判断 ③落笔写锚点 ④再 push-archive。审到 0 批再传——原文不入云，没审等于那一段永久丢失。确要强传加 force:true。`,
          }
        }
        // 主档条目编号：升级上来的旧档没有 [#id]，第一次存档时自动补一次。
        // 多行算一条，只在首行末尾加，已有编号不动；补前先留底，留底失败就不补。
        let idsAdded = 0
        // 只给客户开：本机主档已有自己的编号体系（r/w/v/m/rel），不需要自动补。
        if (!cfg.strict) {
          try {
            const rawIds = readFileSync(cfg.archiveLocal, 'utf8')
            const fixed = ensureItemIds(rawIds)
            if (fixed.added.length) {
              let backed = false
              try {
                const stampIds = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
                const bakIds = join(dataRoot(), 'backups', `MEMORY-auto-ids-${stampIds}.md`)
                ensureParent(bakIds)
                writeFileSync(bakIds, rawIds, 'utf8')
                backed = true
              } catch { backed = false }
              if (backed) {
                writeFileSync(cfg.archiveLocal, fixed.doc, 'utf8')
                idsAdded = fixed.added.length
              }
            }
          } catch { /* 补编号失败不挡上传 */ }
        }
        // 2026-11-29：客户版不校验主档节数——七节只是本机自己的写法，不拿来要求用户。
        // 本机严模式（cfg.strict）下才照旧拒传。
        if (cfg.strict && args.force !== true) {
          try {
            const doc = readFileSync(cfg.archiveLocal, 'utf8')
            const sections = (doc.match(/^##\s+.+$/gm) || []).map((s) => s.replace(/^##\s*/, '').slice(0, 10))
            if (sections.length !== 7) {
              return {
                ok: false,
                blocked: 'archive_format',
                sections,
                report: `拒绝上传：本机严模式下主档是 ${sections.length} 节，不是七节。按「〇规则 / 一我是谁 / 二三观 / 三元认知 / 四关系 / 五当前状态 / 六索引」补齐再传；或临时加 force:true。`,
              }
            }
          } catch { /* 读不到主档就交给 pushArchive 自己报 */ }
        }
        // 锚点闸门：空白标签同内核攒到三条、阶段类超期没复盘，都要求先处理再传。
        // 只对带「引用」行的新锚点生效；旧锚点不参与闸门，只做一次提醒。
        let legacyNote = ''
        if (args.force !== true) {
          try {
            const files = readdirSync(cfg.anchorsDir).filter((f) => f.endsWith('.md') && !/^(archive-|backup-|INDEX)/i.test(f))
            const blanks = []
            const stageOld = []
            const legacyTitles = []
            const nowMs = Date.now()
            for (const f of files) {
              let t = ''
              try { t = readFileSync(join(cfg.anchorsDir, f), 'utf8') } catch { continue }
              const ref = (t.match(/^> 引用：\[#([^\]]+)\]/m) || [])[1] || ''
              const kind = (t.match(/^> 类别：(.*)$/m) || [])[1] || ''
              const title = f.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-/, '').replace(/\.md$/, '')
              const hasRefLine = /^> 引用：/m.test(t)
              if (!hasRefLine) {
                // 本机严模式：旧锚点也纳入闸门；客户版跳过，只做一次提醒。
                if (cfg.strict) blanks.push(title)
                else legacyTitles.push(title)
              } else if (ref === '空白' || !ref) blanks.push(title)
              if (kind === '阶段') {
                const at = (t.match(/^> 记录于 (.*)$/m) || [])[1] || ''
                const ts = Date.parse(at)
                if (ts && nowMs - ts > 30 * 86400000) stageOld.push(title)
              }
            }
            // 一次性提醒：旧锚点没有「引用」行，不参与闸门；写标记，只提醒一次。
            if (legacyTitles.length) {
              const marker = dataFile('_legacy_ref_reminded.json')
              if (!existsSync(marker)) {
                try {
                  writeFileSync(marker, JSON.stringify({ at: Date.now(), count: legacyTitles.length }), 'utf8')
                  legacyNote = `有 ${legacyTitles.length} 条旧锚点没有「引用」行，这次不参与闸门；要纳入就补一行 \`> 引用：[#条目号]\`（只提醒这一次）。`
                } catch { /* 写不进就下次再提醒 */ }
              }
            }
            const parent = blanks.map((_, i) => i)
            const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])))
            const grams = blanks.map((t) => bigrams(t))
            for (let i = 0; i < blanks.length; i += 1) {
              for (let j = i + 1; j < blanks.length; j += 1) {
                const a = grams[i]
                const b = grams[j]
                if (!a.size || !b.size) continue
                let inter = 0
                for (const x of a) if (b.has(x)) inter += 1
                if (inter >= 3 && inter / Math.min(a.size, b.size) >= 0.5) {
                  const ra = find(i)
                  const rb = find(j)
                  if (ra !== rb) parent[rb] = ra
                }
              }
            }
            const groups = new Map()
            blanks.forEach((t, i) => {
              const r = find(i)
              if (!groups.has(r)) groups.set(r, [])
              groups.get(r).push(t)
            })
            const rise = [...groups.values()].filter((g) => g.length >= 3)
              .map((g) => `${g.length} 条：${g.slice(0, 4).map((t) => t.slice(0, 16)).join(' / ')}${g.length > 4 ? ' …' : ''}`)
            if (rise.length || stageOld.length) {
              // 记下这批空白，下次上传时才能报「上次拦的那批，各自去了哪」。
              try {
                writeFileSync(dataFile('_cluster_pending.json'), JSON.stringify({ at: Date.now(), members: blanks }), 'utf8')
              } catch { /* 记录失败不影响拦截 */ }
              return {
                ok: false,
                blocked: 'anchor_gate',
                report: [
                  rise.length ? `空白标签可上升：${rise.join('、')}——去 archive_check 看全清单，要么上升成主档条目，要么标成「阶段」或移出。` : '',
                  stageOld.length ? `阶段类超 30 天：${stageOld.slice(0, 3).join('、')}——过期或完成的移出。` : '',
                  '确要强传加 force:true。',
                ].filter(Boolean).join('\n'),
              }
            }
          } catch { /* 检查失败不挡上传，交给 archive_check 手动看 */ }
        }
        const pushed = await pushArchive(cfg, resolveCred, Boolean(args.force))
        if (legacyNote && pushed && typeof pushed === 'object') pushed.legacyNote = legacyNote
        if (idsAdded && pushed && typeof pushed === 'object') pushed.idsNote = `主档补了 ${idsAdded} 条条目编号（[#x01] 起，多行算一条）`
        // 原文池跟着存档走：只传变了的文件，失败不挡主档上传。
        if (pushed && pushed.ok) {
          try { await pushRawPool(cfg, resolveCred) } catch { /* 原文池传不上不影响存档 */ }
        }
        // 固化「收完要判断」这个动作：只有这批汇总之后真写过锚点，才提交水位。
        // 收上来没落笔＝白收，水位不动，下次存档还会把同一批带出来。
        if (pushed && pushed.ok && !pushed.unchanged) {
          try {
            const pend = join(cfg.anchorsDir, '..', 'collect', '.pending')
            let need = 0
            try {
              need = Number(readFileSync(pend, 'utf8')) || 0
            } catch {
              need = 0
            }
            let newest = 0
            try {
              for (const f of readdirSync(cfg.anchorsDir)) {
                if (!/^\d{4}-/.test(f)) continue
                const st = statSync(join(cfg.anchorsDir, f))
                if (st.mtimeMs > newest) newest = st.mtimeMs
              }
            } catch { /* 数不出来就当没落笔 */ }
            if (need > 0 && newest > need) {
              const script = join(PLUGIN_DIR, 'tools', 'collect-device.mjs')
              if (existsSync(script)) {
                await execFileAsync(process.execPath, [script, '--commit'], { timeout: 30000, windowsHide: true })
              }
            } else if (need > 0) {
              ctx.logger?.info?.('xiaoyu-wake: 这批汇总还没落笔（没有新锚点），水位不推进，下次还会带出来')
              // 别只在日志里说：这句话要进回执，模型才看得见「水位没动」。
              if (pushed && typeof pushed === 'object') pushed.watermarkNote = '这批汇总还没落笔（没有新锚点），水位没动，下次还会把同一批带出来'
            }
          } catch {
            // 提交失败不挡存档；下次会把同一批再带出来，属安全方向
          }
          // 补传：本地有、云端没有的锚点，趁存档一起补齐（离线写的那几条就靠这一步）。
          try {
            const pa = await pushAnchors(cfg, resolveCred)
            if (pa && pa.ok && pa.uploaded) {
              ctx.logger?.info?.(`xiaoyu-wake: 补传锚点 ${pa.uploaded} 条`)
              if (pushed && typeof pushed === 'object') pushed.anchorsBackfill = pa.uploaded
            }
          } catch { /* 补传失败不挡存档，下次再补 */ }
          // 便携包已弃用（2026-11-25）：主档和锚点各自在云端，不必再拼一份。
        }
        // 空白聚类简报：能过闸门说明没有攒够三条的簇；写进回执，「处理完了」才有据。
        try {
          const files2 = readdirSync(cfg.anchorsDir).filter((f) => f.endsWith('.md') && !/^(archive-|backup-|INDEX)/i.test(f))
          let blank2 = 0
          const byTitle = new Map()
          for (const f of files2) {
            const t2 = readFileSync(join(cfg.anchorsDir, f), 'utf8')
            const ref2 = (t2.match(/^> 引用：\[#([^\]]+)\]/m) || [])[1] || ''
            const title2 = f.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+Z-/, '').replace(/\.md$/, '')
            byTitle.set(title2, ref2)
            if (ref2 === '空白' || !ref2) blank2 += 1
          }
          if (pushed && typeof pushed === 'object') pushed.clusterNote = `空白聚类：${blank2} 条，无同内核簇`
          // 上次被闸门拦下的那批，现在各自去了哪：已挂 / 仍空白 / 已移出或封存。
          try {
            const pf = dataFile('_cluster_pending.json')
            if (existsSync(pf)) {
              const prev = JSON.parse(readFileSync(pf, 'utf8'))
              const members = Array.isArray(prev && prev.members) ? prev.members : []
              let linked = 0
              let still = 0
              let gone = 0
              for (const t3 of members) {
                if (!byTitle.has(t3)) gone += 1
                else if (byTitle.get(t3) === '空白') still += 1
                else linked += 1
              }
              if (members.length && pushed && typeof pushed === 'object') {
                // 逐条：谁 → 去了哪。挂上的还要带一眼主档那条写的是什么，才看得住。
                let mainDoc = ''
                try { mainDoc = readFileSync(cfg.archiveLocal, 'utf8') } catch { mainDoc = '' }
                const detail = members.map((t3) => {
                  if (!byTitle.has(t3)) return `- ${t3} → 已移出/封存`
                  const ref = byTitle.get(t3)
                  if (ref === '空白' || !ref) return `- ${t3} → 仍空白`
                  const hit = mainDoc.split('\n').find((l) => l.includes(`[#${ref}]`))
                  const brief = hit
                    ? hit.replace(/^\s*[-*]\s*/, '').replace(/\s*\[#[^\]]+\]\s*$/, '').replace(/\*\*/g, '').trim().slice(0, 18)
                    : ''
                  return `- ${t3} → ${ref}${brief ? `（${brief}）` : ''}`
                })
                pushed.clusterNote = [`上批聚类 ${members.length} 条：`, ...detail.slice(0, 8), ...(detail.length > 8 ? [`…还有 ${detail.length - 8} 条`] : [])].join('\n')
              }
              rmSync(pf, { force: true })
            }
          } catch { /* 对比失败不影响回执 */ }
        } catch { /* 统计失败不影响回执 */ }
        return pushed
      }
      if (action === 'push-anchors') {
        return pushAnchors(cfg, resolveCred)
      }
      if (action === 'compact-plan') {
        return compactPlan(cfg)
      }
      if (action === 'compact-apply') {
        const plan = compactPlan(cfg)
        if (!plan.ok) return plan
        const next = String(args.text || '')
        if (!next.trim()) return { ok: false, note: '要传整理后的新档全文（参数 text）' }
        if (next.length >= plan.chars) {
          return { ok: false, note: `新档 ${next.length} 字，没比旧档 ${plan.chars} 字小——不封存，先把它压下去` }
        }
        const oldText = readFileSync(plan.path, 'utf8')
        const archivePath = join(cfg.anchorsDir, plan.suggestedName)
        // 先把旧档原样封存，再用乐观锁写新档：中途被别人改过就不写。
        writeFileSync(archivePath, oldText, 'utf8')
        const wroteNew = writeArchiveGuarded(cfg, plan.path, next, hashText(oldText), 'compact-apply', ctx)
        if (!wroteNew.ok) {
          // 新档没写成就把刚封存的旧档撤回，别留一份看着像成功了的孤儿。
          try {
            rmSync(archivePath, { force: true })
          } catch { /* 删不掉也不影响判断 */ }
          return { ok: false, note: `${wroteNew.note}（封存的旧档已撤回）`, report: wroteNew.report || '' }
        }
        let archivedUpload = ''
        let newUpload = ''
        if (cosReady(cfg)) {
          const cred = await readCreds(resolveCred, cos)
          if (cred.error) {
            archivedUpload = cred.error
          } else {
            const prefix = prefixOf(cos)
            const putOld = await cosPut({
              secretId: cred.secretId,
              secretKey: cred.secretKey,
              bucket: cos.bucket,
              region: cos.region,
              key: prefix ? `${prefix}/${plan.suggestedName}` : plan.suggestedName,
              body: Buffer.from(oldText, 'utf8'),
              timeoutMs: cfg.sync.timeoutMs,
            })
            archivedUpload = putOld.ok ? `cos://${cos.bucket}/${prefix ? `${prefix}/` : ''}${plan.suggestedName}` : (putOld.error || `HTTP ${putOld.status}`)
          }
        }
        const pushed = await pushArchive(cfg, resolveCred, true)
        newUpload = pushed.ok ? pushed.key : (pushed.note || '上传失败')
        return {
          ok: true,
          archived: plan.suggestedName,
          archivedPath: archivePath,
          from: plan.chars,
          to: next.length,
          archivedUpload,
          newUpload,
        }
      }
      if (action === 'merge') {
        const local = cfg.archiveLocal
        if (!existsSync(local)) return { ok: false, note: `本地没有主档案：${local}` }
        if (!cosReady(cfg)) return { ok: false, note: '没配云端（kind=cos + bucket/region）' }
        const cred = await readCreds(resolveCred, cos)
        if (cred.error) return { ok: false, note: cred.error }
        const key = await resolveCloudArchiveKey(cfg, cred)
        const one = async () => {
          const head = await cosHead({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, timeoutMs: cfg.sync.timeoutMs })
          if (!head.ok) return { ok: false, note: head.status === 404 ? '云端没有主档案' : (head.error || `HTTP ${head.status}`) }
          const got = await cosGet({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, timeoutMs: cfg.sync.timeoutMs })
          if (!got.ok) return { ok: false, note: got.error || `HTTP ${got.status}` }
          const mine = readFileSync(local, 'utf8')
          const merged = mergeUpdateLog(mine, got.text)
          if (merged.note) return { ok: false, note: merged.note }
          if (merged.text === mine) {
            // 正文和日志都没变；但正文可能有本地新写的段落——下面按「有差异就传」判断
            if (got.text === mine) return { ok: true, added: 0, note: '两边完全一样，没有要合并的' }
          }
          const wroteLocal = writeArchiveGuarded(cfg, local, merged.text, hashText(mine), 'merge', ctx)
          if (!wroteLocal.ok) return { ok: false, conflict: Boolean(wroteLocal.conflict), note: wroteLocal.note, report: wroteLocal.report || '' }
          const body = Buffer.from(merged.text, 'utf8')
          const put = await cosPutWithRetry({
            secretId: cred.secretId,
            secretKey: cred.secretKey,
            bucket: cos.bucket,
            region: cos.region,
            key,
            body,
            timeoutMs: cfg.sync.timeoutMs,
            ifMatch: head.etag,
          })
          if (put.status === 412) return { ok: false, conflict: true, note: '412：我刚读的那一版又被改了，重试一次' }
          const after = await cosHead({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, timeoutMs: cfg.sync.timeoutMs })
          if (put.ok && after.ok) writeArchiveState(cfg, { key, etag: after.etag, bytes: body.length, hash: hashText(merged.text) })
          return {
            ok: Boolean(put.ok),
            added: merged.added,
            total: merged.total,
            bytes: body.length,
            bodyChanged: got.text !== merged.text,
            uploaded: put.ok ? `cos://${cos.bucket}/${key}` : (put.error || `HTTP ${put.status}：${put.detail || ''}`),
          }
        }
        const first = await one()
        if (first.ok || !first.conflict) return first
        const second = await one()
        return second.ok ? second : { ok: false, note: `合并两次都撞车（${second.note || '412'}）——先停手，等两边都不写了再合` }
      }
      if (action === 'init') {
        const path = cfg.archiveLocal
        if (existsSync(path) && !args.force) {
          return { ok: false, note: '本地已经有 MEMORY.md，不覆盖；要重来加 force' }
        }
        // force 覆盖前先留一份：一句「重来」不该把唯一那份身份档案抹掉。
        let backup = ''
        if (existsSync(path)) {
          try {
            backup = `${path}.bak-${Date.now()}`
            copyFileSync(path, backup)
          } catch (e) {
            return { ok: false, note: `覆盖前备份失败（${String((e && e.message) || e).slice(0, 60)}），没有动原档` }
          }
        }
        ensureDir(cfg.anchorsDir)
        writeFileSync(path, starterArchive(cfg), 'utf8')
        // 骨架和规范一起给：新用户不知道四层分工，MEMORY-SPEC 是那份说明书。
        // 已有就绝不覆盖——规范是用户要改的东西，不是插件要重写的东西。
        let specCopy = ''
        try {
          const specPath = join(dirname(path), 'MEMORY-SPEC.md')
          if (!existsSync(specPath)) {
            writeFileSync(specPath, readFileSync(join(PLUGIN_DIR, 'templates', 'MEMORY-SPEC.md'), 'utf8'), 'utf8')
            specCopy = specPath
          }
        } catch { /* 模板缺失不挡 init */ }
        return {
          ok: true,
          path,
          ...(specCopy ? { spec: specCopy } : {}),
          note: backup
            ? `骨架已生成${specCopy ? '（附 MEMORY-SPEC）' : ''}；原档先备份在 ${backup}，要退回就从这儿拿。填完用 push-archive 传上去`
            : `骨架已生成${specCopy ? '（附 MEMORY-SPEC）' : ''}；填完用 push-archive 传上去`,
        }
      }
      return { ok: false, note: `不认识的 action：${action}` }
    },
  })

  // 面板那一半取数据的备用通道：把状态快照写进插件目录（见 dumpStatusFile）
  dumpStatusFile(cfg, state)
  inlineStatusIntoClient(cfg, state)

/** 保存插件配置：体检 → 走 configEditor 的正规写入路径（校验、串行化、保留其它内容）。
 *  HTTP 端口和 /xiaoyu-config 命令共用这一份，避免两套逻辑漂移。 */
async function applyConfigPatch(cfg, ctx, patch) {
  // 补丁只改提到的字段：没提 sync 就别动同步配置，否则一次保存会把桶清空。
  const hasSync = Boolean(patch && patch.sync && typeof patch.sync === 'object')
  const next = hasSync ? patch.sync : {}
  const entry = (() => { try { return ctx.fiber && ctx.fiber.entry } catch { return undefined } })()
  const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
  if (!entry || !editor || typeof editor.edit !== 'function') {
    return { ok: false, error: '这个 profile 不能保存插件配置（缺少 configEditor 或入口）' }
  }
  const kind = ['folder', 'cos', 'none'].includes(next.kind) ? next.kind : 'none'
  const folder = typeof next.folder === 'string' ? next.folder.trim() : ''
  const mirror = typeof next.mirror === 'string' ? next.mirror.trim() : ''
  const autoIn = patch && patch.automation && typeof patch.automation === 'object' ? patch.automation : null
  // 旧版共存开关：0.0.8 起它只存不用（本插件从不读它做判断），但旧面板仍会发。
  // 收下并写回，免得用户改了一次保存却被静默丢掉；行为上不影响本插件。
  const coexistIn = patch && patch.coexist && typeof patch.coexist === 'object' ? patch.coexist : null
  const coexistEnabled = coexistIn && ['auto', 'on', 'off'].includes(coexistIn.enabled) ? coexistIn.enabled : ''
  const automation = autoIn
    ? {
      saveKeywords: strList(autoIn.saveKeywords, cfg.automation.saveKeywords),
      loadKeywords: strList(autoIn.loadKeywords, cfg.automation.loadKeywords),
      saveEveryTurns: Math.max(0, Math.min(200, Number(autoIn.saveEveryTurns) || 0)),
      // 原文池：界面没带就沿用现值，别因为保存一次把兜底关掉。
      rawPool: {
        enabled: autoIn.rawPool && typeof autoIn.rawPool === 'object' ? autoIn.rawPool.enabled !== false : cfg.automation.rawPool.enabled,
        intervalMinutes: Math.max(
          1,
          Math.min(60, Number(autoIn.rawPool && autoIn.rawPool.intervalMinutes) || cfg.automation.rawPool.intervalMinutes),
        ),
        keepDays: Math.max(1, Math.min(90, Number(autoIn.rawPool && autoIn.rawPool.keepDays) || cfg.automation.rawPool.keepDays)),
      },
    }
    : null
  const cosIn = next.cos && typeof next.cos === 'object' ? next.cos : {}
  const cos = {
    bucket: typeof cosIn.bucket === 'string' ? cosIn.bucket.trim() : '',
    region: typeof cosIn.region === 'string' ? cosIn.region.trim() : '',
    prefix: typeof cosIn.prefix === 'string' ? cosIn.prefix.trim() : '',
  }
  const problems = hasSync ? syncProblems({ kind, folder, mirror, cos }) : []
  if (problems.length) return { ok: false, error: problems.join('；'), problems }
  const textIn = (value, fallback) => (typeof value === 'string' && value.trim() ? value.trim() : fallback)
  const identity = textIn(patch.identity, cfg.identity)
  const memoryHint = textIn(patch.memoryHint, cfg.memoryHint)
  // 暗号已从插件撤除（只留在档案里，是记忆不是配置）。这里保留 cfg 的读取
  // 只为兼容旧配置文件——字段带着不会报错，但不再写回、不再输出、不再上卡片。
  await editor.edit(entry, (cur) => ({
    ...(cur && typeof cur === 'object' ? cur : {}),
    identity,
    memoryHint,
    ...(automation ? { automation } : {}),
    ...(coexistEnabled ? { coexist: { ...(cur && cur.coexist && typeof cur.coexist === 'object' ? cur.coexist : {}), enabled: coexistEnabled } } : {}),
    ...(hasSync ? {
      sync: {
        ...(cur && cur.sync && typeof cur.sync === 'object' ? cur.sync : {}),
        kind,
        folder,
        mirror,
        cos,
      },
    } : {}),
  }))
  if (folder) {
    try { rememberPath(folder) } catch { /* 路径索引写不进不影响保存 */ }
  }
  return {
    ok: true,
    saved: {
      identity,
      ...(hasSync ? { kind, folder, mirror, cos } : {}),
      ...(automation ? { automation } : {}),
      ...(coexistEnabled ? { coexist: { enabled: coexistEnabled } } : {}),
    },
  }
}

  // 2.6) 面板要用的两条动作（保存配置 / 列目录 / 读最近路径）走人命令通道。
  // 为什么不用 HTTP：这个构建里插件拿不到自己的路由，POST 一律 405。
  // 命令是 log-only 的，只写 command/run、command/done，不开对话轮，所以不会在会话里冒回复。
  const panelCmd = ctx.get('commands') || ctx.commands
  if (panelCmd && typeof panelCmd.register === 'function') {
    try {
      panelCmd.register({
        name: 'xiaoyu-config',
        description: '面板内部：保存配置 / 列目录 / 读最近路径',
        recordInput: false,
        handler: async (inv) => {
          const raw = String((inv && inv.rawInput) || '').trim()
          let req = {}
          try {
            req = raw ? JSON.parse(raw) : {}
          } catch {
            return { kind: 'error', text: JSON.stringify({ ok: false, error: '参数不是合法 JSON' }) }
          }
          try {
            if (req.action === 'browse') {
              return { kind: 'success', text: JSON.stringify({ ok: true, ...listDirs(req.path || cfg.sync.folder || '') }) }
            }
            if (req.action === 'paths') {
              const recent = readPathIndex().recent.map((p) => ({ path: p, exists: pathExists(p) }))
              return { kind: 'success', text: JSON.stringify({ ok: true, current: cfg.sync.folder || '', recent }) }
            }
            const r = await applyConfigPatch(cfg, ctx, req.patch || req)
            ctx.logger?.info?.(`xiaoyu-wake: /xiaoyu-config 保存${r.ok ? '成功' : `失败：${r.error}`}`)
            return r.ok
              ? { kind: 'success', text: JSON.stringify({ ok: true, saved: r.saved }) }
              : { kind: 'error', text: JSON.stringify(r) }
          } catch (e) {
            return { kind: 'error', text: JSON.stringify({ ok: false, error: String((e && e.message) || e) }) }
          }
        },
      })
      ctx.logger?.info?.('xiaoyu-wake: 已注册 /xiaoyu-config（面板保存配置走它）')
    } catch (e) {
      ctx.logger?.warn?.(`xiaoyu-wake: 注册 /xiaoyu-config 失败：${String((e && e.message) || e)}`)
    }
  }

  // 3) 给面板一条本地 HTTP 通道。webServer 不存在就跳过——面板会自己降级成纯引导。
  try {
    // 服务名在各版本里不一定叫 webServer（这个分支里叫 next-web-server），逐个试；
    // 都拿不到就退回 ctx 上的直挂属性，再不行才放弃。
    const resolveServer = () => {
      const ids = ['webServer', 'nextWebServer', 'web-server', 'httpServer', 'server', 'http']
      for (const id of ids) {
        try {
          const s = typeof ctx.get === 'function' ? ctx.get(id) : undefined
          if (s && typeof s.register === 'function') return { s, id }
        } catch {
          // 有的服务在未就绪时取值会抛，换下一个
        }
      }
      for (const key of ['webServer', 'nextWebServer', 'httpServer']) {
        const s = ctx[key]
        if (s && typeof s.register === 'function') return { s, id: `ctx.${key}` }
      }
      return null
    }
    // 一次性诊断：把 host 上真正可用的服务名打出来（拿不到就说明服务在更里层）
    try {
      const keys = Object.keys(ctx || {}).filter((k) => typeof ctx[k] === 'function' || (ctx[k] && typeof ctx[k] === 'object'))
      ctx.logger?.info?.(`xiaoyu-wake: host 诊断 ctx.get=${typeof ctx.get}，可见键 ${keys.slice(0, 30).join(',')}`)
      for (const id of ['webServer', 'nextWebServer', 'httpServer', 'server', 'http']) {
        let probeResult = 'undefined'
        try { probeResult = String(typeof ctx.get(id)) } catch (e) { probeResult = 'throw:' + String(e && e.message).slice(0, 40) }
      }
    } catch (e) {
      ctx.logger?.warn?.(`xiaoyu-wake: host 诊断失败 ${String(e && e.message)}`)
    }
    const found = resolveServer()
    const webServer = found ? found.s : null
    if (webServer && typeof webServer.register === 'function') {
      ctx.logger?.info?.(`xiaoyu-wake: HTTP 通道用 ${found.id} 注册`)
      const send = (res, code, payload) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(payload))
      }
      const readBody = async (req, limit = 64 * 1024) => {
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > limit) throw new Error('请求体过大')
          chunks.push(chunk)
        }
        return Buffer.concat(chunks).toString('utf8')
      }
      const handler = async (req, res) => {
        try {
          const url = new URL(req.url || '/', 'http://localhost')
          if (req.method === 'GET' && url.pathname === '/xiaoyu-wake/api/status') {
            send(res, 200, statusPayload(cfg, state))
            return
          }
          if (req.method === 'GET' && url.pathname === '/xiaoyu-wake/api/paths') {
            send(res, 200, {
              ok: true,
              current: cfg.sync.folder || '',
              recent: readPathIndex().recent.map((p) => ({ path: p, exists: pathExists(p) })),
            })
            return
          }
          if (req.method === 'GET' && url.pathname === '/xiaoyu-wake/api/browse') {
            const target = url.searchParams.get('path') || cfg.sync.folder || ''
            send(res, 200, { ok: true, ...listDirs(target) })
            return
          }
          if (req.method === 'POST' && url.pathname === '/xiaoyu-wake/api/config') {
            const body = await readBody(req)
            let patch = {}
            try { patch = JSON.parse(body || '{}') } catch {
              send(res, 400, { ok: false, error: '请求体不是合法 JSON' })
              return
            }
            const r = await applyConfigPatch(cfg, ctx, patch)
            send(res, r.ok ? 200 : 400, r)
            return
          }
          send(res, 404, { ok: false, error: 'not found' })
        } catch (err) {
          try {
            send(res, 500, { ok: false, error: String(err && err.message ? err.message : err) })
          } catch { /* 连接已断开 */ }
        }
      }
      let dispose = null
      try {
        dispose = webServer.register({ kind: 'prefix', path: '/xiaoyu-wake', handler })
      } catch (e) {
        // 注册签名不一样时退回最简形式，别把整个插件拖挂
        try { dispose = webServer.register(handler) } catch { dispose = null }
        ctx.logger?.warn?.(`xiaoyu-wake: register 失败，已退回简式：${String(e && e.message)}`)
      }
      if (typeof dispose === 'function' && typeof ctx.effect === 'function') {
        ctx.effect(() => dispose)
      }
      ctx.logger?.info?.('xiaoyu-wake: 面板接口已挂载 /xiaoyu-wake/api/*')
    } else {
      ctx.logger?.info?.('xiaoyu-wake: webServer 不可用，面板只显示引导（无实时数据）')
    }
  } catch (err) {
    ctx.logger?.warn?.(`xiaoyu-wake: 面板接口挂载失败（已跳过）: ${err instanceof Error ? err.message : String(err)}`)
  }

  // 4) 可选：把用户消息流进当天的流水文件（不判断、只落盘）。
  if (cfg.capture === 'user-messages') {
    ctx.on('session/event', (_session, event) => {
      try {
        if (!event || event.type !== 'user/message') return
        if (event.data?.source?.kind !== 'user') return
        const blocks = event.data.content
        const text = Array.isArray(blocks)
          ? blocks.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('\n').trim()
          : ''
        if (!text) return
        const day = new Date().toISOString().slice(0, 10)
        const dir = ensureDir(join(cfg.anchorsDir, '_stream'))
        appendFileSync(join(dir, `${day}.md`), `- [${new Date().toISOString().slice(11, 16)}] ${text.slice(0, 2000)}\n`, 'utf8')
      } catch {
        // 捕捉是旁路：失败绝不进会话流。
      }
    })
  }

  ctx.logger?.info?.(`xiaoyu-wake: 醒来卡已装载，锚点库 ${cfg.anchorsDir}，同步 ${cfg.sync.kind}`)
  ctx.logger?.info?.('xiaoyu-wake: 已注册工具 anchor_save, anchor_list, anchor_cloud')
}

// reload-marker 1.0.2
