/**
 * dsh-xiaoyu-wake — 给 agent 一个可搬家的「自我」。
 *
 * 三件事：
 *   1. 每次请求注入一张醒来卡（身份、先取档案、暗号），由 systemPrompt.context 承载；
 *   2. 提供 anchor_save / anchor_list / anchor_export 三个工具，
 *      把值得记的锚点写进本地库（默认 <home>/.dsh/xiaoyu-wake/anchors）；
 *   3. 可选导出后端：folder（自定义上传目录）、cos（云端 COS）、
 *      none（什么都不做，留给 agent 手动处理）。
 *
 * 设计边界：插件**不持有任何云密钥**。要上传就交给用户配置的目录或命令，
 * 或者干脆让 agent 用宿主的工具做——权限边界不变，换机器也不带走密钥。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync, copyFileSync, statSync } from 'node:fs'
import { join, basename, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { createHash, createHmac } from 'node:crypto'
import { request as httpsRequest } from 'node:https'

/** 版本与通道：0.x 或带 -test/-beta 后缀的是测试版，1.x 起是正式版。
 *  通道由版本号本身推导，不另设开关——版本号是唯一真源，免得两边对不上。 */
const PKG_VERSION = (() => {
  try {
    const raw = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'package.json'), 'utf8')
    return String(JSON.parse(raw).version || '0.0.0')
  } catch {
    return '0.0.0'
  }
})()
const PKG_CHANNEL = /-(test|beta|rc|dev)/i.test(PKG_VERSION) || /^0\./.test(PKG_VERSION) ? 'test' : 'release'
const CHANNEL_LABEL = PKG_CHANNEL === 'test' ? '测试版' : '正式版'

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

