// 存一条记忆：锚点 + 主档一行。两个工具名共用这一份实现。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { saveAnchor } from './anchor.mjs'
import { appendEntry, appendRule } from './maindoc.mjs'
import { addResidentRule } from './resident.mjs'
import { dayOf } from './time.mjs'

export function remember({ root, mainFile, anchorsDir, device, args, log, rule = false, session = '' }) {
  const title = String(args?.title || '').trim()
  const body = String(args?.body || '').trim()
  if (!title || !body) return { ok: false, reason: '标题与正文都不能为空' }
  if (!existsSync(mainFile)) {
    mkdirSync(join(mainFile, '..'), { recursive: true })
    writeFileSync(mainFile, '# 档\n\n## 五、当前状态与更新记录\n\n### 更新记录\n\n## 六、索引\n', 'utf8')
  }
  const a = saveAnchor(anchorsDir, {
    title, body,
    topic: args?.topic || '事件',
    kind: args?.kind || '事',
    cue: args?.cue || '',
    scene: args?.scene || '',
    device,
    supersedes: args?.supersedes || '',
    session,
  })
  if (!a.ok) return { ok: false, reason: a.reason || '锚点没写成' }
  const name = String(a.file).split('/').pop()
  const anchorId = `anc-${createHash('sha256').update(name).digest('hex').slice(0, 16)}`
  const addResident = () => {
    if (!rule) return null
    try { return addResidentRule(root, { text: title, source: anchorId }) } catch (err) { return { ok: false, reason: String(err && err.message || err) } }
  }
  const before = readFileSync(mainFile, 'utf8')
  mkdirSync(join(root, 'backups'), { recursive: true })
  writeFileSync(join(root, 'backups', `MAIN-${Date.now()}.md`), before, 'utf8')
  const r = rule
    ? appendRule(mainFile, { at: dayOf(new Date()), title, body: `他原话对应：${body.slice(0, 60)}`, root, supersedes: String(args?.supersedes || '') })
    : appendEntry(mainFile, { at: dayOf(new Date()), title, body: `他原话对应：${body.slice(0, 60)}`, device, root })
  if (!r.appended) {
    const resident = addResident()
    return { ok: true, file: name, id: '', duplicated: true, ...(resident ? { resident } : {}) }
  }
  if (r.lostLines > 0) return { ok: false, reason: `主档丢了 ${r.lostLines} 行，已停止` }
  // 存档必须同时进索引：否则新写的记忆翻不到（实测过：锚点在目录里、检索为空）
  try {
    const item = {
      id: anchorId,
      imported: true, from: new Date().toISOString(), to: new Date().toISOString(), n: 1,
      title, gist: body.replace(/\s+/g, ' ').slice(0, 80), text: body,
      topics: String(args?.cue || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean),
      entities: [], scene: String(args?.scene || ''), question: '',
      salience: /雷点|承诺|人格/.test(String(args?.topic || '')) ? 'high' : 'low',
      signals: [], cue: String(args?.cue || ''), category: String(args?.topic || '事件'),
      sources: [`file:${name}`], tier: 'observation',
    }
    mkdirSync(join(root, 'consolidated'), { recursive: true })
    writeFileSync(join(root, 'consolidated', `${item.id}.json`), JSON.stringify(item), 'utf8')
  } catch (err) { if (typeof log === 'function') log({ why: 'remember-index', err: String(err && err.message || err) }) }
  if (typeof log === 'function') log({ why: 'remember', title, id: r.id || (rule ? 'rule' : '') })
  const resident = addResident()
  return { ok: true, file: name, id: r.id || '', ...(resident ? { resident } : {}) }
}
