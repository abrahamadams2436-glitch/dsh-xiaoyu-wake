// 编码（v4）：把一句话写成事件，并在写入那一刻埋下线索。
// 线索三样：情境（当时在做什么）、问题（这段在回答什么）、闸门（他是否要求记/纠正我）。
// 依据：编码特异性——线索不在写入时埋，以后永远调不出来。
import { makeEvent } from './store.mjs'
import { gateOf, isInjected, ownWords } from './rules.mjs'

const VERB = [
  [/bash|shell|terminal/i, '跑命令'],
  [/write|edit|patch/i, '改文件'],
  [/read|glob|grep/i, '翻文件'],
  [/web|fetch|search/i, '查资料'],
  [/image|video|media/i, '弄图或视频'],
  [/mem_/i, '翻记忆'],
]

export const sceneOfTools = (tools = []) => {
  const acts = []
  for (const name of tools.slice(-4)) {
    const hit = VERB.find(([re]) => re.test(String(name)))
    const label = hit ? hit[1] : String(name)
    if (!acts.includes(label)) acts.push(label)
  }
  return acts.join('、')
}

export const questionOf = (lastUser) => {
  const s = String(lastUser || '').replace(/\s+/g, ' ').trim()
  return s ? `他在问：${s.slice(0, 60)}` : ''
}

/**
 * @param {object} p
 * @param {'user'|'assistant'} p.role
 * @param {string} p.text  原始正文
 * @param {string[]} [p.tools]  这一轮调用过的工具名
 * @param {string} [p.lastUser] 上一条他说的原文（给 assistant 用）
 * @returns {object|null} 事件；注入或空正文返回 null
 */
export function encodeEvent({ device, session, seq, role, text, tools = [], lastUser = '', ts = Date.now() }) {
  const raw = String(text ?? '')
  if (!raw.trim()) return null
  if (isInjected(raw)) return null
  const own = ownWords(raw)
  if (!own) return null

  const meta = {}
  const scene = role === 'user' ? sceneOfTools(tools) : sceneOfTools(tools)
  if (scene) meta.scene = scene
  // 轨迹：这一轮实际调过哪些工具（按出现顺序去重）。技能候选看它，不看 scene 文本。
  if (Array.isArray(tools) && tools.length) meta.tools = [...new Set(tools.map((x) => String(x).slice(0, 24)))].slice(0, 12)

  if (role === 'assistant') {
    const q = questionOf(lastUser)
    if (q) meta.question = q
  } else {
    const g = gateOf(raw)
    if (g.gated) { meta.gate = g.signals; meta.importance = g.importance }
  }
  return makeEvent({ device, session, seq, role, text: raw, meta, ts })
}
