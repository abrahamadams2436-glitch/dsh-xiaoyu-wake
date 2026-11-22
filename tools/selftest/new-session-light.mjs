// 自检 4：进程级轻读档额度用满后，新会话第一条消息仍要铺一次「近日」。
import { mkdirSync, writeFileSync, cpSync, rmSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const root = join(tmpdir(), `xiaoyu-selftest-light-${process.pid}`)
rmSync(root, { recursive: true, force: true })
const home = join(root, 'home')
const plug = join(root, 'plugin')
const anchorsDir = join(home, '.dsh', 'xiaoyu-wake', 'anchors')
mkdirSync(anchorsDir, { recursive: true })
mkdirSync(join(home, '.dsh', 'xiaoyu-wake', 'journal'), { recursive: true })
for (const f of ['index.js', 'client.js', 'package.json']) cpSync(join(pluginDir, f), join(plug, f))
cpSync(join(pluginDir, 'tools'), join(plug, 'tools'), { recursive: true })
process.env.USERPROFILE = home
process.env.HOME = home

const day = new Date().toISOString().slice(0, 10)
writeFileSync(join(home, '.dsh', 'xiaoyu-wake', 'journal', `${day}.md`), `# ${day} 近事\n\n- 09:00 一句近事。\n`, 'utf8')
writeFileSync(join(anchorsDir, '2026-11-19T10-00-00-000Z-旧锚点.md'), '# 旧锚点\n\n> 主题：事件\n> 场景：x\n\n正文\n', 'utf8')
writeFileSync(join(root, 'MEMORY.md'), '# 档\n\n## 一、这是谁\n\n- 测试。\n', 'utf8')

const handlers = {}
const cards = []
const ctx = {
  on(k, f) { (handlers[k] || (handlers[k] = [])).push(f) },
  get() { return undefined }, effect(f) { try { f() } catch { /* stub */ } return () => {} },
  tools: { register() {} }, systemPrompt: { context(e) { cards.push(e) } },
  logger: { info() {}, warn() {} },
}
const { apply } = await import(pathToFileURL(join(plug, 'index.js')).href)
apply(ctx, {
  identity: '陆小鱼', autoLoadOnFirst: true, cardMode: 'brief',
  anchorsDir, archiveLocal: join(root, 'MEMORY.md'), sync: { kind: 'none' },
  automation: { saveKeywords: [], loadKeywords: [], saveEveryTurns: 0 },
})
const send = async (sid, text) => {
  const ev = { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }
  for (const fn of handlers['session/event'] || []) await fn({ id: sid }, ev)
}
const render = () => cards.map((c) => c.text()).join('\n')
await send('sess-A', '你好')
for (let i = 0; i < 4; i++) render() // 把额度用满
await send('sess-B', '你好')
const bHas = render().includes('一句近事')
rmSync(root, { recursive: true, force: true })
console.log(`新会话铺近事: ${bHas}（期望 true）`)
process.exit(bHas ? 0 : 1)
