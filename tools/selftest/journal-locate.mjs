// 自检：读档卡必须自带 journal 的绝对路径与文件名（2026-11-29）。
// 判据：路径由 anchorsDir 派生、不写死盘符；给到的文件名能直接 read。
// 只跑一个实例——同一进程 apply 两次会串模块级 DATA_ROOT，拆成两个文件各自测。
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const root = join(tmpdir(), `xiaoyu-selftest-journalloc-${process.pid}`)
rmSync(root, { recursive: true, force: true })
// 把「家」也指到临时根：否则迁移逻辑会从真实数据目录搬 journal 进来，测到别人的数据。
process.env.USERPROFILE = root
process.env.HOME = root
process.env.DSH_HOME = join(root, '.dsh')

const home = join(root, 'home')
const anchorsDir = join(home, '.dsh', 'xiaoyu-wake', 'anchors')
const journalDir = join(home, '.dsh', 'xiaoyu-wake', 'journal')
mkdirSync(anchorsDir, { recursive: true })
mkdirSync(journalDir, { recursive: true })
const day = new Date().toISOString().slice(0, 10)
writeFileSync(join(journalDir, `${day}.md`), `# ${day} 近事\n\n- 09:00 一句近事。\n`, 'utf8')
writeFileSync(join(anchorsDir, '2026-11-19T10-00-00-000Z-旧锚点.md'), '# 旧锚点\n\n> 主题：事件\n> 场景：x\n\n正文\n', 'utf8')
const archive = join(root, 'MEMORY.md')
writeFileSync(archive, '# 档\n\n## 一、这是谁\n\n- 测试。\n', 'utf8')

const handlers = {}
const cards = []
const ctx = {
  on(k, f) { (handlers[k] || (handlers[k] = [])).push(f) },
  get() { return undefined },
  effect(f) { try { f() } catch { return () => {} } return () => {} },
  tools: { register() {} },
  systemPrompt: { context(e) { cards.push(e) } },
  logger: { info() {}, warn() {} },
}
const { apply } = await import(pathToFileURL(join(pluginDir, 'index.js')).href)
apply(ctx, {
  identity: '测试', autoLoadOnFirst: true, cardMode: 'brief',
  anchorsDir, archiveLocal: archive, sync: { kind: 'none' },
  automation: { saveKeywords: [], loadKeywords: [], saveEveryTurns: 0 },
})
const ev = { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } }
for (const fn of handlers['session/event'] || []) await fn({ id: 's-1' }, ev)

const text = cards.map((c) => c.text()).join('\n')
const line = text.split('\n').find((l) => l.includes('【journal】')) || ''
const hasPath = line.includes(journalDir)
const hasName = line.includes(`${day}.md`)
const hasHint = line.includes('要读就用 read')
rmSync(root, { recursive: true, force: true })
console.log(`路径:${hasPath} 文件名:${hasName} 提示:${hasHint}｜${line}`)
process.exit(hasPath && hasName && hasHint ? 0 : 1)
