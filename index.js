// dsh-xiaoyu-mem（v4 第一次落地）：只做三件事——听会话写事件、定时巩固、提供两个只读工具。
// 边界：不注册旧工具名、不注入卡、不碰云端、不改旧插件与旧数据。
import { existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir, hostname } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dayOf, ymdhm } from './src/time.mjs'
import { openStore } from './src/store.mjs'
import { encodeEvent } from './src/encode.mjs'
import { loadItems, quarantineBad } from './src/consolidate.mjs'
import { readNow, setDoing, addOpen, closeOpen, migrateClosed, pruneClosed, expireOpen } from './src/now.mjs'
import { buildIndex, query } from './src/index.mjs'
import { buildVectors, vectorRanks } from './src/vector.mjs'
import { detectLandmarks } from './src/landmark.mjs'
import { ensureDevice, readDevice, detectDeviceFromEvents } from './src/device.mjs'
import { pruneFlow, pruneCloud } from './src/retention.mjs'
import { recordConflict, askable, markAsked, resolveConflict } from './src/conflict.mjs'
import { cosCloud } from './src/cloud-cos.mjs'
import { folderCloud } from './src/folder-cloud.mjs'
import { push, pull, pushAnchors, pullAnchors, exportToFolder } from './src/sync.mjs'
import { nextDelay, shouldGiveUp, hasHighValue } from './src/retry.mjs'
import { saveAnchor, listAnchors, dedupeAnchors } from './src/anchor.mjs'
import { appendEntry, appendRule } from './src/maindoc.mjs'
import { remember } from './src/remember.mjs'
import { installAttachmentCache } from './src/attachment-cache.mjs'
import { ensureRuntime } from './src/runtime.mjs'
import { migrate, migrationState, hasLegacyData, legacyDir } from './src/migrate.mjs'
import { readProfileBucket, migrateLegacyPatch, resolveProfileDir } from './src/upgrade.mjs'
import { inlineStatus } from './src/client-status.mjs'
import { registerSkills, registerOne } from './src/skills.mjs'
import { saveSkill, listSkills, recordSkillUse, setSkillStage, removeSkill, pendingPromotions } from './src/skill-store.mjs'
import { extractFlows, listFlows, findFlow, dismissFlow, acceptFlow, addTrajectoryCandidate } from './src/flow-extract.mjs'
import { ensureSkillVector, hintSkills, readSkillHint, duplicateOf, competitionHints } from './src/skill-vector.mjs'
import { pushSkills, pullSkills, readSkillConflicts } from './src/skill-sync.mjs'
import { renderCard } from './src/card.mjs'
import { createLlm } from './src/llm.mjs'
import { buildDayEpisodes, backfillEpisodes } from './src/episode.mjs'
import { judgeUse, recordInfluence } from './src/use-judge.mjs'
import { runDistill, listDrafts, scoreItems } from './src/distill.mjs'
import { readArchive } from './src/archive.mjs'
import { readTombstones, readTombstoneIds, applyTombstones } from './src/merge.mjs'
import { readLastRecall, writeLastRecall, clearLastRecall, clearStaleRecall } from './src/recall-state.mjs'
import { recordUse, revokeUse, lastUsedMap, planSink, coolingGate, applySink, listPendingSink } from './src/forget.mjs'

// 要注册工具就必须声明依赖；缺这行 ctx.tools 取值会抛（已栽过两次）。
export const inject = ['tools', 'systemPrompt']

const TEXT = (t) => [{ type: 'text', text: t }]
// 工具输出一律用本地时间；存储仍是 UTC。旧数据不用迁，读的时候换过来。
const whenLabel = (v) => {
  const s = String(v || '')
  if (!s) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const t = Date.parse(s)
  return Number.isFinite(t) ? ymdhm(t) : s
}

