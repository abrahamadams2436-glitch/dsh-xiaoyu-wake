// 「用上没」判定：照 MemUse（arXiv 2611.01718）的 Influence 四档，
// acted on / selected / referenced / none，用 LLM judge 判，不用字符串匹配。
// 关键判据（论文原文）：acted on 要求条目的「具体事实或指令」进了动作，
// 一般性建议不算——必须能指出动作里的具体细节来自这条。
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const PROMPT = (items, reply) =>
  `下面是我这一轮回复，以及本轮给我看过的几条旧记忆。

请对每一条判断：我这一轮有没有用到它。

判定（严格按这个分级）：
- acted-on：回复里用到了这条的**具体事实或指令**（数字、命令、条件、结论），并且它影响了我这一轮的说法或做法
- referenced：只是提到或引用了它的标题/名字，没有用里面的具体内容
- none：完全没用到

注意：一般性的建议（"要谨慎"、"先检查"、"要测试"）不算 acted-on；
必须能指出回复里哪个**具体细节**来自这条。拿不准就判 none。

【旧记忆】
${items.map((x, i) => `${i + 1}. ${String(x.title).slice(0, 40)}\n   内容：${String(x.gist || x.text || '').slice(0, 160)}`).join('\n')}

【我这一轮回复】
${String(reply).slice(0, 2000)}

只输出 JSON 数组，每项 {"index":序号,"influence":"acted-on|referenced|none"}，序号就是上面的编号。不要解释。`

const VALID = new Set(['acted-on', 'referenced', 'none'])

/** 判一轮：items 是本轮召回过的条目，reply 是我这一轮的回复。返回 [{id, influence}] */
export async function judgeUse(items, reply, { ask } = {}) {
  if (!items.length || !reply) return []
  if (typeof ask !== 'function') throw new Error('no-model')
  let last = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const raw = String(await ask(PROMPT(items, reply), { maxTokens: 500, temperature: 0 }) || '')
      const m = raw.match(/\[[\s\S]*\]/)
      if (!m) { last = new Error('模型没有返回 JSON'); continue }
      const arr = JSON.parse(m[0])
      // 按编号映射回真实 id（模型经常把 id 写成序号，别指望它抄对 uuid）
      return arr
        .map((x) => {
          if (!x || !VALID.has(x.influence)) return null
          const i = Number(x.index)
          if (Number.isInteger(i) && i >= 1 && i <= items.length) return { id: items[i - 1].id, influence: x.influence }
          const hit = items.find((y) => y.id === x.id)
          return hit ? { id: hit.id, influence: x.influence } : null
        })
        .filter(Boolean)
    } catch (err) { last = err }
  }
  throw last || new Error('模型调用失败')
}

export function recordInfluence(root, rows, { at = new Date().toISOString() } = {}) {
  if (!rows.length) return { recorded: 0 }
  mkdirSync(join(root, 'state'), { recursive: true })
  const lines = rows.map((x) => JSON.stringify({ id: x.id, at, kind: x.influence, by: 'judge' }) + '\n').join('')
  appendFileSync(join(root, 'state', 'usages.jsonl'), lines, 'utf8')
  return { recorded: rows.length }
}
