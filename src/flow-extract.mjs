// 流程候选：从巩固出的条目里认出「可复用的流程」，只产候选、不写技能。
// 判定：≥3 类信号（动作序列/条件/判定/习惯/边界）；同一指纹跨 ≥2 天重复才进候选。
import { createHash } from 'node:crypto'
import { readSkillState, writeSkillState } from './skill-store.mjs'

const SEQ = /(先[\s\S]{0,40}(再|然后|接着|最后))|(第一步)|(步骤\s*[：:1-9])/
const COND = /(如果[\s\S]{0,40}就)|(遇到[\s\S]{0,20}(时|就))|(一旦)/
const CHECK = /(判据|怎么判断|怎么知道|对得上|不对|出错|失败|征兆|应该是)/
const HABIT = /(每次|通常|一般|平时|习惯|照例)/
const EDGE = /(别|不要|避免|除非|例外|不适用)/
const DIALOG = /(他说|我答|他问|追问|回复|我说|他讲|他让)/g
const VERBS = /(先|再|然后|接着|最后|检查|确认|验证|对比|读取|写入|删除|备份|重试|清理|记录|同步|迁移|注册|导出|导入|测试|发布|打包|拉取|推送|恢复)/g

/** 流程分：五类信号各算一分；必须有序列结构；对话体的扣分 */
export function flowScore(text) {
  const t = String(text || '')
  let score = [SEQ, COND, CHECK, HABIT, EDGE].filter((re) => re.test(t)).length
  if (!SEQ.test(t)) score -= 1
  const dialogHits = (t.match(DIALOG) || []).length
  if (dialogHits >= 2) score -= 2
  return score
}

export function signatureOf(text) {
  const t = String(text || '')
    .replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?/g, '')
    .replace(/\d+/g, '')
    .replace(/[^\u4e00-\u9fa5a-zA-Z]/g, '')
  const verbs = []
  let m
  VERBS.lastIndex = 0
  while ((m = VERBS.exec(t))) verbs.push(m[1])
  const core = verbs.slice(0, 8).join('>') || t.slice(0, 40)
  return createHash('sha256').update(core).digest('hex').slice(0, 12)
}

/**
 * 扫条目，更新候选。默认上限 8 条（避免库被噪声撑大），要全量传 limit: 0。
 * 状态：pending（首现，等第二次）→ candidate（跨天，进卡）→ accepted / dismissed。
 */
export function extractFlows(root, items, { limit = 8 } = {}) {
  const state = readSkillState(root)
  const cands = state.candidates || []
  const bySig = new Map(cands.map((c) => [c.signature, c]))
  let added = 0
  for (const it of items) {
    const text = `${it.title || ''}\n${it.text || it.gist || ''}`
    if (flowScore(text) < 4) continue
    const sig = signatureOf(text)
    const day = String(it.to || it.from || '').slice(0, 10) || new Date().toISOString().slice(0, 10)
    const c = bySig.get(sig)
    if (!c) {
      if (limit > 0 && added >= limit) continue
      const rec = {
        id: `flow-${sig}`,
        signature: sig,
        title: String(it.title || '').replace(/\s+/g, ' ').slice(0, 40),
        summary: String(it.gist || it.text || '').replace(/\s+/g, ' ').slice(0, 80),
        text,
        days: [day],
        entryIds: [it.id],
        status: 'pending',
      }
      cands.push(rec)
      bySig.set(sig, rec)
      added += 1
      continue
    }
    if (!c.days.includes(day)) c.days.push(day)
    if (c.entryIds.length < 20) c.entryIds.push(it.id)
    // 驳回的候选：再出现一次就重新进候选（他定的规矩）
    if (c.status === 'dismissed') c.status = 'candidate'
    // 首现后跨到第二天，才算候选
    if (c.status === 'pending' && c.days.length >= 2) c.status = 'candidate'
  }
  state.candidates = cands.slice(-200)
  writeSkillState(root, state)
  return { added, candidates: state.candidates.filter((c) => c.status === 'candidate').length }
}

/** 重叠系数：交集 ÷ 较小集合。小集合被大集合包含就算 1，比 Jaccard 更适合「同类流程」。 */
function overlap(a, b) {
  const A = new Set(a)
  const B = new Set(b)
  let inter = 0
  for (const x of A) if (B.has(x)) inter += 1
  const small = Math.min(A.size, B.size)
  return small ? inter / small : 0
}

/** 成功轨迹候选：一轮里工具够多够杂，且正常收尾。当场进候选，不等跨天。 */
export function addTrajectoryCandidate(root, { tools = [], text = '', day = '' } = {}) {
  const list = [...new Set(tools.map((x) => String(x).slice(0, 24)))]
  if (list.length < 3) return { ok: false, reason: '工具种类不够' }
  const sig = `traj-${createHash('sha256').update(list.slice().sort().join('>')).digest('hex').slice(0, 10)}`
  const state = readSkillState(root)
  const cands = state.candidates || []
  const today = day || new Date().toISOString().slice(0, 10)
  // 先找完全同签名；没有就找工具集合像的（Jaccard ≥0.7）并进去，不让同一件事切成几条
  let c = cands.find((x) => x.signature === sig)
  if (!c) {
    c = cands.find((x) => x.source === 'trajectory' && overlap(list, String(x.text || '').split('\n')[0].replace('工具序列：', '').split(' → ')) >= 0.8)
  }
  if (!c) {
    c = {
      id: `flow-${sig}`,
      signature: sig,
      title: `一套 ${list.length} 种工具的流程（${tools.length} 步）`,
      summary: `工具序列：${tools.slice(0, 8).join(' → ')}`,
      text: `工具序列：${tools.join(' → ')}\n\n${String(text).slice(0, 500)}`,
      days: [today],
      entryIds: [],
      status: 'candidate',
      source: 'trajectory',
    }
    cands.push(c)
  } else if (!c.days.includes(today)) {
    c.days.push(today)
    c.status = 'candidate'
  }
  state.candidates = cands.slice(-200)
  writeSkillState(root, state)
  return { ok: true, id: c.id, merged: c.signature !== sig }
}

export function listFlows(root) {
  const state = readSkillState(root)
  return (state.candidates || []).filter((c) => c.status === 'candidate')
}

export function findFlow(root, id) {
  const state = readSkillState(root)
  return (state.candidates || []).find((c) => c.id === id) || null
}

export function dismissFlow(root, id) {
  const state = readSkillState(root)
  const c = (state.candidates || []).find((x) => x.id === id)
  if (!c) return { ok: false, reason: '没有这个候选' }
  c.status = 'dismissed'
  c.dismissedAt = new Date().toISOString()
  writeSkillState(root, state)
  return { ok: true, id }
}

export function acceptFlow(root, id) {
  const state = readSkillState(root)
  const c = (state.candidates || []).find((x) => x.id === id)
  if (!c) return { ok: false, reason: '没有这个候选' }
  c.status = 'accepted'
  c.acceptedAt = new Date().toISOString()
  writeSkillState(root, state)
  return { ok: true, id }
}