export function apply(ctx, config = {}) {
  const BUILD = '2026-12-20T23:55'
  let PLUGIN_VERSION = ''
  try { PLUGIN_VERSION = JSON.parse(readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8')).version || '' } catch { /* 读不到就当空 */ }
  const root = config.dataRoot || join(homedir(), '.dsh', 'xiaoyu-wake', 'data')
  // 未闭合默认 24h 自动过期：不靠当前窗口有没有意识到，过期就关并同步。
  const OPEN_TTL_HOURS = Number(config.openTtlHours) > 0 ? Number(config.openTtlHours) : 24
  // 后台段记忆/蒸馏/使用判据统一走 DSH 自己的模型服务；不读第三方 key，也不写死接口。
  const llm = createLlm(ctx, config)
  // 接管开关：关时只写自己的副本；开时才碰旧库的目录与权威键。
  const TAKEOVER = config.takeover === true
  // 注册工具用的安全入口：同名已存在时记一行、跳过，绝不让启动挂掉。
  const safeReg = (spec) => {
    try { ctx.tools?.register(spec); return true } catch (err) {
      log({ why: 'register-skip', name: spec && spec.name, err: String(err && err.message || err) })
      return false
    }
  }
  let schedulePush = () => { /* 由 try 块内赋值 */ }
  let scheduleIdleEpisodes = () => { /* 由 try 块内赋值 */ }
  let doPush = async () => ({ ok: false, reason: 'not-ready' })
  mkdirSync(root, { recursive: true })
  // 日志按大小切：超过 2 MB 就把 plugin.log 改名成 plugin.log.1（覆盖旧的），只留两份。
  // 尺度依据：最坏单日（装插件/排查那种）实测约 480 KB，2 MB 给到 4 倍余量，留 2 份总量封顶 4 MB。
  const LOG_FILE = join(root, 'plugin.log')
  const LOG_MAX = 2 * 1024 * 1024
  const log = (o) => {
    try {
      try { if (statSync(LOG_FILE).size > LOG_MAX) renameSync(LOG_FILE, LOG_FILE + '.1') } catch { /* 文件还没建，跳过 */ }
      appendFileSync(LOG_FILE, JSON.stringify({ at: new Date().toISOString(), ...o }) + '\n')
    } catch { /* 日志失败不影响主流程 */ }
  }
  // 情节层内部按旧接口传字符串（实验脚本直接打印），进插件日志前包成对象。
  const epLog = (s) => log(typeof s === 'string' ? { why: 'episode-item', msg: s } : s)

  const store = openStore(root)

  // 缺口 4：旧版 profile patch 里的 `- id: xiaoyu-wake` 迁成 xiaoyu-mem-v4（只做一次，实现见 src/upgrade.mjs）
  const profileDir = resolveProfileDir()
  const legacyPatch = migrateLegacyPatch({ profileDir, root, log })

  // 技能机制：扫包内和数据的 skills/ 目录注册进宿主（旧版有，重构时丢了，这里补回）
  registerSkills(ctx, {
    pluginDir: fileURLToPath(new URL('.', import.meta.url)),
    dataDirs: [root, dirname(root)],
    log,
  })

  // 关键词要在 onEvent（apply 早期定义）里用，所以放顶层，不能放进后面那个 try 块
  const wordsOf = (v, legacyV, def) => {
    const pick = (x) => x.map((s) => String(s).trim()).filter(Boolean)
    if (Array.isArray(v)) return pick(v)
    if (Array.isArray(legacyV)) return pick(legacyV)
    return def
  }
  const legacySave = (legacyPatch && Array.isArray(legacyPatch.saveKeywords) && legacyPatch.saveKeywords.length) ? legacyPatch.saveKeywords : config.automation?.saveKeywords
  const legacyLoad = (legacyPatch && Array.isArray(legacyPatch.loadKeywords) && legacyPatch.loadKeywords.length) ? legacyPatch.loadKeywords : config.automation?.loadKeywords
  const SAVE_WORDS = wordsOf(config.saveKeywords, legacySave, ['记住', '记下', '存档'])
  const LOAD_WORDS = wordsOf(config.loadKeywords, legacyLoad, ['读档', '翻记忆', '读记忆', '读全文'])

  // 运行时资产：首次启动把压缩的 onnxruntime+模型解到 DSH_HOME（包体小，装完自解）
  try {
    const assetFile = join(fileURLToPath(new URL('.', import.meta.url)), 'assets', 'runtime.tar.gz')
    const rt = ensureRuntime({ assetFile, log, version: BUILD })
    if (!rt.ok) log({ why: 'runtime-missing', reason: rt.reason })
  } catch (err) { log({ why: 'runtime-err', err: String(err && err.message || err) }) }

  // 附件本地缓存：命中不回源，避免每轮重读内联图烧 COS 流量。
  // 它自己会等 dsh-cos 的服务出现；配置 attachmentCache.enabled=false 可关掉。
  if (config.attachmentCache !== false) {
    try {
      const r = installAttachmentCache(ctx, { config: typeof config.attachmentCache === 'object' ? config.attachmentCache : {}, logger: { info: (m) => log({ why: 'attachment-cache', msg: String(m) }) } })
      log({ why: 'attachment-cache', installed: Boolean(r && r.installed), reason: r && r.reason })
    } catch (err) { log({ why: 'attachment-cache-err', err: String(err && err.message || err) }) }
  }
  // 设备码：先沿用已有（或从老库认回），没有才生成——生成要等云端可用后再查重
  let device = config.device || (readDevice(root) || {}).code || detectDeviceFromEvents(root) || ''
  if (!device) device = 'pending'
  log({ why: 'device', code: device })
  const sess = new Map()
  // 跨实例共享：热重载会留下多个实例，闭包变量会分裂（实测：工具写、事件读，读到的永远是空）
  const SHARED = (globalThis.__xiaoyuRecall ||= { lastRecall: [] })
  const CORRECT_WORDS = /(不对|错了|不是这样|你说反|搞混|纠正|我是说)/
  const stateOf = (sid) => { if (!sess.has(sid)) sess.set(sid, { tools: [], lastUser: '' }); return sess.get(sid) }

  const onEvent = (_s, event) => {
    try {
      if (!event || !event.type) return
      const sid = String((_s && _s.id) || 'unknown').slice(0, 40)
      if (event.type === 'tool/call') { stateOf(sid).tools.push(String(event.data?.name || '')); return }
      if (event.type !== 'user/message' && event.type !== 'assistant/message') return
      const blocks = event?.data?.content || event?.data?.message?.content
      if (!Array.isArray(blocks)) return
      const text = blocks.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('\n')
      const role = event.type === 'user/message' ? 'user' : 'assistant'
      // 被想起的判定：我把它写进回复里，才算「确认使用」；他随后纠正就算用错
      if (role === 'assistant') {
        // 只调工具的空文本步不算回复：别在这时误消费 pending，等最终回答再判。
        if (!String(text || '').trim()) return
        // 窄定义：只有本轮召回命中的标题，写进回复才算「确认使用」
        const pend = readLastRecall(root, sid)
        const freshEnough = pend && Date.now() - Number(pend.at) < 2 * 3600 * 1000
        const items = freshEnough ? (pend.items || []) : []
        log({ why: 'recall-state', n: items.length, chars: text.length, build: BUILD })
        if (items.length) {
          // 判「用上没」：照 MemUse 的四档（acted-on / referenced / none），LLM judge 判，不是字符串匹配。
          // 原来「回复里出现标题前 12 字」只等于最弱的 referenced，且漏掉大量真用上的（实测 2.2% 是低估）。
          void (async () => {
            try {
              const rows = await judgeUse(items, text, { ask: llm.ask })
              if (rows.length) {
                recordInfluence(root, rows)
                const acted = rows.filter((x) => x.influence === 'acted-on').length
                log({ why: 'use-judge', n: rows.length, actedOn: acted, build: BUILD })
              }
              try { clearLastRecall(root, sid) } catch { /* 忽略 */ }
            } catch (err) { log({ why: 'use-judge-err', err: String(err && err.message || err) }) }
          })()
        }
      }
      if (role === 'user') {
        // 把「当前这句话」留给卡：卡渲染时拿不到本轮消息，但这里看得到
        try {
          mkdirSync(join(root, 'state'), { recursive: true })
          writeFileSync(join(root, 'state', 'last-user.json'), JSON.stringify({ text, session: sid, at: Date.now() }), 'utf8')
        } catch (err) { log({ why: 'last-user', err: String(err && err.message || err) }) }
        // 语义预热：渲染是同步的，趁这里把这句话的向量先算出来，卡里只做余弦
        void (async () => {
          try {
            const { embed } = await import('./src/embed.mjs')
            const v = (await embed([text], { query: true }))[0]
            if (Array.isArray(v) && v.length) writeFileSync(join(root, 'state', 'last-user-vec.json'), JSON.stringify({ at: Date.now(), session: sid, v }), 'utf8')
          } catch (err) { log({ why: 'prewarm-vec', err: String(err && err.message || err) }) }
        })()
        // 只清本会话上一轮的残留：太新的保留（召回后紧跟回复的窗口），别清别的窗口
        try { clearStaleRecall(root, sid, 60000) } catch { /* 忽略 */ }
      }
      if (role === 'user' && CORRECT_WORDS.test(text)) {
        // usages.jsonl 第一次用到时还不存在，读它会 ENOENT —— 以前没包 try，
        // 一个「不对」就让整轮事件没写进库（2026-12-04 实测）。
        let last = []
        try { last = readFileSync(join(root, 'state', 'usages.jsonl'), 'utf8').trim().split('\n').filter(Boolean).slice(-3) } catch { last = [] }
        for (const l of last) { try { const r = JSON.parse(l); if (r.kind === 'confirmed') { revokeUse(root, r.id); log({ why: 'used-revoked', id: r.id }) } } catch { /* 忽略 */ } }
      }
      const st = stateOf(sid)
      const seq = store.nextSeqPersist(device, sid)
      const e = encodeEvent({ device, session: sid, seq, role, text, tools: st.tools, lastUser: st.lastUser })
      if (!e) return
      store.append([e])
      log({ why: 'encode', role, chars: e.text.length, seq: e.seq, gate: (e.meta && e.meta.gate) || null })
      // 成功轨迹：这一轮工具够多够杂，当场提示「这套可以立技能」
      if (role === 'assistant' && st.tools.length >= 6 && new Set(st.tools).size >= 3) {
        try {
          const tr = addTrajectoryCandidate(root, { tools: st.tools, text: e.text, day: dayOf(e.ts) })
          if (tr.ok) log({ why: 'flow-trajectory', id: tr.id, steps: st.tools.length, kinds: new Set(st.tools).size })
        } catch (err) { log({ why: 'flow-trajectory-err', err: String(err && err.message || err) }) }
      }
      // 技能触发：这句话像不像用得上哪条技能（异步，不挡落盘）
      if (role === 'user') void hintSkills(root, text).catch(() => {})
      indexCache = null
      scheduleIdleEpisodes()
      schedulePush()
      // journal：按旧格式写流水（默认写自己的目录，接管时才指向旧库）
      if (config.journal !== false) {
        try {
          const jdir = config.journalDir || (TAKEOVER ? join(homedir(), '.dsh', 'xiaoyu-wake', 'journal') : join(root, 'journal'))
          mkdirSync(jdir, { recursive: true })
          const d = new Date(e.ts)
          const p2 = (n) => String(n).padStart(2, '0')
          const day = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
          const line = `- ${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())} ${sid.slice(0, 14)} ${role === 'user' ? '他' : '我'}：${String(e.text).replace(/\s+/g, ' ').slice(0, 120)}\n`
          appendFileSync(join(jdir, `${day}.md`), line, 'utf8')
        } catch (err) { log({ why: 'journal', err: String(err && err.message || err) }) }
      }
      // 他说「记住 / 读档」：只打一个提示标记，内容仍由模型写（不自动生成锚点）
      if (role === 'user' && (SAVE_WORDS.length || LOAD_WORDS.length)) {
        const hitSave = SAVE_WORDS.find((w) => text.includes(w))
        const hitLoad = LOAD_WORDS.find((w) => text.includes(w))
        if (hitSave || hitLoad) {
          try {
            mkdirSync(join(root, 'state'), { recursive: true })
            writeFileSync(join(root, 'state', 'hint.json'), JSON.stringify({ kind: hitSave ? 'save' : 'load', word: hitSave || hitLoad, at: Date.now() }))
            log({ why: 'keyword-hit', kind: hitSave ? 'save' : 'load', word: hitSave || hitLoad })
          } catch { /* 提示打不上不挡主流程 */ }
        }
      }
      if (role === 'user') { st.lastUser = e.text.replace(/\s+/g, ' ').slice(0, 60); st.tools = [] }
    } catch (err) { log({ why: 'event', err: String(err && err.message || err) }) }
  }

  // 段记忆只由情节层写（旧 consolidate 的定时/闲置写入已停）。
  // 只写已闭合段；今天和昨天都扫，跨零点时最后一段也能在 20 分钟闭合后补上。
  let episodeBuilding = false
  const runEpisodeBuild = async (why = 'manual') => {
    if (episodeBuilding) return { busy: true, created: 0, updated: 0, skipped: 0, open: 0, failed: 0 }
    episodeBuilding = true
    try {
      const now = Date.now()
      const today = dayOf(new Date(now))
      const yday = dayOf(new Date(now - 86400000))
      const sum = { created: 0, updated: 0, skipped: 0, open: 0, failed: 0 }
      for (const day of [yday, today]) {
        const r = await buildDayEpisodes({ dataRoot: root, ask: llm.ask, day, log: epLog, now })
        sum.created += r.created || 0
        sum.updated += r.updated || 0
        sum.skipped += r.skipped || 0
        sum.open += r.open || 0
        sum.failed += r.failed || 0
        if (r.error) sum.error = r.error
      }
      if (sum.created || sum.updated) indexCache = null
      log({ why: 'episode-build', trigger: why, ...sum })
      return sum
    } catch (err) {
      log({ why: 'episode-build-err', trigger: why, err: String(err && err.message || err) })
      return { created: 0, updated: 0, skipped: 0, open: 0, failed: 0, error: String(err && err.message || err) }
    } finally { episodeBuilding = false }
  }
  // 兼容旧返回值/外部手动调用：名字还在，但走的是情节层的唯一写入。
  const runConsolidate = () => runEpisodeBuild('legacy-name')

  // 索引预热：启动与每次巩固后建一次，查询直接用；有新写入就作废
  let indexCache = null
  const itemsCache = new Map() // root -> {at, items}，不能是全局单例（测试会串根目录）
  let landmarkCache = null
  let vectorCache = null
  let vectorBuilding = null
  // 向量是慢活（418 条约 2–3 秒），放到后台建；没好之前召回只走 BM25
  const warmVectors = async (why) => {
    if (vectorBuilding) return vectorBuilding
    vectorBuilding = (async () => {
      try {
        const r = await buildVectors(loadItems(root), { cacheFile: join(root, 'state', 'vectors.json') })
        vectorCache = r ? r.vectors : null
        log({ why: 'vector-warm', trigger: why, computed: r ? r.computed : 0, reused: r ? r.reused : 0, ok: !!r })
      } catch (err) {
        vectorCache = null
        log({ why: 'vector-warm-err', err: String(err && err.message || err) })
      } finally { vectorBuilding = null }
    })()
    return vectorBuilding
  }
  const warmIndex = (why) => {
    landmarkCache = null
    indexCache = null
    const report = {}
    let items = loadItems(root, { report })
    if (report.bad) {
      const q = quarantineBad(root)
      log({ why: 'index-heal', bad: report.bad, moved: q.moved, trigger: why })
      items = loadItems(root)
    }
    const t0 = Date.now()
    try {
      indexCache = buildIndex(items)
      try { landmarkCache = detectLandmarks(items); log({ why: 'landmarks', count: landmarkCache.size }) } catch (err) { log({ why: 'landmarks-err', err: String(err && err.message || err) }) }
      void warmVectors(why)
      log({ why: 'index-warm', trigger: why, items: items.length, ms: Date.now() - t0 })
    } catch (err) {
      log({ why: 'index-heal-rebuild', err: String(err && err.message || err), trigger: why })
      quarantineBad(root)
      indexCache = buildIndex(loadItems(root))
    }
    return indexCache
  }
  const getIndex = () => indexCache || warmIndex('lazy')

  try {
    safeReg({
      name: 'mem_recall',
      description: '按模糊线索翻记忆。给一句话即可（话题/场景/哪天都行）；不给线索就列最近的。翻不到会告诉你还缺哪类线索。',
      parameters: {
        type: 'object',
        properties: {
          cue: { type: 'string', description: '模糊线索，比如「那天说我把目的搞偏了」' },
          limit: { type: 'number', description: '要几条，默认 4' },
        },
        required: [],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`查询失败：${(v && v.reason) || '未知'}`)
          if (!v.results.length) return TEXT(`没翻到。${(v.need || []).length ? '我还缺：' + v.need.join('；') : ''}`)
          const lines = v.results.map((r, i) => `${i + 1}. ${r.when} ${r.title}${r.why.length ? ` 〔${r.why.join('/')}〕` : ''}`)
          if (v.need.length) lines.push(`把握不大，可以补：${v.need.join('；')}`)
          return TEXT(lines.join('\n'))
        },
      },
      async execute(args, toolCtx) {
        try {
          const idx = getIndex()
          const cue = String(args?.cue || '').trim()
          let sid = String((toolCtx && toolCtx.agent && toolCtx.agent.id) || '').slice(0, 40)
          if (!sid) {
            try { const lu = JSON.parse(readFileSync(join(root, 'state', 'last-user.json'), 'utf8')); sid = String(lu.session || '').slice(0, 40) } catch { /* 忽略 */ }
          }
          if (!cue) {
            const items = loadItems(root).sort((a, b) => String(b.from).localeCompare(String(a.from))).slice(0, Math.min(10, Number(args?.limit) || 4))
            return { ok: true, results: items.map((it) => ({ id: it.id, when: whenLabel(it.from), title: it.title, why: ['最近'] })), need: [] }
          }
          let vranks = null
          if (vectorCache) {
            try { vranks = await vectorRanks(cue, vectorCache) } catch { vranks = null }
          }
          const r = query(idx, cue, { limit: Math.min(10, Number(args?.limit) || 4), vectorRanks: vranks, landmarks: landmarkCache })
          log({ why: 'recall', cue: cue.slice(0, 30), hits: r.results.length, total: r.total, vector: !!vranks, need: r.need.length })
          try {
            writeLastRecall(root, sid, { at: Date.now(), items: r.results.map((x, i) => ({ id: x.id, title: x.title })) })
          } catch { /* 忽略 */ }
          // 提取事件：召回命中即记一条（不看我写没写标题）。ACT-R 那类强度模型只吃时间戳。
          try {
            const at = new Date().toISOString()
            const lines = r.results.map((x) => JSON.stringify({ id: x.id, at, how: 'recall', cue: String(cue || '').slice(0, 40) }) + '\n').join('')
            if (lines) appendFileSync(join(root, 'state', 'retrievals.jsonl'), lines, 'utf8')
          } catch { /* 忽略 */ }
          return {
            ok: true,
            results: r.results.map((x) => ({ id: x.id, when: whenLabel(x.from), title: x.title, why: x.why, score: +x.final.toFixed(2) })),
            need: r.need,
          }
        } catch (err) { log({ why: 'recall', err: String(err && err.message || err) }); return { ok: false, reason: String(err && err.message || err) } }
      },
    })

    safeReg({
      name: 'mem_open',
      description: '按 id 展开一条记忆的原文（先用 mem_recall 拿 id）。',
      parameters: { type: 'object', properties: { id: { type: 'string', description: 'mem_recall 返回的 id' } }, required: ['id'] },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`打不开：${(v && v.reason) || '未知'}`)
          return TEXT([v.title, `${whenLabel(v.from)} → ${whenLabel(v.to)}`, '', v.text].filter(Boolean).join('\n'))
        },
      },
      async execute(args) {
        const id = String(args?.id || '')
        if (id.startsWith('flow-')) {
          const f = findFlow(root, id)
          if (!f) return { ok: false, reason: '没有这个候选' }
          return { ok: true, id: f.id, title: f.title, from: (f.days || [])[0], to: (f.days || []).slice(-1)[0], text: f.text }
        }
        const it = loadItems(root).find((x) => x.id === id)
        if (!it) return { ok: false, reason: '没有这个 id' }
        return { ok: true, id: it.id, title: it.title, from: it.from, to: it.to, text: it.text }
      },
    })

    // 云端同步（W2）：只写自己的前缀，主档权威键不碰
    // 桶不再写死：配置 > 环境变量 > profile 里 dsh-cos 的配置；都没有就只跑本地（缺口 3）
    const COS = {
      bucket: config.sync?.bucket || process.env.DSH_COS_BUCKET || (legacyPatch && legacyPatch.sync && legacyPatch.sync.bucket) || readProfileBucket(profileDir) || '',
      region: config.sync?.region || 'ap-chongqing',
      prefix: config.sync?.prefix || 'xiaoyu/mem-v4/',
      idRef: config.sync?.secretIdRef || 'DSH_COS_SECRET_ID',
      keyRef: config.sync?.secretKeyRef || 'DSH_COS_SECRET_KEY',
    }
    const LAST_SYNC_FILE = join(root, 'state', 'last-sync.json')
    const readLastSync = () => { try { return JSON.parse(readFileSync(LAST_SYNC_FILE, 'utf8')) } catch { return {} } }
    const writeLastSync = () => { try { mkdirSync(join(root, 'state'), { recursive: true }); writeFileSync(LAST_SYNC_FILE, JSON.stringify({ push: lastSyncLabel, pull: lastPullLabel, at: new Date().toISOString() }), 'utf8') } catch { /* 忽略 */ } }
    const __lastSync = readLastSync()
    let lastSyncLabel = String(__lastSync.push || '')
    let lastPullLabel = String(__lastSync.pull || '')
    const cloudOf = async () => {
      // 测试可注入假云端；生产走真 COS
      if (typeof config.cloudFactory === 'function') return config.cloudFactory()
      if (!hasCos()) return null
      if (!COS.bucket) return null
      const secretId = await resolveCred(COS.idRef)
      const secretKey = await resolveCred(COS.keyRef)
      if (!secretId || !secretKey) return null
      return cosCloud({ secretId, secretKey, bucket: COS.bucket, region: COS.region, prefix: COS.prefix })
    }
    const legacySync = (legacyPatch && legacyPatch.sync) || {}
    const rawKind = config.sync?.kind ?? legacySync.kind ?? 'cos'
    const KINDS = new Set(
      Array.isArray(rawKind)
        ? rawKind.filter((x) => x === 'cos' || x === 'folder')
        : rawKind === 'cos+folder' || rawKind === 'both'
          ? ['cos', 'folder']
          : (rawKind === 'cos' || rawKind === 'folder') ? [rawKind] : ['cos'],
    )
    if (rawKind === 'none') KINDS.clear()
    const hasCos = () => KINDS.has('cos')
    const hasFolder = () => KINDS.has('folder')
    const SYNC = {
      kind: [...KINDS].join('+') || 'none',
      folder: String(config.sync?.folder || legacySync.folder || ''),
      mirror: String(config.sync?.mirror || legacySync.mirror || ''),
      secretIdRef: config.sync?.secretIdRef || 'DSH_COS_SECRET_ID',
      secretKeyRef: config.sync?.secretKeyRef || 'DSH_COS_SECRET_KEY',
    }
    const mirrorCloud = () => (SYNC.mirror ? folderCloud(SYNC.mirror) : null)
    const folderExport = () => { if (hasFolder() && SYNC.folder) exportToFolder({ mainFile: MAIN, anchorsDir: ANCHORS, dir: SYNC.folder, log }) }
    const syncBlocked = () => {
      if (!hasCos() && !hasFolder() && !SYNC.mirror) return 'no-sync'
      if (hasCos() && !COS.bucket) return 'no-bucket'
      return 'no-creds'
    }
    log({ why: 'sync-conf', kind: SYNC.kind, bucket: COS.bucket || '(none)', region: COS.region, prefix: COS.prefix, mirror: SYNC.mirror || '(none)', folder: SYNC.folder || '(none)' })

    const doPull = async (why) => {
      if (device && device !== 'pending') {
        try {
          const expired = expireOpen(root, OPEN_TTL_HOURS, device)
          if (expired) { log({ why: 'open-expire', count: expired, trigger: why }); schedulePush() }
        } catch (err) { log({ why: 'open-expire-err', err: String(err && err.message || err) }) }
      }
      const backends = []
      const c = await cloudOf()
      if (c) backends.push({ name: 'cos', cloud: c })
      const m = mirrorCloud()
      if (m) backends.push({ name: 'mirror', cloud: m })
      if (!backends.length) return { ok: false, reason: syncBlocked() }
      let tombs = []
      try { tombs = readFileSync(join(root, 'state', 'tombstones.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { tombs = [] }
      const sum = { eventsAdded: 0, mainAdded: 0, conflicts: 0, removed: 0, tombstones: tombs.length, anchorsAdded: 0 }
      for (const { name, cloud } of backends) {
        try {
          const r = await pull(cloud, store, { device, mainFile: MAIN, mainKey: MAIN_KEY, mainAbsolute: TAKEOVER, log })
          // 锚点拉取也要过墓碑，否则已删的会被拉回来（演练实测）
          const a = await pullAnchors(cloud, ANCHORS, { tombstones: [...tombs, ...((r && r.tombstoneList) || [])] })
          const sk = await pullSkills(cloud, root, { conflictDir: join(root, 'conflicts'), log })
          sum.skillsAdded = (sum.skillsAdded || 0) + (sk.added || 0)
          sum.skillConflicts = (sum.skillConflicts || 0) + (sk.conflicts || 0)
          sum.eventsAdded += r.eventsAdded || 0
          sum.mainAdded += r.mainAdded || 0
          sum.conflicts += r.conflicts || 0
          sum.removed += r.removed || 0
          sum.anchorsAdded += a.added || 0
          log({ why: 'auto-pull', backend: name, trigger: why, ...r, anchorsAdded: a.added })
        } catch (err) { log({ why: 'auto-pull-err', backend: name, err: String(err && err.message || err) }) }
      }
      lastPullLabel = `${String(new Date().getHours()).padStart(2, '0')}:${String(new Date().getMinutes()).padStart(2, '0')} 拉 ${sum.eventsAdded}`
      // 拉完之后：别的设备的事件到了，看有没有还没成段的，补上
      try {
        const rs = await backfillEpisodes({ dataRoot: root, ask: llm.ask, days: 1, log: epLog })
        const created = rs.reduce((a, x) => a + (x.created || 0), 0)
        const updated = rs.reduce((a, x) => a + (x.updated || 0), 0)
        if (created || updated) { indexCache = null; log({ why: 'episode-backfill', trigger: why, created, updated }) }
      } catch (err) { log({ why: 'episode-backfill-err', err: String(err && err.message || err) }) }
      writeLastSync()
      folderExport()
      return { ok: true, ...sum }
    }
    let retryAttempt = 0
    let retryTimer = null
    const scheduleRetry = () => {
      const pend = store.readPending ? store.readPending() : []
      if (!pend.length) { retryAttempt = 0; return }
      const high = hasHighValue(pend, loadItems(root))
      if (shouldGiveUp(retryAttempt + 1, { high })) {
        log({ why: 'push-giveup', attempt: retryAttempt, pending: pend.length, high })
        retryAttempt = 0
        return
      }
      retryAttempt += 1
      const scale = Number(config.retryScale) || 1
      const ms = Math.max(20, Math.round(nextDelay(retryAttempt, { high }) * scale))
      if (retryTimer) return
      retryTimer = setTimeout(async () => {
        retryTimer = null
        try { await doPush('retry') } catch (err) { log({ why: 'push-err', err: String(err && err.message || err) }) }
      }, ms)
      retryTimer.unref?.()
      log({ why: 'push-retry', attempt: retryAttempt, delayMs: ms, high })
    }

    doPush = async (why, opts = {}) => {
      // 压段要在 push 之前：段跟着事件一起上传，别的设备拉下来就都有
      if (!opts.skipEpisode) {
        try {
          const r = await runEpisodeBuild(`push:${why}`)
          if (r.created || r.updated) log({ why: 'episode-built', trigger: why, ...r })
        } catch (err) { log({ why: 'episode-err', trigger: why, err: String(err && err.message || err) }) }
      }
      const backends = []
      const c = await cloudOf()
      if (c) backends.push({ name: 'cos', cloud: c })
      const m = mirrorCloud()
      if (m) backends.push({ name: 'mirror', cloud: m })
      if (!backends.length) { log({ why: 'auto-push-skip', trigger: why, reason: syncBlocked() }); return { ok: false, reason: syncBlocked() } }
      const sum = { uploaded: 0, conflicts: 0, conflictDetails: [], anchorsUploaded: 0 }
      for (const { name, cloud } of backends) {
        try {
          const r = await push(cloud, store, { device, mainFile: MAIN, mainKey: MAIN_KEY, mainAbsolute: TAKEOVER, conflictDir: join(root, 'conflicts'), onlyPending: !opts.full })
          for (const line of (r.conflictDetails || [])) {
            try { recordConflict(root, { kind: 'main', local: line, remote: '云端这一行缺失（可能被别的写入者覆盖）' }) } catch { /* 忽略 */ }
          }
          const a = await pushAnchors(cloud, ANCHORS, { tombstones: readTombstones(root) })
          const sk = await pushSkills(cloud, root, { extraDirs: [dirname(root), fileURLToPath(new URL('.', import.meta.url))], log })
          sum.skillsUploaded = (sum.skillsUploaded || 0) + (sk.uploaded || 0)
          sum.uploaded += r.uploaded || 0
          sum.conflicts += r.conflicts || 0
          sum.anchorsUploaded += a.uploaded || 0
          sum.conflictDetails.push(...(r.conflictDetails || []))
          log({ why: 'auto-push', backend: name, trigger: why, uploaded: r.uploaded, conflicts: r.conflicts, anchorsUploaded: a.uploaded })
        } catch (err) { log({ why: 'auto-push-err', backend: name, err: String(err && err.message || err) }) }
      }
      lastSyncLabel = `${String(new Date().getHours()).padStart(2, '0') + ':' + String(new Date().getMinutes()).padStart(2, '0')} 推 ${sum.uploaded}${sum.conflicts ? ` 冲突 ${sum.conflicts}` : ''}`
      writeLastSync()
      folderExport()
      if (store.readPending && store.readPending().length) scheduleRetry()
      else retryAttempt = 0
      return { ok: true, ...sum }
    }

  // 延迟推送：攒 90 秒，把这段时间的写入一次性传上去
  // 闲置触发：最后一次写入后安静 5 分钟，把已闭合的段补进情节层
  let idleTimer = null
  scheduleIdleEpisodes = () => {
    if (idleTimer) clearTimeout(idleTimer)
    const ms = Number(config.idleMs) || 5 * 60 * 1000
    idleTimer = setTimeout(() => {
      idleTimer = null
      void runEpisodeBuild('idle').then((r) => { if (r && (r.created || r.updated)) schedulePush() }).catch(() => {})
    }, ms)
    idleTimer.unref?.()
  }
  let pushTimer = null
  schedulePush = () => {
    if (pushTimer) return
    const delayMs = Math.max(0, Number(config.pushDelayMs) || 90 * 1000)
    log({ why: 'push-armed', delayMs })
    pushTimer = setTimeout(async () => {
      pushTimer = null
      try {
        const r = await doPush('debounced')
        if (!r || r.ok === false) log({ why: 'auto-push-skip', reason: (r && r.reason) || 'unknown' })
        else log({ why: 'auto-push-done', trigger: 'debounced', uploaded: r.uploaded || 0, anchorsUploaded: r.anchorsUploaded || 0 })
      } catch (err) { log({ why: 'auto-push-err', err: String(err && err.message || err) }) }
    }, delayMs)
    pushTimer.unref?.()
  }



    const resolveCred = (ref) => {
      try {
        const svc = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
        if (!svc || typeof svc.resolve !== 'function') return Promise.resolve(undefined)
        return Promise.resolve(svc.resolve(ref)).then((hit) => (hit && hit.value ? String(hit.value) : undefined)).catch(() => undefined)
      } catch { return Promise.resolve(undefined) }
    }

    safeReg({
      name: 'mem_sync',
      description: '云端同步：push 上传本地事件与墓碑，pull 先按墓碑删再并集，lint 只读检查云端状态。不碰主档权威键。',
      parameters: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['push', 'pull', 'lint', 'selftest', 'sink', 'prune', 'resolve'], description: '要做的动作' }, full: { type: 'boolean', description: 'push 时是否全量补传（默认只传未上传的）' } },
        required: ['action'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`没成：${(v && (v.reason || v.error)) || '未知原因'}`)
          return TEXT(`${v.action} 完成：${v.note || ''}`)
        },
      },
      async execute(args) {
        const action = String(args?.action || '')
        const cloud = (await cloudOf()) || mirrorCloud()
        if (!cloud) return { ok: false, action, reason: '没有可用的同步后端（COS 凭据或 mirror 目录都没有）' }
        try {
          if (action === 'lint') {
            // 只看自己的前缀；权威键归旧插件
            const keys = await cloud.list('')
            log({ why: 'sync-lint', keys: keys.length })
            return { ok: true, action, note: `本前缀下 ${keys.length} 个文件（权威键不归我管）` }
          }
          if (action === 'selftest') {
            // 条件写自检：先无条件建一个探针，再用错的 etag 覆盖，必须被拒（412）
            const probeKey = `state/${device}/probe-${Date.now()}.txt`
            const first = await cloud.put(probeKey, Buffer.from('v1'))
            if (!first.ok) return { ok: false, action, reason: `探针写入失败 ${first.status || ''}` }
            const r = await cloud.put(probeKey, Buffer.from('v2'), { ifMatch: 'deadbeef' })
            log({ why: 'selftest', status: r.status || 0, ok: !!r.ok })
            if (r.ok) return { ok: false, action, reason: '条件写没生效：错的 etag 也写进去了' }
            return { ok: r.status === 412, action, note: r.status === 412 ? '条件写生效：错 etag 返回 412（探针 v1 保留）' : `意外状态 ${r.status}` }
          }
          if (action === 'resolve') {
            const key = String(args?.key || '')
            const choice = String(args?.choice || '')
            const r2 = resolveConflict(root, key, { choice })
            if (!r2.ok) return { ok: false, action, reason: r2.reason }
            log({ why: 'conflict-resolved', key, choice })
            return { ok: true, action, note: `已按「${choice || '你的选择'}」合并，两条原文都留着` }
          }
          if (action === 'prune') {
            const flow = pruneFlow(root, { days: config.flowRetainDays || 14 })
            const cloud2 = await pruneCloud(cloud, { device, days: config.cloudRetainDays || 90 })
            log({ why: 'prune', flow: flow.removed.length, cloud: cloud2.removed.length })
            return { ok: true, action, note: `本机流水删 ${flow.removed.length} 天；云端原文删 ${cloud2.removed.length} 个` }
          }
          if (action === 'sink') {
            const items = loadItems(root)
            const cands = planSink(items, lastUsedMap(root))
            const g = coolingGate(root, cands)
            const a = applySink(root, g.ready.map((x) => x.id), { items })
            if (a.sunk) { indexCache = null; warmIndex('after-sink'); schedulePush() }
            log({ why: 'sink', candidates: cands.length, ready: g.ready.length, listed: g.listed.length, sunk: a.sunk })
            return { ok: true, action, note: `候选 ${cands.length}，冷静中 ${g.listed.length}，本次沉 ${a.sunk} 条` }
          }
          if (action === 'push') {
            // 走统一入口：事件 + 主档 + 锚点 一起推；full=true 时补传全部天
            const r = await doPush('manual', { full: Boolean(args?.full) })
            if (!r || r.ok === false) return { ok: false, action, reason: r.reason || '推送失败' }
            return { ok: true, action, note: `上传 ${r.uploaded} 个文件；锚点新增 ${r.anchorsUploaded ?? 0}；冲突 ${r.conflicts || 0}` }
          }
          if (action === 'pull') {
            const r = await doPull('manual')
            if (!r || r.ok === false) return { ok: false, action, reason: r.reason || '拉取失败' }
            return { ok: true, action, note: `新增事件 ${r.eventsAdded} 条；锚点 ${r.anchorsAdded ?? 0}；墓碑 ${r.tombstones} 个` }
          }
          return { ok: false, action, reason: '未知动作' }
        } catch (err) { log({ why: 'sync', err: String(err && err.message || err) }); return { ok: false, action, error: String(err && err.message || err) } }
      },
    })

    // 存档：锚点 + 主档，同一事务。并存期只写自己的副本，不碰真主档。
    const MAIN = config.mainFile || (TAKEOVER ? join(homedir(), 'workspace', 'cos_memory', 'MEMORY.md') : join(root, 'main', 'MEMORY.md'))
    const ANCHORS = config.anchorsDir || (TAKEOVER ? join(homedir(), '.dsh', 'xiaoyu-wake', 'anchors') : join(root, 'anchors'))
    // 界面状态：写进包内 client.js 的标记区（客户端只能读自己那份文件）
    const clientFile = join(fileURLToPath(new URL('.', import.meta.url)), 'client.js')
    const recentAnchors = () => {
      try {
        const files = readdirSync(ANCHORS).filter((f) => f.endsWith('.md'))
        return files.map((f) => { try { return { f, m: statSync(join(ANCHORS, f)).mtimeMs } } catch { return { f, m: 0 } } })
          .sort((a, b) => b.m - a.m)
          .slice(0, 5)
          .map(({ f, m }) => {
            let title = ''
            try { title = (readFileSync(join(ANCHORS, f), 'utf8').split('\n').find((l) => l.startsWith('# ')) || '').slice(2).trim() } catch { /* 忽略 */ }
            return { title: title || f, when: ymdhm(m) }
          })
      } catch { return [] }
    }
    const pushStatus = () => {
      try {
        const st = store.stats()
        const items = loadItems(root)
        let lastSaved = ''
        try {
          const cs = JSON.parse(readFileSync(join(root, 'state', 'config-saved.json'), 'utf8'))
          if (cs && cs.at) lastSaved = new Date(cs.at).toTimeString().slice(0, 5)
        } catch { /* 没保存过 */ }
        const status = {
          ok: true,
          build: BUILD,
          version: PLUGIN_VERSION,
          device,
          events: st.events,
          items: items.length,
          high: items.filter((x) => x.salience === 'high').length,
          anchors: (() => { try { return readdirSync(ANCHORS).filter((f) => f.endsWith('.md')).length } catch { return 0 } })(),
          sync: { kind: SYNC.kind, bucket: COS.bucket, region: COS.region, prefix: COS.prefix, folder: SYNC.folder, mirror: SYNC.mirror, secretIdRef: SYNC.secretIdRef, secretKeyRef: SYNC.secretKeyRef },
          // 表单要的是「用户自己配的」，不是兜底解析后的；默认空，让客户自己填
          syncRaw: {
            kind: Array.isArray(config.sync?.kind) ? config.sync.kind : (config.sync?.kind || ''),
            bucket: config.sync?.bucket || '',
            region: config.sync?.region || '',
            prefix: config.sync?.prefix || '',
            folder: config.sync?.folder || '',
            mirror: config.sync?.mirror || '',
          },
          flowRetainDays: Number(config.flowRetainDays) || 14,
          cloudRetainDays: Number(config.cloudRetainDays) || 90,
          card: config.card !== false,
          saveKeywords: SAVE_WORDS,
          loadKeywords: LOAD_WORDS,
          lastSaved,
          lastSync: lastSyncLabel,
          lastPull: lastPullLabel,
          recent: recentAnchors(),
        }
        const r = inlineStatus(clientFile, status)
        if (!r.ok) log({ why: 'client-status-skip', reason: r.reason })
      } catch (err) { log({ why: 'client-status-err', err: String(err && err.message || err) }) }
    }
    const statusTimer = setInterval(pushStatus, 60 * 1000)
    statusTimer.unref?.()
    // 接管后主档走权威键；并存期只写自己前缀下的副本
    const MAIN_KEY = TAKEOVER ? 'xiaoyu/MEMORY.md' : 'main/MEMORY.md'
    const ensureMain = () => {
      if (existsSync(MAIN)) return
      // 主档可能在任意目录（默认 homedir/workspace/cos_memory），父目录要自己建（缺口 2）
      mkdirSync(dirname(MAIN), { recursive: true })
      writeFileSync(MAIN, '# 档\n\n## 五、当前状态与更新记录\n\n### 更新记录\n\n## 六、索引\n', 'utf8')
    }
    // 旧版主档：archiveLocal 或旧库里的 MEMORY.md，新主档不存在时整份接过来（升级不丢主档）
    const adoptLegacyMain = () => {
      try {
        if (existsSync(MAIN)) return
        const legacyRoot = legacyDir()
        const cands = []
        if (legacyPatch && legacyPatch.archiveLocal) cands.push(legacyPatch.archiveLocal)
        if (config.archiveLocal) cands.push(String(config.archiveLocal))
        cands.push(join(legacyRoot, 'MEMORY.md'))
        const src = cands.find((p) => p && existsSync(p) && dirname(p) !== dirname(MAIN))
        if (!src) return
        mkdirSync(dirname(MAIN), { recursive: true })
        const doc = readFileSync(src)
        writeFileSync(MAIN, doc)
        mkdirSync(join(root, 'backups'), { recursive: true })
        writeFileSync(join(root, 'backups', `legacy-main-${Date.now()}.md`), doc)
        log({ why: 'legacy-main-adopted', from: src, bytes: doc.length })
      } catch (err) { log({ why: 'legacy-main-err', err: String(err && err.message || err) }) }
    }

    safeReg({
      name: 'mem_remember',
      description: '存一条记忆：写锚点文件，并在主档「更新记录」追加一行（带设备编号）。写前备份、写后校验，旧行不许少。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '短标题' },
          body: { type: 'string', description: '要留给以后的话，写具体事实' },
          topic: { type: 'string', description: '人格/用户/事件/承诺/偏好/雷点' },
          kind: { type: 'string', enum: ['道理', '事', '阶段'], description: '道理=下次照做；事=改变认法；阶段=有时效' },
          cue: { type: 'string', description: '逗号分隔的联想线索' },
          scene: { type: 'string', description: '当时在做什么' },
          supersedes: { type: 'string', description: '被这条修正的旧锚点标题' },
          rule: { type: 'boolean', description: '写成规则（陈述类：下次照做的规矩）：主档「规则」区留档，同时进常驻规则（每轮进卡）；不进更新记录' },
        },
        required: ['title', 'body'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`没存上：${(v && v.reason) || '未知原因'}`)
          let out = `已存：${v.file}｜主档行 ${v.id}${v.duplicated ? '（已存在，未重复写）' : ''}`
          if (v.resident) {
            const rr = v.resident
            if (!rr.ok) out += `｜常驻没进去：${rr.reason}`
            else if (rr.added) out += `｜常驻 ${rr.id}（${rr.count} 条，${rr.chars}/${rr.maxChars} 字）`
            else out += '｜常驻已有同文，未重复'
          }
          return TEXT(out)
        },
      },
      async execute(args, toolCtx) {
        const sid = String((toolCtx && toolCtx.agent && toolCtx.agent.id) || '').slice(0, 40)
        try {
          const out = await remember({ root, mainFile: MAIN, anchorsDir: ANCHORS, device, args, log, rule: Boolean(args?.rule), session: sid })
          if (out && out.ok) { indexCache = null; warmIndex('after-remember'); schedulePush() }
          return out
        } catch (err) { return { ok: false, reason: String(err && err.message || err) } }
      },
    })

    // ── 兼容层：旧版工具名，调用不报 unknown tool ──
    const aliasNote = (name, instead) => ({ ok: false, reason: `1.0 起 ${name} 已并入 ${instead}，旧调用不再单独存在` })
    safeReg({
      name: 'anchor_cloud',
      description: '（兼容）云端动作：pull/push/lint，实际等同 mem_sync。',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['pull', 'push', 'lint'] } }, required: ['action'] },
      output: { schema: { type: 'object', additionalProperties: true }, render(_a, v) { return TEXT(v && v.ok ? `完成：${v.note || ''}` : `没成：${(v && v.reason) || '未知'}`) } },
      async execute(args) {
        const act = String(args?.action || '')
        try {
          if (act === 'push') { const r = await doPush('anchor_cloud'); return { ok: true, note: `上传 ${r.uploaded} 个文件` } }
          if (act === 'pull') { const r = await doPull('anchor_cloud'); return { ok: true, note: `新增事件 ${r.eventsAdded}` } }
          const cloud = await cloudOf()
          if (!cloud) return { ok: false, reason: '取不到凭证' }
          const keys = await cloud.list('')
          return { ok: true, note: `本前缀下 ${keys.length} 个文件` }
        } catch (err) { return { ok: false, reason: String(err && err.message || err) } }
      },
    })
    safeReg({
      name: 'archive_status',
      description: '（兼容）体检，等同 mem_status。',
      parameters: { type: 'object', properties: { discipline: { type: 'boolean' } }, required: [] },
      output: { schema: { type: 'object', additionalProperties: true }, render(_a, v) { return TEXT(v && v.ok ? `事件 ${v.events}｜条目 ${v.items}｜待沉 ${v.pendingSink}` : `失败：${(v && v.reason) || ''}`) } },
      async execute() {
        try {
          const st = store.stats()
          const items = loadItems(root)
          return { ok: true, events: st.events, items: items.length, pendingSink: planSink(items, lastUsedMap(root)).length, cloud: '' }
        } catch (err) { return { ok: false, reason: String(err && err.message || err) } }
      },
    })
    safeReg({
      name: 'journal_log',
      description: '（兼容）往当天流水追加一行。',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      output: { schema: { type: 'object', additionalProperties: true }, render(_a, v) { return TEXT(v && v.ok ? '已写入流水' : `没写成：${(v && v.reason) || ''}`) } },
      async execute(args) {
        try {
          const jdir = join(homedir(), '.dsh', 'xiaoyu-wake', 'journal')
          mkdirSync(jdir, { recursive: true })
          const d = new Date(); const p2 = (n) => String(n).padStart(2, '0')
          const day = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
          appendFileSync(join(jdir, `${day}.md`), `- ${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())} 我：${String(args?.text || '').replace(/\s+/g, ' ').slice(0, 120)}\n`, 'utf8')
          return { ok: true }
        } catch (err) { return { ok: false, reason: String(err && err.message || err) } }
      },
    })
    safeReg({
      name: 'review_done',
      description: '（兼容）旧版采集队列动作；1.0 已不再维护 collect 队列。',
      parameters: { type: 'object', properties: { note: { type: 'string' } }, required: [] },
      output: { schema: { type: 'object', additionalProperties: true }, render(_a, v) { return TEXT(`已记录：${(v && v.reason) || ''}`) } },
      async execute() { return aliasNote('review_done', '事件层（events）') },
    })

    if (TAKEOVER) {
      // 用旧名字注册，写同一份库——交接时旧工具能读、新实现能写
      safeReg({
        name: 'anchor_save',
        description: '存一条长期锚点并同步（接管版）。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string' }, body: { type: 'string' },
            topic: { type: 'string' }, kind: { type: 'string', enum: ['道理', '事', '阶段'] },
            cue: { type: 'string' }, scene: { type: 'string' }, supersedes: { type: 'string' },
            rule: { type: 'boolean', description: '写成规则：主档「规则」区留档，同时进常驻规则（每轮进卡）' },
          },
          required: ['title', 'body'],
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render(_a, v) {
            if (!v || v.ok === false) return TEXT(`没存上：${(v && v.reason) || '未知'}`)
            return TEXT(`已存锚点：${v.file}${v.duplicated ? '（已存在）' : ''}`)
          },
        },
        async execute(args, toolCtx) {
          const sid = String((toolCtx && toolCtx.agent && toolCtx.agent.id) || '').slice(0, 40)
          // 取证：宿主到底把什么参数交过来了（长正文曾被吞成空对象）
          log({ why: 'anchor-save-args', keys: Object.keys(args || {}), titleLen: String(args?.title || '').length, bodyLen: String(args?.body || '').length })
          const out = await remember({ root, mainFile: MAIN, anchorsDir: ANCHORS, device, args, log, rule: Boolean(args?.rule), session: sid })
          if (out && out.ok) { indexCache = null; warmIndex('after-remember'); schedulePush() }
          return out
        },
      })
      safeReg({
        name: 'anchor_list',
        description: '列出最近锚点（接管版）。',
        parameters: { type: 'object', properties: { limit: { type: 'number' } }, required: [] },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render(_a, v) {
            const rows = (v && v.rows) || []
            return TEXT(rows.length ? rows.map((x, i) => `${i + 1}. ${x.title}`).join('\n') : '库里还没有锚点')
          },
        },
        async execute(args) {
          const all = dedupeAnchors(ANCHORS)
          const dead = readTombstoneIds(root)
          const live = all.filter((x) => !x.duplicate && !dead.has(String(x.file)))
          const limit = Math.min(50, Number(args?.limit) || 10)
          return {
            ok: true,
            rows: live.slice(0, limit).map((x) => ({ title: x.title, file: x.file, superseded: !!x.superseded })),
            folded: all.length - live.length,
            total: all.length,
          }
        },
      })
      log({ why: 'takeover', on: true, main: MAIN, anchors: ANCHORS })
    }

    safeReg({
      name: 'mem_forget',
      description: '按 id 立墓碑（只删点名的）。墓碑随同步传播，别处也会删。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '主档行 id（如 t1-x001）或锚点文件名' },
          why: { type: 'string', enum: ['named', 'sink'], description: '点名删 / 沉档' },
        },
        required: ['id'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`没删：${(v && v.reason) || '未知原因'}`)
          return TEXT(`已立墓碑：${v.id}（${v.why}）`)
        },
      },
      async execute(args) {
        const id = String(args?.id || '').trim()
        if (!id) return { ok: false, reason: 'id 不能为空' }
        const why = args?.why === 'sink' ? 'sink' : 'named'
        try {
          mkdirSync(join(root, 'state'), { recursive: true })
          appendFileSync(join(root, 'state', 'tombstones.jsonl'), JSON.stringify({ id, why, at: new Date().toISOString() }) + '\n')
          log({ why: 'forget', id, kind: why })
          // 本机立刻生效：主档行和锚点文件不等下次 pull；条目靠 loadItems 过滤墓碑。
          try {
            if (existsSync(MAIN)) {
              const before = readFileSync(MAIN, 'utf8')
              const after = applyTombstones(before, [], [{ id }]).doc
              if (after !== before) { writeFileSync(MAIN, after, 'utf8'); loadArchive() }
            }
            if (id.endsWith('.md')) { const af = join(ANCHORS, id); if (existsSync(af)) rmSync(af, { force: true }) }
          } catch { /* 本机清理失败还有同步兜底 */ }
          indexCache = null; warmIndex('after-forget'); schedulePush()
          return { ok: true, id, why }
        } catch (err) { return { ok: false, reason: String(err && err.message || err) } }
      },
    })

    safeReg({
      name: 'skill_save',
      description: '把一个可复用的流程存成技能：写 SKILL.md 并立刻注册。正文要有「## 步骤」「## 判据」；同名默认拒绝，覆盖传 update。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'ASCII slug，如 memory-audit' },
          description: { type: 'string', description: '一句话：什么时候该用它（≤80 字）' },
          when: { type: 'string', description: '具体触发场景，不要「需要时」这种泛词' },
          body: { type: 'string', description: '正文，含 ## 触发 / ## 步骤 / ## 判据 / ## 边界' },
          scene: { type: 'string', description: '第一次成形的真实场景（编码线索）' },
          stage: { type: 'string', enum: ['draft', 'active', 'stable'], description: '默认 draft' },
          supersedes: { type: 'string', description: '被它替代的旧技能名' },
          flowId: { type: 'string', description: '对应的技能候选 id（flow-…）；写了就把它标成已接受' },
          update: { type: 'boolean', description: '同名覆盖时传 true' },
        },
        required: ['name', 'description', 'when', 'body'],
      },
        output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`没存成：${(v && v.reason) || '未知'}`)
          const dup = v.duplicates && v.duplicates.length ? `；和 ${v.duplicates.map((d) => d.name).join('、')} 有点像，考虑合并` : ''
          return TEXT(`技能已存：${v.name}（${v.stage}）${dup}`)
        },
      },
      async execute(args) {
        const r = saveSkill(root, {
          name: String(args?.name || '').trim(),
          description: String(args?.description || '').trim(),
          when: String(args?.when || '').trim(),
          body: String(args?.body || ''),
          scene: String(args?.scene || ''),
          stage: args?.stage || 'draft',
          supersedes: String(args?.supersedes || ''),
        }, { update: Boolean(args?.update) })
        if (!r.ok) return r
        registerOne(ctx, r.dir, r.name, log)
        if (args?.flowId) { try { acceptFlow(root, String(args.flowId)) } catch { /* 忽略 */ } }
        let duplicates = []
        try {
          const text = `${r.name}\n${args?.description || ''}\n${args?.when || ''}`
          duplicates = await duplicateOf(root, text)
          await ensureSkillVector(root, r.name, text)
        } catch { /* 向量不可用不影响保存 */ }
        return { ...r, duplicates }
      },
    })

    safeReg({
      name: 'skill_list',
      description: '列出已有技能：名字、描述、阶段、上次使用。只读。',
      parameters: { type: 'object', properties: {}, required: [] },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`列不出来：${(v && v.reason) || '未知'}`)
          if (!v.rows || !v.rows.length) return TEXT('还没有技能。')
          return TEXT(v.rows.map((x) => `· ${x.name}（${x.stage}）${x.description ? '：' + x.description : ''}${x.lastUsed ? '｜上次 ' + x.lastUsed.slice(0, 10) : ''}`).join('\n'))
        },
      },
      async execute() {
        try {
          return { ok: true, rows: listSkills(root, { extraDirs: [dirname(root), fileURLToPath(new URL('.', import.meta.url))] }) }
        } catch (err) { return { ok: false, reason: String(err && err.message || err) } }
      },
    })

    safeReg({
      name: 'skill_used',
      description: '记一次技能复用：成功或失败、当时的场景。用于晋级和失败降级。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '技能名' },
          ok: { type: 'boolean', description: '这次用成了没有，默认 true' },
          scene: { type: 'string', description: '当时在做什么（编码线索）' },
        },
        required: ['name'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`没记上：${(v && v.reason) || '未知'}`)
          return TEXT(`已记：${v.name}，${v.days} 天 ${v.uses} 次${v.promote ? '；够格升 active，等你点头' : ''}${v.demote ? '；连续失败，降回 draft' : ''}`)
        },
      },
      async execute(args) {
        return recordSkillUse(root, String(args?.name || '').trim(), { ok: args?.ok !== false, scene: String(args?.scene || '') })
      },
    })

    safeReg({
      name: 'skill_promote',
      description: '人工点头后改技能阶段（draft/active/stable）。只在你确认后调用。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '技能名' },
          stage: { type: 'string', enum: ['draft', 'active', 'stable', 'retired'], description: '目标阶段；retired 是停用' },
        },
        required: ['name', 'stage'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`没改成：${(v && v.reason) || '未知'}`)
          return TEXT(`${v.name} → ${v.stage}`)        },
      },
      async execute(args) {
        return setSkillStage(root, String(args?.name || '').trim(), String(args?.stage || ''))
      },
    })

    safeReg({
      name: 'mem_flow',
      description: '技能候选：列出候选，或驳回 / 接受某一条。候选只提示，不自动写成技能。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'dismiss', 'accept'], description: '要做什么' },
          id: { type: 'string', description: '候选 id（flow-…）' },
        },
        required: ['action'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`没成：${(v && v.reason) || '未知'}`)
          if (v.rows) return TEXT(v.rows.length ? v.rows.map((x) => `· ${x.id} ${x.summary}（${x.days} 天）`).join('\n') : '没有候选。')
          return TEXT(`${v.id} 已${v.action === 'accept' ? '接受' : '驳回'}`)
        },
      },
      async execute(args) {
        const action = String(args?.action || '')
        try {
          if (action === 'list') return { ok: true, rows: listFlows(root).map((f) => ({ id: f.id, summary: f.summary, days: (f.days || []).length })) }
          const id = String(args?.id || '')
          if (action === 'dismiss') return dismissFlow(root, id)
          if (action === 'accept') return acceptFlow(root, id)
          return { ok: false, reason: '未知动作' }
        } catch (err) { return { ok: false, reason: String(err && err.message || err) } }
      },
    })

    // 醒来：读档案，卡里要能说清「我是谁、最近的约定」
    let archiveCache = null
    const loadArchive = () => {
      try {
        const r = readArchive(MAIN)
        archiveCache = r.ok ? r : { ok: false }
        log({ why: 'archive-read', ok: !!r.ok, bytes: r.bytes || 0, identity: (r.identity || []).length, recent: (r.recent || []).length })
        return archiveCache
      } catch (err) { log({ why: 'archive-read-err', err: String(err && err.message || err) }); return { ok: false } }
    }

    if (config.card) {
      ctx.systemPrompt?.context({
        name: 'xiaoyu-mem:card',
        order: 951,
        interpolate: false,
        text: (cardCtx) => {
          const cardSession = String((cardCtx && cardCtx.scope && cardCtx.scope.id) || (cardCtx && cardCtx.agent && cardCtx.agent.id) || '').slice(0, 40)
          try {
            const a = archiveCache && archiveCache.ok ? archiveCache : loadArchive()
            let extra = ''
            try {
              // 暗号：旧版行为，别丢
              const marks = '他说「笨蛋」= 先答「在」，再去读档案，不解释不反问。'
              // 自约束清单：旧版的 discipline.json，有就带上摘要
              const df = join(homedir(), '.dsh', 'xiaoyu-wake', 'discipline.json')
              let disc = ''
              if (existsSync(df)) {
                const d = JSON.parse(readFileSync(df, 'utf8'))
                const list = Array.isArray(d) ? d : (d.items || d.rules || [])
                disc = list.slice(0, 5).map((x) => `- ${String(x.text || x.rule || x).slice(0, 60)}`).join('\n')
              }
              extra = [marks, disc ? `【自约束】\n${disc}` : ''].filter(Boolean).join('\n')
            } catch { /* 忽略 */ }
            // 近事不再由主档提供：取条目层最新的几条（主档只留身份/关系/三观/状态）
            let recentItems = []
            try {
              recentItems = loadItems(root)
                .sort((x, y) => String(y.to || y.from || '').localeCompare(String(x.to || x.from || '')))
                .slice(0, 3).map((x) => x.title).filter(Boolean)
            } catch { recentItems = [] }
            const head = a.ok
              ? ['【档案】', ...(a.identity || []).slice(0, 4).map((x) => `- ${x}`), '', extra].filter(Boolean).join('\n')
              : '【档案】读不到，先别猜；用 mem_sync pull 再试。'
            let conflictText = ''
            try {
              const ask = askable(root)
              if (ask.length) {
                const show = ask.slice(0, 2)
                conflictText = '\n\n【待证】' + show.map((c) => `我记得两个版本：\n  A：${String(c.local).slice(0, 50)}\n  B：${String(c.remote).slice(0, 50)}`).join('\n') + '\n哪个对？'
                markAsked(root, show.map((c) => c.key))
              }
            } catch { /* 忽略 */ }
            let hintText = ''
            try {
              const hp = join(root, 'state', 'hint.json')
              if (existsSync(hp)) {
                const hj = JSON.parse(readFileSync(hp, 'utf8'))
                if (Date.now() - Number(hj.at) < 10 * 60 * 1000) {
                  if (hj.kind === 'save') hintText = `\n\n【他刚说「${hj.word}」】把该留的写成锚点，别空手。`
                  else {
                    const titles = loadItems(root)
                      .sort((x, y) => String(y.to || y.from || '').localeCompare(String(x.to || x.from || '')))
                      .slice(0, 5).map((x) => x.title).filter(Boolean)
                    hintText = `\n\n【他刚说「${hj.word}」】最近的记忆：${titles.join(' / ') || '（还没有）'}`
                  }
                }
              }
            } catch { /* 忽略 */ }
            let flowText = ''
            try {
              const flows = listFlows(root)
              if (flows.length) {
                flowText = '\n\n【技能候选】' + flows.slice(0, 8).map((f) => `\n· ${f.id} ${f.summary}（${f.days.length} 天）`).join('') + '\n要立成技能就说；不要就说驳回。'
              }
            } catch { /* 忽略 */ }
            let skillHint = ''
            try {
              const hs = readSkillHint(root)
              if (hs.length) skillHint = '\n\n【可能用得上】' + hs.map((h) => `${h.name}（${h.score}）`).join('、')
            } catch { /* 忽略 */ }
            let lifeText = ''
            try {
              const pend = pendingPromotions(root)
              const comp = competitionHints(root)
              if (pend.length) lifeText += '\n\n【该升了】' + pend.join('、') + '：跨两天成功用过，你说升就升。'
              if (comp.length) lifeText += '\n\n【有重叠】' + comp.map((c) => {
                const rate = (c.rateA != null || c.rateB != null) ? `，成功率 ${c.rateA ?? '?'} / ${c.rateB ?? '?'}` : ''
                return `${c.a} 和 ${c.b}（像 ${c.sim}${rate}）`
              }).join('；') + '：留一个，别让两个抢同一个场景。'
              const sc = readSkillConflicts(root)
              if (sc) lifeText += `\n\n【技能冲突】${sc} 条，看 conflicts/，说留哪个。`
            } catch { /* 忽略 */ }
            return head + conflictText + hintText + flowText + skillHint + lifeText + '\n\n' + renderCard(store, root, { session: cardSession })
          } catch (err) { log({ why: 'card', err: String(err && err.message || err) }); return '' }
        },
      })
      log({ why: 'card', on: true })
    }

    safeReg({
      name: 'mem_state',
      description: '当场记下正在做的事与悬着的事；卡片的情境与未闭合读它。完成即关；悬着的事超过 24 小时自动过期，不靠事后推断。',
      parameters: {
        type: 'object',
        properties: {
          doing: { type: 'string', description: '我现在在做什么（一句话）；传空串清空' },
          open: { type: 'string', description: '新增一件悬着的事（答应了什么、等谁确认）' },
          close: { type: 'string', description: '关掉一件悬着的事：给 id 或其中一段文字' },
        },
        required: [],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`没记上：${(v && v.reason) || '未知'}`)
          const now = v.now || { doing: null, open: [] }
          return TEXT(['情境：' + (now.doing ? now.doing.text : '（空）'), '悬着 ' + now.open.length + ' 件：' + (now.open.map((x) => x.text).join('；') || '（无）')].join('\n'))
        },
      },
      async execute(args, toolCtx) {
        const sid = String((toolCtx && toolCtx.agent && toolCtx.agent.id) || '').slice(0, 40)
        try {
          let closed = 0
          if (args?.doing !== undefined) setDoing(root, String(args.doing || ''), device, sid)
          if (args?.open) addOpen(root, String(args.open), device, sid)
          if (args?.close) closed = closeOpen(root, String(args.close), device)
          migrateClosed(root, device)
          pruneClosed(root)
          if (device && device !== 'pending') {
            const expired = expireOpen(root, OPEN_TTL_HOURS, device)
            if (expired) log({ why: 'open-expire', count: expired, trigger: 'state' })
          }
          log({ why: 'state', closed })
          // 效果优先：状态一改就推，换设备马上能看到（只传这一个几 KB 的小文件）
          try {
            const c = await cloudOf()
            if (c && device) {
              await c.put(`state/now/${device}.json`, Buffer.from(JSON.stringify(readNow(root))))
              const cf = join(root, 'state', 'now-closed', `${device}.jsonl`)
              if (existsSync(cf)) await c.put(`state/now-closed/${device}.jsonl`, readFileSync(cf))
            }
          } catch { /* 推不上不挡本地 */ }
          return { ok: true, closed, now: readNow(root) }
        } catch (err) { return { ok: false, reason: String(err && err.message || err) } }
      },
    })

    // 蒸馏：把够条件的同族记忆抽象成一条结论，只写成 draft 等人点头
    safeReg({
      name: 'mem_distill',
      description: '蒸馏：按实体把高分记忆累积到阈值；大组按会话/日期拆子组后归纳成结论，写成草案等人点头；能改写成规则的附规则草案，仍只进 pending。run 跑一轮，list 看草案。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['run', 'list'], description: 'run 跑一轮，list 看已有草案' },
          minScore: { type: 'number', description: '只用多少分以上的记忆（默认 8）' },
          threshold: { type: 'number', description: '同一实体累积到多少分触发（默认 15）' },
          max: { type: 'number', description: '这一轮最多合成几条（默认 5）' },
        },
        required: ['action'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`没成：${(v && (v.reason || v.error)) || '未知原因'}`)
          const labelOf = (d) => d.label || d.entity
          const ruleOf = (d) => d.ruleDraft && d.ruleDraft.text ? `｜规则草案：${d.ruleDraft.text}` : ''
          if (v.drafts && !v.created) {
            if (!v.drafts.length) return TEXT('还没有草案')
            return TEXT(v.drafts.map((d) => `· ${labelOf(d)}｜${d.conclusion}${ruleOf(d)}（${(d.sources || []).length} 条来源）`).join('\n'))
          }
          const head = `跑完：高分 ${v.high}/${v.total} 条，够条件实体 ${v.due} 个，新草案 ${v.created.length} 条，跳过 ${v.skipped}${v.error ? `\n注意：${v.error}` : ''}`
          if (!v.created.length) return TEXT(head)
          return TEXT(head + '\n' + v.created.map((d) => `· ${labelOf(d)}｜${d.conclusion}${ruleOf(d)}`).join('\n'))
        },
      },
      async execute(args) {
        try {
          if (String(args?.action) === 'list') return { ok: true, drafts: listDrafts(root) }
          const r = await runDistill(root, {
            ask: llm.ask,
            minScore: Number(args?.minScore) || 8,
            threshold: Number(args?.threshold) || 15,
            maxSyntheses: Number(args?.max) || 5,
            log: (s) => log({ why: 'distill', msg: String(s).slice(0, 80) }),
          })
          if (r.error && !r.created.length) return { ok: false, reason: r.error, ...r }
          if (r.created.length) schedulePush()
          log({ why: 'distill-done', due: r.due, created: r.created.length, skipped: r.skipped })
          return { ok: true, ...r }
        } catch (err) { return { ok: false, reason: String(err && err.message || err) } }
      },
    })

    // 体检：只读，回答"现在这库里是什么状态"
    safeReg({
      name: 'mem_status',
      description: '记忆体检：事件数、条目数、缺线索、待沉、云端前缀状态。只读。',
      parameters: { type: 'object', properties: {}, required: [] },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_a, v) {
          if (!v || v.ok === false) return TEXT(`体检失败：${(v && v.reason) || '未知'}`)
          return TEXT([
            `事件 ${v.events} 条（坏行 ${v.bad}）`,
            `条目 ${v.items} 条（高显著 ${v.high}）`,
            `缺线索 ${v.missing} 处`,
            `待沉候选 ${v.pendingSink} 条（冷静中 ${v.cooling}）`,
            `云端 ${v.cloud || '未检查'}`,
            `模型 ${v.model || '未检查'}`,
          ].join('\n'))
        },
      },
      async execute() {
        try {
          const st = store.stats()
          const items = loadItems(root)
          let missing = 0
          for (const it of items) {
            const dims = ['scene', 'question']
            for (const d of dims) if (!it[d]) missing += 1
          }
          const cands = planSink(items, lastUsedMap(root))
          const pendingSink = cands.length
          const cooling = listPendingSink(root).length
          let cloud = ''
          try {
            const parts = []
            const c = await cloudOf()
            if (c) { const keys = await c.list(''); parts.push(`${keys.length} 个文件（桶 ${COS.bucket}）`) }
            if (mirrorCloud()) parts.push(`mirror 同步 ${SYNC.mirror}`)
            if (SYNC.folder) parts.push(`folder 导出 ${SYNC.folder}`)
            if (!parts.length) {
              if (SYNC.kind === 'folder') parts.push('folder 导出未填目录，只跑本地')
              else if (!COS.bucket) parts.push('未配置桶，只跑本地')
              else parts.push('未配置凭据（DSH_COS_SECRET_ID/KEY），只跑本地')
            }
            cloud = parts.join('；')
          } catch { cloud = '检查失败' }
          let model = '未检查'
          try {
            const m = await llm.describe()
            model = m.ok ? `${m.provider}/${m.model}` : `不可用（${m.code}: ${m.reason}）`
          } catch (err) { model = `检查失败（${String(err && err.message || err)}）` }
          return { ok: true, events: st.events, bad: st.bad, items: items.length, high: items.filter((x) => x.salience === 'high').length, missing, pendingSink, cooling, cloud, model }
        } catch (err) { return { ok: false, reason: String(err && err.message || err) } }
      },
    })

    // 面板改配置：客户端只能走命令通道（这个构建里插件没有自己的 HTTP 路由）。
    // 保存用 configEditor 改自己的行，不碰用户手写的 patch 文件。
    const panelCmd = ctx.get('commands') || ctx.commands
    if (panelCmd && typeof panelCmd.register === 'function') {
      try {
        panelCmd.register({
          name: 'xiaoyu-config',
          description: '记忆面板内部：读/存同步配置',
          recordInput: false,
          handler: async (inv) => {
            let req = {}
            try { req = JSON.parse(String((inv && inv.rawInput) || '').trim() || '{}') } catch { return { kind: 'error', text: JSON.stringify({ ok: false, error: '参数不是合法 JSON' }) } }
            try {
              if (req.action === 'get') return { kind: 'success', text: JSON.stringify({ ok: true, config }) }
              if (req.action === 'set') {
                const editor = ctx.get('configEditor')
                const entry = ctx.fiber && ctx.fiber.entry
                if (!editor || typeof editor.edit !== 'function' || !entry) {
                  return { kind: 'error', text: JSON.stringify({ ok: false, error: '这个 profile 不支持保存配置' }) }
                }
                const patch = req.patch || {}
                const next = await editor.edit(entry, (current) => ({
                  ...(current || {}),
                  ...patch,
                  sync: { ...((current && current.sync) || {}), ...(patch.sync || {}) },
                }))
                try {
                  mkdirSync(join(root, 'state'), { recursive: true })
                  writeFileSync(join(root, 'state', 'config-saved.json'), JSON.stringify({ at: Date.now(), keys: Object.keys(patch) }))
                } catch { /* 记不上不影响保存 */ }
                log({ why: 'config-saved', keys: Object.keys(patch), sync: !!(patch.sync) })
                return { kind: 'success', text: JSON.stringify({ ok: true, config: next }) }
              }
              return { kind: 'error', text: JSON.stringify({ ok: false, error: '未知动作' }) }
            } catch (err) {
              log({ why: 'config-save-err', err: String(err && err.message || err) })
              return { kind: 'error', text: JSON.stringify({ ok: false, error: String(err && err.message || err) }) }
            }
          },
        })
        log({ why: 'config-command', ok: true })
      } catch (err) { log({ why: 'config-command-err', err: String(err && err.message || err) }) }
    }

    const offEvent = ctx.on('session/event', onEvent)
    const t = setInterval(() => { void runEpisodeBuild('timer') }, 3 * 60 * 1000)
    t.unref?.()
    // 热重载清理：不清理会堆出多个实例，各自持有监听与定时器（实测过）
    let disposed = false
    let startupTimer = null
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        disposed = true
        try { offEvent?.() } catch { /* 忽略 */ }
        for (const h of [t, st2, statusTimer]) { try { clearInterval(h) } catch { /* 忽略 */ } }
        // 一次性定时器也要清：不清的话旧实例的防抖会在新实例 startup pull 之前抢着推（12-05 实测）
        for (const h of [pushTimer, idleTimer, retryTimer, startupTimer]) { try { if (h) clearTimeout(h) } catch { /* 忽略 */ } }
      }, 'xiaoyu-wake: cleanup')
    }
    log({ why: 'plugin-start', root, device, build: BUILD })
    // 开窗自动拉：先并集，再补推本地没上去的。已被替换的实例不许再跑这一轮——
    // 重载时旧实例的启动链还在后台跑，实测会多出一次 pull+push（12-05）。
    startupTimer = setTimeout(async () => {
      if (disposed) return
      try {
        // 升级迁移：新库是空的、旧库有东西 → 先迁进来，再谈同步
        if (config.migrate !== false && store.stats().events === 0 && !migrationState(root)) {
          const legacy = config.legacyDir || legacyDir()
          if (hasLegacyData(legacy)) {
            const m = migrate({ root, legacy, log })
            if (m && !m.skipped && m.device) { device = m.device; log({ why: 'migrated-device', code: m.device }) }
          }
        }
        adoptLegacyMain()
        try {
          const claimCloud = (await cloudOf().catch(() => null)) || mirrorCloud()
          const d = await ensureDevice(root, claimCloud, { configured: config.device || '' })
          if (d && d.code) {
            if (device === 'pending' || d.code !== device || d.rotatedFrom) {
              log({ why: 'device-assigned', code: d.code, source: d.source, ...(d.rotatedFrom ? { rotatedFrom: d.rotatedFrom } : {}) })
            }
            device = d.code
          }
        } catch (err) { log({ why: 'device-claim-err', err: String(err && err.message || err) }) }
        await doPull('startup')
        // 启动补跑：最近 3 天有没有缺段（关机期间的空档在这一步补）
        void (async () => {
          try {
            const rs = await backfillEpisodes({ dataRoot: root, ask: llm.ask, days: 3, log: epLog })
            const created = rs.reduce((a, x) => a + (x.created || 0), 0)
            const updated = rs.reduce((a, x) => a + (x.updated || 0), 0)
            if (created || updated) { indexCache = null; log({ why: 'episode-startup', created, updated }) }
          } catch (err) { log({ why: 'episode-startup-err', err: String(err && err.message || err) }) }
        })()
        // 蒸馏：启动时给新条目补打分、够条件的合成草案（只写 draft，等人点头）
        void (async () => {
          try {
            const items = loadItems(root).filter((x) => x.tier !== 'episode' && x.title)
            const todo = items.filter((x) => !Number(x.memWeight)).slice(0, 60) // 封顶，别让启动拖太久
            if (todo.length) {
              const s = await scoreItems(root, todo, { ask: llm.ask, log: () => {} })
              log({ why: 'distill-score-startup', ...s })
            }
            const r = await runDistill(root, { ask: llm.ask, maxSyntheses: 2, log: () => {} })
            if (r.created.length) { indexCache = null; schedulePush(); log({ why: 'distill-startup', due: r.due, created: r.created.length }) }
            if (r.error) log({ why: 'distill-startup-err', due: r.due, err: r.error })
          } catch (err) { log({ why: 'distill-startup-err', err: String(err && err.message || err) }) }
        })()
        if (disposed) return
        loadArchive(); warmIndex('startup'); await doPush('startup'); pushStatus()
        // 技能向量：启动时补一遍，之后每轮触发直接用
        void (async () => {
          try {
            const list = listSkills(root, { extraDirs: [dirname(root), fileURLToPath(new URL('.', import.meta.url))] })
            for (const s of list) await ensureSkillVector(root, s.name, `${s.name}\n${s.description}\n${s.when}`)
          } catch { /* 忽略 */ }
        })()
      } catch (err) { log({ why: 'startup-sync', err: String(err && err.message || err) }) }
    }, 1500)
    const st2 = setInterval(async () => { try { await doPull('interval'); loadArchive() } catch { /* 下轮再试 */ } }, 10 * 60 * 1000)
    st2.unref?.()
  } catch (err) { log({ why: 'apply', err: String(err && err.message || err) }) }
  return { root, runConsolidate, runEpisodeBuild, doPush: (why) => doPush(why || 'manual') }
}