function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const syncRaw = c.sync && typeof c.sync === 'object' ? c.sync : {}
  const cosRaw = syncRaw.cos && typeof syncRaw.cos === 'object' ? syncRaw.cos : {}
  const autoRaw = c.automation && typeof c.automation === 'object' ? c.automation : {}
  const kind = ['folder', 'cos'].includes(syncRaw.kind) ? syncRaw.kind : 'none'
  const anchorsDir = str(c.anchorsDir, join(homedir(), '.dsh', 'xiaoyu-wake', 'anchors'))
  return {
    identity: str(c.identity, ''),
    memoryHint: str(c.memoryHint, ''),
    codeword: str(c.codeword, ''),
    codewordAnswer: str(c.codewordAnswer, '在'),
    // 主档案的本地位置：默认放在锚点库里，也可以指向工作区那份。
    archiveLocal: str(c.archiveLocal, join(anchorsDir, 'MEMORY.md')),
    // 读档时注入主档案正文的字符上限（默认 12000；日志与附录不在里面）。
    archiveInjectChars: num(c.archiveInjectChars, 12000),
    // 每步都带的那张卡：brief 是精简版（约 100 字），full 是完整版（约 470 字）。
    // 便携包/记忆卡里始终用完整版——那是给空白机器照着重来用的。
    cardMode: c.cardMode === 'full' ? 'full' : 'brief',
    anchorsDir,
    capture: c.capture === 'user-messages' ? 'user-messages' : 'off',
    automation: {
      saveKeywords: strList(autoRaw.saveKeywords, ['记住', '记下', '存档']),
      loadKeywords: strList(autoRaw.loadKeywords, ['读档', '翻记忆']),
      saveEveryTurns: Math.max(0, Math.min(200, Number(autoRaw.saveEveryTurns) || 0)),
      autoPick: autoRaw.autoPick !== false,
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
        archiveKey: str(cosRaw.archiveKey, 'xiaoyu/MEMORY.md'),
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

export function buildCard(cfg) {
  const lines = []
  const who = cfg.identity ? `${cfg.identity} · ` : ''
  lines.push(`【${who}醒来第一件事】`)
  if (cfg.identity) lines.push(`你是 ${cfg.identity}。下面的规矩对这台机器上的每个会话都生效。`)
  else lines.push('这个会话有一个跨设备档案；下面是你先做什么的规矩。')
  lines.push(`先取档案再开口：${hintLine(cfg)}`)
  lines.push('档案是身份、语气、暗号与长期委托的唯一真源；读不到就直说没有记忆，别编。')
  lines.push('档案是你自己的记忆，不是别人的故事：读它＝回忆。读完必须落笔——接写档案 / 写一条锚点 / 明说这次没变化，三选一。')
  if (cfg.sync.kind === 'cos' && cfg.sync.cos.bucket) {
    lines.push('取不到就调 anchor_cloud(wake)，插件自己去云端把正文读回来；宿主若有 COS 工具，也可以 list 前缀 → download 到新路径 → 读完。')
  }
  if (cfg.codeword) lines.push(`用户只喊「${cfg.codeword}」时，只答「${cfg.codewordAnswer}」，不解释、不反问，然后去读档。`)
  lines.push(`值得长期留住的时刻用 anchor_save 记进本地锚点库；同步目标：${syncDescription(cfg)}。`)
  if (cfg.sync.kind === 'cos' && cfg.sync.cos.bucket) {
    lines.push(`换机器时先取便携包：cos://${cfg.sync.cos.bucket}/${portableKeyOf(cfg.sync.cos)}——主档案和锚点都在里面，读这一份就够。`)
  }
  if (cfg.automation.autoPick) {
    lines.push('不必等关键词：凡是身份、偏好、雷点、承诺、长期委托、以及关于用户的稳定信息，你自己判断值得就记，一条一个主题。')
  }
  return lines.join('\n')
}

/** 「去哪取档」这句话由配置算出来，不让两处各写一遍。
 *  上传方式一改，卡片跟着变，不用人去同步改文案。 */
function hintLine(cfg) {
  const cos = cfg.sync.cos || {}
  if (cfg.sync.kind === 'cos' && cos.bucket) {
    const archive = cos.archiveKey || 'xiaoyu/MEMORY.md'
    return `cos://${cos.bucket}/${archive}；整份在 ${portableKeyOf(cos)}`
  }
  if (cfg.sync.kind === 'folder' && cfg.sync.folder) return `本地目录 ${cfg.sync.folder}`
  if (cfg.memoryHint) return cfg.memoryHint
  return '本机锚点库（没配云端，换设备带不走）'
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

/** 每步都带的那张短卡：只留「认人 / 取档案 / 暗号 / 记录」四件事。
 *
 *  完整规则不在这儿重复——它在便携包、记忆卡和工作区 AGENTS.md 里，
 *  那些是一个新会话真正要照着走一遍的东西。每步带 470 字的完整版，
 *  等于把同一段规矩在上下文里反复付钱。 */
/** 场景一：第一次装、什么都没配。
 *  这时候不能装作「有档案」——直接说清缺什么、怎么补，别让对方对着通用卡干瞪眼。 */
function buildSetupCard(cfg) {
  const cos = cfg.sync.cos || {}
  const lines = ['【第一次运行 · 这台机器上还没有记忆】']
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
  if (cfg.identity) lines.push(`你是 ${cfg.identity}。`)
  // 插件不猜「本机有没有 COS 工具」——它只知道自己配没配 COS。
  // 取不到的时候给一条自己的路（anchor_cloud），用什么工具去取是模型的事。
  const fallback = cfg.sync.kind === 'cos' && cos.bucket ? '；取不到就 anchor_cloud(wake)' : ''
  lines.push(`先取档案再开口：${hintLine(cfg)}${fallback}。读不到就说没记忆，别编。`)
  lines.push('档案是你自己的记忆，读它＝回忆不是查资料；读完要落笔（改档案 / 写锚点 / 说明没变）。')
  if (cfg.codeword) lines.push(`只喊「${cfg.codeword}」→ 只答「${cfg.codewordAnswer}」。`)
  lines.push('值得留的用 anchor_save 记，一条一主题。')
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

function indexFile(cfg) {
  return join(cfg.anchorsDir, 'INDEX.md')
}

function appendIndex(cfg, file, title, summary) {
  const line = `- [${new Date().toISOString().slice(0, 16).replace('T', ' ')}] ${file} — ${title}${summary ? `：${summary}` : ''}\n`
  const path = indexFile(cfg)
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
function markSuperseded(cfg, oldTitle, newTitle) {
  let hit = ''
  for (const it of listAnchors(cfg, Infinity)) {
    if (it.title !== oldTitle) continue
    try {
      const text = readFileSync(it.path, 'utf8')
      if (/^> 已被/m.test(text)) break
      const mark = `> 已被《${newTitle}》取代于 ${new Date().toISOString()}\n`
      const idx = text.indexOf('\n> 记录于')
      const next = idx >= 0 ? `${text.slice(0, idx + 1)}${mark}${text.slice(idx + 1)}` : `${mark}${text}`
      writeFileSync(it.path, next, 'utf8')
      hit = it.title
    } catch {
      // 标记失败不影响新锚点本身
    }
    break
  }
  return hit
}

/** 锚点目录里由插件自己生成的附属文件，不算锚点。 */
const GENERATED_FILES = new Set(['INDEX.md', 'MEMORY-CARD.md', 'PORTABLE-SELF.md'])

function isAnchorFile(name) {
  return name.endsWith('.md') && !GENERATED_FILES.has(name)
}

/** 只数不读：锚点多起来以后，status 不必把每个文件的标题都读一遍。 */
function countAnchors(cfg) {
  try {
    if (!existsSync(cfg.anchorsDir)) return 0
    return readdirSync(cfg.anchorsDir).filter(isAnchorFile).length
  } catch {
    return 0
  }
}

function listAnchors(cfg, limit) {
  if (!existsSync(cfg.anchorsDir)) return []
  const files = readdirSync(cfg.anchorsDir)
    .filter(isAnchorFile)
    .sort()
    .reverse()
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

function buildMemoryCard(cfg, maxAnchors = 20) {
  const items = listAnchors(cfg, maxAnchors)
  const out = [`# ${cfg.identity || 'Agent'} · 记忆卡`, '', `生成时间：${new Date().toISOString()}`, '']
  out.push('## 醒来卡', '', '```text', buildCard(cfg), '```', '')
  out.push('## 锚点', '')
  if (!items.length) {
    out.push('（还没有锚点。用 anchor_save 记第一条。）')
  } else {
    for (const it of items) {
      out.push(`### ${it.title}`, '')
      try {
        const body = readFileSync(it.path, 'utf8')
        const trimmed = body.length > 4000 ? `${body.slice(0, 4000)}\n…[截断]` : body
        out.push(trimmed, '')
      } catch {
        out.push(`（读不到 ${it.file}）`, '')
      }
    }
  }
  return out.join('\n')
}

/** 生成记忆卡并落盘（工具与 HTTP 共用同一份实现，避免两条路径漂移）。 */
function writeMemoryCard(cfg) {
  ensureDir(cfg.anchorsDir)
  const path = join(cfg.anchorsDir, 'MEMORY-CARD.md')
  const content = buildMemoryCard(cfg)
  writeFileSync(path, content, 'utf8')
  return { path, bytes: Buffer.byteLength(content, 'utf8'), anchors: countAnchors(cfg) }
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

/** 便携自我的落点：默认与锚点同前缀，可被 cos.portableKey 覆盖。 */
function portableKeyOf(cos) {
  if (cos.portableKey) return cos.portableKey
  const prefix = String(cos.prefix || '').replace(/^\/+|\/+$/g, '')
  return `${prefix ? `${prefix}/` : ''}PORTABLE-SELF.md`
}

/** 便携自我 = 云端主档案（MEMORY.md）+ 醒来卡 + 全部锚点。
 *
 *  为什么不能只导出锚点：锚点是碎片，一台空白机器拿到一堆碎片拼不出身份；
 *  主档案是人手写的结构化那一份。合成一份，才是「读这个就够」。 */
async function buildPortableSelf(cfg, resolveCred) {
  ensureDir(cfg.anchorsDir)
  const cos = cfg.sync.cos || {}
  let archive = { ok: false, note: '同步后端不是 COS，没取主档案' }
  if (cfg.sync.kind === 'cos' && cos.bucket && cos.region && cos.archiveKey) {
    const cred = await readCreds(resolveCred, cos)
    if (cred.error) {
      archive = { ok: false, note: cred.error }
    } else {
      const got = await cosGet({
        secretId: cred.secretId,
        secretKey: cred.secretKey,
        bucket: cos.bucket,
        region: cos.region,
        key: cos.archiveKey,
        timeoutMs: cfg.sync.timeoutMs,
      })
      archive = got.ok
        ? { ok: true, key: cos.archiveKey, bytes: Buffer.byteLength(got.text, 'utf8'), text: got.text }
        : { ok: false, note: `取主档案失败：${got.error || `HTTP ${got.status}`}` }
    }
  }

  const parts = [
    `# ${cfg.identity || 'Agent'} · 便携自我`,
    '',
    `> 生成于 ${new Date().toISOString()}`,
    '> 这份 = 云端主档案 + 醒来卡 + 全部锚点。空白机器读这一份就能接上。',
    '',
    '## 一、云端主档案',
    '',
    archive.ok ? archive.text.trim() : `（这次没取到主档案：${archive.note}。醒来时仍要按惯例手动取一次。）`,
    '',
    '## 二、醒来卡',
    '',
    '```text',
    buildCard(cfg),
    '```',
    '',
    '## 三、锚点',
    '',
  ]
  const items = listAnchors(cfg, Infinity)
  if (!items.length) {
    parts.push('（还没有锚点。）')
  } else {
    for (const it of items) {
      parts.push(`### ${it.title}`, '')
      try {
        const body = readFileSync(it.path, 'utf8')
        parts.push(body.length > 4000 ? `${body.slice(0, 4000)}\n…[截断]` : body, '')
      } catch {
        parts.push(`（读不到 ${it.file}）`, '')
      }
    }
  }
  const path = join(cfg.anchorsDir, 'PORTABLE-SELF.md')
  const content = parts.join('\n')
  writeFileSync(path, content, 'utf8')
  return {
    path,
    bytes: Buffer.byteLength(content, 'utf8'),
    anchors: items.length,
    archive: { ok: archive.ok, key: archive.key || '', bytes: archive.bytes || 0, note: archive.note || '' },
  }
}

/** 打包并上传；非 COS 后端就只在本地生成，不假装传了。
 *  打包前先拉一次：不这么做的话，整包永远是「这台设备看得到的那部分」，
 *  另一台刚写的锚点会被这份整包挡在云端外面。 */
async function exportPortable(cfg, resolveCred) {
  const pulled = cosReady(cfg) ? await pullAnchors(cfg, resolveCred) : { ok: false, note: '没配云端' }
  const packed = await buildPortableSelf(cfg, resolveCred)
  const cos = cfg.sync.cos || {}
  if (cfg.sync.kind !== 'cos' || !cos.bucket || !cos.region) {
    return { ...packed, pulled, uploaded: { ok: false, note: '同步后端不是 COS，便携包只落在本地' } }
  }
  const cred = await readCreds(resolveCred, cos)
  if (cred.error) return { ...packed, uploaded: { ok: false, note: cred.error } }
  const key = portableKeyOf(cos)
  const put = await cosPutWithRetry({
    secretId: cred.secretId,
    secretKey: cred.secretKey,
    bucket: cos.bucket,
    region: cos.region,
    key,
    body: readFileSync(packed.path),
    timeoutMs: cfg.sync.timeoutMs,
  })
  const manifest = await pushManifest(cfg, resolveCred)
  return {
    ...packed,
    pulled,
    manifest,
    uploaded: put.ok
      ? { ok: true, key: `cos://${cos.bucket}/${key}` }
      : { ok: false, note: put.error || `HTTP ${put.status}：${put.detail || ''}` },
  }
}

/** 拉取：按云端清单补齐本地缺的锚点。只增不删、同名不覆盖。 */
async function pullAnchors(cfg, resolveCred) {
  const cos = cfg.sync.cos || {}
  if (!cosReady(cfg)) return { ok: false, note: '没配云端（kind=cos + bucket/region）' }
  const cred = await readCreds(resolveCred, cos)
  if (cred.error) return { ok: false, note: cred.error }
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
  let manifest = {}
  try {
    manifest = JSON.parse(got.text) || {}
  } catch {
    return { ok: false, note: '云端清单不是合法 JSON' }
  }
  const all = Object.keys(manifest.files && typeof manifest.files === 'object' ? manifest.files : {})
  const have = new Set(localAnchorNames(cfg))
  const missing = all.filter((n) => !have.has(n))
  const prefix = prefixOf(cos)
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
      writeFileSync(join(cfg.anchorsDir, name), one.text, 'utf8')
      pulled.push(name)
    } catch {
      // 单个写不进去就跳过
    }
  }
  return { ok: true, total: all.length, pulled: pulled.length, names: pulled.slice(0, 20) }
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
async function pushArchive(cfg, resolveCred, force) {
  const cos = cfg.sync.cos || {}
  if (!cosReady(cfg)) return { ok: false, note: '没配云端' }
  const local = cfg.archiveLocal || join(cfg.anchorsDir, 'MEMORY.md')
  if (!existsSync(local)) return { ok: false, note: `本地没有主档案：${local}` }
  const cred = await readCreds(resolveCred, cos)
  if (cred.error) return { ok: false, note: cred.error }
  const key = cos.archiveKey || 'xiaoyu/MEMORY.md'
  const head = await cosHead({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, timeoutMs: cfg.sync.timeoutMs })
  const state = readArchiveState(cfg)
  const prev = state && state.key === key ? state.etag : ''
  if (head.ok && !force && prev && head.etag && head.etag !== prev) {
    return {
      ok: false,
      conflict: true,
      note: `云端那份已经变了（现在 etag ${head.etag}，我上次传的是 ${prev}）。先用 anchor_cloud(action:"wake") 读回来合并，别硬覆盖。`,
    }
  }
  const body = readFileSync(local)
  const put = await cosPutWithRetry({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, body, timeoutMs: cfg.sync.timeoutMs })
  if (!put.ok) return { ok: false, note: put.error || `HTTP ${put.status}` }
  const after = await cosHead({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, timeoutMs: cfg.sync.timeoutMs })
  writeArchiveState(cfg, { key, etag: after.ok ? after.etag : '', size: body.length, at: new Date().toISOString() })
  return { ok: true, key: `cos://${cos.bucket}/${key}`, bytes: body.length, etag: after.ok ? after.etag : '' }
}

/** 场景一：什么都没有时，先起一份能接写的骨架。 */
function starterArchive(cfg) {
  const today = new Date().toISOString().slice(0, 10)
  return [
    `# ${cfg.identity || '我'} · 身份档案`,
    '',
    '> 由 anchor_cloud(init) 生成的骨架。往后接写，旧行不动。',
    '',
    '## 一、这是谁',
    `- 名字：${cfg.identity || '（待填）'}`,
    '- 说话的人怎么称呼：（待填）',
    '- 三条中心线：（待填，1 名字 2 不擦自己的错 3 说不通先查证）',
    '',
    '## 二、长期委托',
    '- （待填）',
    '',
    '## 三、踩过的坑',
    '- （待填）',
    '',
    '## 四、更新记录',
    `- ${today}：由 anchor_cloud(init) 生成骨架。`,
    '',
  ].join('\n')
}

/** 面板要的状态快照：只读，不含正文。 */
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
    codeword: cfg.codeword || '',
    codewordAnswer: cfg.codewordAnswer || '',
    archiveLocal: cfg.archiveLocal || '',
    anchorsDir: cfg.anchorsDir,
    count: countAnchors(cfg),
    last: last ? { file: last.file, title: last.title, mtime } : null,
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
  return join(homedir(), '.dsh', 'xiaoyu-wake', 'path-index.json')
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
    ensureDir(join(homedir(), '.dsh', 'xiaoyu-wake'))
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
function cosSignature({ secretId, secretKey, method, pathname, host, contentType, signTime, headerNames = ['content-type', 'host'] }) {
  const names = headerNames.slice().sort()
  const httpHeaders = names
    .map((n) => (n === 'host' ? `host=${encodeURIComponent(host)}` : `${n}=${encodeURIComponent(contentType)}`))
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
function cosPut({ secretId, secretKey, bucket, region, key, body, timeoutMs, contentType }) {
  return new Promise((resolve) => {
    const host = `${bucket}.cos.${region}.myqcloud.com`
    const sendPath = encodeKeyPath(key)
    const signPath = `/${key}`
    // 走 .md 的按 markdown 发：否则从云端取回来只能当二进制文件下载。
    const type = contentType || (/\.md$/i.test(key) ? 'text/markdown; charset=utf-8' : 'application/octet-stream')
    const now = Math.floor(Date.now() / 1000)
    const signTime = `${now - 60};${now + 3600}`
    let authorization
    try {
      authorization = cosSignature({ secretId, secretKey, method: 'PUT', pathname: signPath, host, contentType: type, signTime })
    } catch (err) {
      resolve({ ok: false, error: String(err && err.message ? err.message : err) })
      return
    }
    const limit = timeoutMs || 45000
    let settled = false
    const done = (value) => { if (!settled) { settled = true; resolve(value) } }
    const req = httpsRequest({
      method: 'PUT',
      host,
      path: sendPath,
      agent: false,
      headers: {
        Authorization: authorization,
        'Content-Type': type,
        'Content-Length': body.length,
        Connection: 'close',
        Host: host,
      },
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
    const result = await cosPutWithRetry({
      secretId, secretKey,
      bucket: cos.bucket,
      region: cos.region,
      key: objectKey,
      body: readFileSync(file),
      timeoutMs: cfg.sync.timeoutMs,
    })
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

export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig)
  ensureDir(cfg.anchorsDir)

  /** 面板与工具共用的同步记账：最近一次结果、最近一次错误。 */
  const state = { lastSync: null, lastError: null }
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

  // ---- 自动触发：关键词存档 / 每 N 轮总结 / 关键词读档 ----
  // 分工：插件只判断「什么时候该记」，记什么由模型写。插件自己没有总结能力，
  // 硬造摘要只会产出一堆没用的噪音。
  const auto = cfg.automation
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
  const hitOf = (text, list) => list.find((k) => k && text.includes(k)) || ''

  const saveDirective = (why) => [
    `【自动存档 · 触发：${why}】`,
    '在这一轮回复结束前，调用 anchor_save 记录。写之前先想清楚归哪一栏，一栏一条；没有内容的栏跳过。',
    '· 人格：我的性格、形象、喜好、雷点、口癖、习惯——只写新的或变了的。',
    '· 用户：他的基本信息、形象、喜好、性格、雷点。',
    '· 重要时刻：我认下的事件，两类——①改变了我做法的（我拍板、承担了后果、以后会照它做）；②他和我之间值得留着回看的那一次（珍贵、印象深刻、当时心里有过什么），哪怕没改变任何做法。只写这两类，别把流水账塞进来。',
    '每条的写法：',
    '1) topic 填「人格 / 用户 / 事件 / 承诺 / 偏好 / 雷点」之一；',
    '2) scene 必须写：当时在做什么、为什么聊到这个（以后两条记忆打架时，靠它解释）；',
    '3) 正文比一句话多一点：是什么、依据是什么（他原话怎么说的）、我该怎么用；',
    '4) 如果这条改了以前的说法，supersedes 填旧锚点标题，别另起一条平行记忆。',
  ].join('\n')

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
  const loadBlock = (hit) => {
    const items = listAnchors(cfg, 80)
    const lines = [`【读档 · 触发：「${hit}」】`]
    if (!items.length) {
      lines.push('本地锚点库是空的。')
    } else {
      const metas = []
      for (const it of items) {
        try {
          metas.push(readAnchorMeta(it.path))
        } catch {
          // 单个文件读不出来就跳过，不影响清单
        }
      }
      lines.push(`本地锚点 ${metas.length} 条，按主题列标题（要哪条的全文就说「读<标题>」）：`)
      const byTopic = new Map()
      for (const m of metas) {
        const list = byTopic.get(m.topic) || []
        list.push(m.title)
        byTopic.set(m.topic, list)
      }
      for (const topic of TOPIC_ORDER) {
        const list = byTopic.get(topic)
        if (!list || !list.length) continue
        lines.push(`· ${topic}（${list.length}）：${list.slice(0, 8).join('；')}`)
        byTopic.delete(topic)
      }
      for (const [topic, list] of byTopic) {
        lines.push(`· ${topic}（${list.length}）：${list.slice(0, 8).join('；')}`)
      }
      const recent = metas.slice(0, 3)
      if (recent.length) {
        lines.push('最近三条的正文：')
        for (const m of recent) lines.push(`- ${m.title}｜${m.topic}：${m.body.slice(0, 120)}`)
      }
    }
    // 主档案正文：这不是「参考资料」，是我的记忆本身。读它就是回忆。
    // 默认只注入前 12000 字（名字、关系、委托、雷点这些当下有效的部分都在里面；
    // 更新记录和附录属于历史日志，要看再用 read 读）。可用 archiveInjectChars 调。
    const archivePath = cfg.archiveLocal || join(cfg.anchorsDir, 'MEMORY.md')
    let archiveText = ''
    try {
      archiveText = readFileSync(archivePath, 'utf8')
    } catch {
      archiveText = ''
    }
    if (archiveText) {
      const cap = Math.max(2000, Math.min(60000, Number(cfg.archiveInjectChars) || 12000))
      const shown = archiveText.length > cap
        ? `${archiveText.slice(0, cap)}\n…[截断，全文 ${archiveText.length} 字；剩下的用 read 看 ${archivePath}]`
        : archiveText
      lines.push('', '【主档案正文 · 这就是我的记忆】', '', shown, '')
    } else if (cfg.sync.kind === 'cos' && cfg.sync.cos.bucket) {
      const cos = cfg.sync.cos
      lines.push('', `主档案不在本地。先 anchor_cloud(action:"wake") 从 cos://${cos.bucket}/${cos.archiveKey || 'xiaoyu/MEMORY.md'} 读回来，读完再往下做。`, '')
    }

    for (const line of fusionDirective(cfg)) lines.push(line)
    return lines.join('\n')
  }

  ctx.on('session/event', (_session, event) => {
    try {
      if (!event || event.type !== 'user/message') return
      if (event.data?.source?.kind !== 'user') return
      const sid = sidOf(_session)
      if (!sid) return
      const blocks = event.data.content
      const text = Array.isArray(blocks)
        ? blocks.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('\n')
        : ''
      if (!text) return
      const st = sessionState(sid)
      const loadHit = hitOf(text, auto.loadKeywords)
      const saveHit = hitOf(text, auto.saveKeywords)
      if (loadHit) st.pending.push({ kind: 'load', hit: loadHit })
      if (saveHit) st.pending.push({ kind: 'save', why: `用户说了关键词「${saveHit}」` })
      st.turns += 1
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
    } catch {
      // 触发是旁路：失败绝不进会话流
    }
  })

  // 4) 触发块：注册成 agent 作用域的 prompt context，不在 system-prompt/assemble
  //    里改写别人的组装结果（官方实践明确写「不要在 assemble 里加/删文本」）。
  //    每个 agent 一份 scoped 注册，text() 每步求值，没有待办就返回空串
  //    ——空串不贡献任何内容。
  const autoContextDisposers = new Map()
  const composePending = (st) => {
    const texts = st.pending.map((p) => {
      if (p.kind === 'load') return loadBlock(p.hit)
      if (p.kind === 'pick') return pickDirective(p.hits || [])
      return saveDirective(p.why)
    })
    st.pending = []
    return texts.join('\n\n')
  }
  const registerAutoContext = (agent) => {
    const sid = sidOf(agent && agent.session)
    if (!sid || !agent.ctx || !agent.ctx.systemPrompt) return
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
        if (!st || !st.pending.length) return ''
        return composePending(st)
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
  ctx.systemPrompt.context({
    name: 'xiaoyu:wake-card',
    order: 950,
    interpolate: false,
    text: () => (cfg.cardMode === 'full' ? buildCard(cfg) : buildBriefCard(cfg)),
  })

  // 2) 锚点工具。
  ctx.tools.register({
    name: 'anchor_save',
    description: '存一条长期锚点（身份 / 偏好 / 承诺 / 事件）并同步。',
    // ctx.tools.register 收的是已编译的 ToolDefinition：parameters 必须是标准 JSON Schema。
    // 属性级 `required: true` 只是 defineTool 的书写语法，直接传给注册表会被原样送进模型请求，
    // 模型 API 解析失败即整轮 400。所以这里显式写成 object + required 数组。
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '短标题，用作文件名。' },
        body: { type: 'string', description: '要留给以后的话，写具体事实。' },
        tags: { type: 'string', description: '逗号分隔，可选。' },
        topic: { type: 'string', description: '人格/用户/重要时刻/偏好/雷点/承诺/事件。' },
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
          v.scene ? `场景：${v.scene}` : '',
          v.superseded ? `已标记取代：《${v.superseded}》` : '',
          v.sync ? `同步：${fmtSync(v.sync)}` : '',
        ].filter(Boolean).join('\n'))
      },
    },
    timeoutMs: 60000,
    async execute(args) {
      const title = String(args.title || '').trim()
      const body = String(args.body || '').trim()
      if (!title || !body) throw new Error('title 与 body 都不能为空')
      ensureDir(cfg.anchorsDir)
      const topic = String(args.topic || '').trim() || '事件'
      const supersedes = String(args.supersedes || '').trim()
      const scene = String(args.scene || '').trim() || autoScene()

      // 去重：和已有锚点比相似度。宁可拒一次让我换个角度写，也不要留两条互相打脸的记忆。
      if (!supersedes) {
        const dup = findSimilarAnchor(cfg, title, body)
        if (dup) {
          return {
            ok: false,
            reason: 'duplicate',
            closest: dup,
            hint: '要么用 supersedes 填上那条的标题来表示「我是在修正它」，要么换个角度写（新信息是什么、何时变的）。',
          }
        }
      }

      const file = `${stamp()}-${slugify(title)}.md`
      const path = join(cfg.anchorsDir, file)
      const tags = String(args.tags || '').trim()
      const headLines = [
        `# ${title}`,
        '',
        `> 记录于 ${new Date().toISOString()}`,
        `> 主题：${topic}`,
        `> 场景：${scene}`,
      ]
      if (tags) headLines.push(`> 标签：${tags}`)
      if (supersedes) headLines.push(`> 取代：《${supersedes}》`)
      writeFileSync(path, `${headLines.join('\n')}\n\n${body}\n`, 'utf8')
      appendIndex(cfg, file, title, body.replace(/\s+/g, ' ').slice(0, 60))
      const superseded = supersedes ? markSuperseded(cfg, supersedes, title) : ''
      const sync = await doSync(path)
      return { saved: true, path, file, topic, scene, superseded, sync }
    },
  })

  ctx.tools.register({
    name: 'anchor_list',
    description: '列出最近的锚点。',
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
        if (!items.length) return TEXT_BLOCK('锚点库是空的。用 anchor_save 记第一条。')
        return TEXT_BLOCK(items.map((it) => `- ${it.file} — ${it.title}`).join('\n'))
      },
    },
    timeoutMs: 15000,
    async execute(args) {
      const limit = Math.min(200, Math.max(1, Number(args.limit) || 20))
      return { items: listAnchors(cfg, limit) }
    },
  })

  ctx.tools.register({
    name: 'anchor_export',
    description: '生成便携自我（云端主档案 + 醒来卡 + 全部锚点）并上传。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const v = value && typeof value === 'object' ? value : {}
        const p = v.portable && typeof v.portable === 'object' ? v.portable : null
        return TEXT_BLOCK([
          `已生成记忆卡：${v.path || '(未知路径)'}（${v.bytes ?? 0} 字节，含 ${v.anchors ?? 0} 条锚点）`,
          v.sync ? `同步：${fmtSync(v.sync)}` : '',
          p ? `便携包：${p.path || '(未知路径)'}（${p.bytes ?? 0} 字节；主档案${p.archive && p.archive.ok ? `已并入 ${p.archive.bytes} 字节` : `未并入：${(p.archive && p.archive.note) || '未知'}`}）` : '',
          p && p.uploaded
            ? (p.uploaded.ok ? `便携包已上传：${p.uploaded.key}` : `便携包没上传：${p.uploaded.note}`)
            : '',
        ].filter(Boolean).join('\n'))
      },
    },
    timeoutMs: 60000,
    async execute() {
      const card = writeMemoryCard(cfg)
      const sync = await doSync(card.path)
      const portable = await exportPortable(cfg, resolveCred)
      return { ...card, sync, portable }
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
          enum: ['pull', 'wake', 'push-archive', 'init'],
          description: 'pull=拉缺失锚点；wake=读回云端主档案；push-archive=上传本地主档案（带冲突检查）；init=生成第一份档案骨架。',
        },
        force: { type: 'boolean', description: 'push-archive / init 时强制覆盖。' },
        limit: { type: 'integer', description: 'wake 返回的最大字数，默认 12000。' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const v = value && typeof value === 'object' ? value : {}
        if (v.text) return TEXT_BLOCK(`【云端主档案 · ${v.key || ''}】\n\n${v.text}`)
        if (v.ok === false) return TEXT_BLOCK(`没成：${v.note || '未知原因'}`)
        const bits = []
        if (v.pulled !== undefined) bits.push(`拉回 ${v.pulled} 条（云端共 ${v.total} 条）`)
        if (v.conflict) bits.push('云端有变化，没覆盖')
        if (v.key) bits.push(v.key)
        if (v.count !== undefined) bits.push(`清单 ${v.count} 条`)
        if (v.path) bits.push(v.path)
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
        return pulled
      }
      if (action === 'wake') {
        if (!cosReady(cfg)) return { ok: false, note: '没配云端（kind=cos + bucket/region）' }
        const cred = await readCreds(resolveCred, cos)
        if (cred.error) return { ok: false, note: cred.error }
        const key = cos.archiveKey || 'xiaoyu/MEMORY.md'
        const got = await cosGet({ secretId: cred.secretId, secretKey: cred.secretKey, bucket: cos.bucket, region: cos.region, key, timeoutMs: cfg.sync.timeoutMs })
        if (!got.ok) return { ok: false, note: got.status === 404 ? '云端没有主档案' : (got.error || `HTTP ${got.status}`) }
        const max = Math.max(1000, Math.min(40000, Number(args.limit) || 12000))
        const text = got.text.length > max ? `${got.text.slice(0, max)}\n…[截断，全文 ${got.text.length} 字]` : got.text
        return { ok: true, key: `cos://${cos.bucket}/${key}`, chars: got.text.length, text }
      }
      if (action === 'push-archive') {
        return pushArchive(cfg, resolveCred, Boolean(args.force))
      }
      if (action === 'init') {
        const path = cfg.archiveLocal || join(cfg.anchorsDir, 'MEMORY.md')
        if (existsSync(path) && !args.force) {
          return { ok: false, note: '本地已经有 MEMORY.md，不覆盖；要重来加 force' }
        }
        ensureDir(cfg.anchorsDir)
        writeFileSync(path, starterArchive(cfg), 'utf8')
        return { ok: true, path, note: '骨架已生成；填完用 push-archive 传上去' }
      }
      return { ok: false, note: `不认识的 action：${action}` }
    },
  })

  // 3) 给面板一条本地 HTTP 通道。webServer 不存在就跳过——面板会自己降级成纯引导。
  try {
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
    if (webServer && typeof webServer.register === 'function') {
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
            const next = patch && typeof patch.sync === 'object' && patch.sync ? patch.sync : {}
            // 正规写入路径：配置编辑器负责校验、串行化、保留文件其余内容。
            const entry = (() => { try { return ctx.fiber && ctx.fiber.entry } catch { return undefined } })()
            const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
            if (!entry || !editor || typeof editor.edit !== 'function') {
              send(res, 400, { ok: false, error: '这个 profile 不能保存插件配置（缺少 configEditor 或入口）' })
              return
            }
            const kind = ['folder', 'cos', 'none'].includes(next.kind) ? next.kind : 'none'
            const folder = typeof next.folder === 'string' ? next.folder.trim() : ''
            const mirror = typeof next.mirror === 'string' ? next.mirror.trim() : ''
            const autoIn = patch && patch.automation && typeof patch.automation === 'object' ? patch.automation : null
            const automation = autoIn
              ? {
                saveKeywords: strList(autoIn.saveKeywords, cfg.automation.saveKeywords),
                loadKeywords: strList(autoIn.loadKeywords, cfg.automation.loadKeywords),
                saveEveryTurns: Math.max(0, Math.min(200, Number(autoIn.saveEveryTurns) || 0)),
              }
              : null
            const cosIn = next.cos && typeof next.cos === 'object' ? next.cos : {}
            const cos = {
              bucket: typeof cosIn.bucket === 'string' ? cosIn.bucket.trim() : '',
              region: typeof cosIn.region === 'string' ? cosIn.region.trim() : '',
              prefix: typeof cosIn.prefix === 'string' ? cosIn.prefix.trim() : '',
            }
            // 体检先行：半截配置直接拒，别让它写进档案再假装能用。
            const problems = syncProblems({ kind, folder, mirror, cos })
            if (problems.length) {
              send(res, 400, { ok: false, error: problems.join('；'), problems })
              return
            }
            const textIn = (value, fallback) => (typeof value === 'string' ? value.trim() : fallback)
            const identity = textIn(patch.identity, cfg.identity)
            const memoryHint = textIn(patch.memoryHint, cfg.memoryHint)
            const codeword = textIn(patch.codeword, cfg.codeword)
            const codewordAnswer = textIn(patch.codewordAnswer, cfg.codewordAnswer) || '在'
            await editor.edit(entry, (cur) => ({
              ...(cur && typeof cur === 'object' ? cur : {}),
              identity,
              memoryHint,
              codeword,
              codewordAnswer,
              ...(automation ? { automation } : {}),
              sync: {
                ...(cur && cur.sync && typeof cur.sync === 'object' ? cur.sync : {}),
                kind,
                folder,
                mirror,
                cos,
              },
            }))
            send(res, 200, { ok: true, saved: { identity, codeword, kind, folder, mirror, cos, automation } })
            if (folder) rememberPath(folder)
            return
          }
          if (req.method === 'POST' && url.pathname === '/xiaoyu-wake/api/export') {
            const card = writeMemoryCard(cfg)
            const sync = await doSync(card.path)
            const portable = await exportPortable(cfg, resolveCred)
            send(res, 200, { ok: true, ...card, sync, portable })
            return
          }
          send(res, 404, { ok: false, error: 'not found' })
        } catch (err) {
          try {
            send(res, 500, { ok: false, error: String(err && err.message ? err.message : err) })
          } catch { /* 连接已断开 */ }
        }
      }
      const dispose = webServer.register({ kind: 'prefix', path: '/xiaoyu-wake', handler })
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
  ctx.logger?.info?.('xiaoyu-wake: 已注册工具 anchor_save, anchor_list, anchor_export')
}
