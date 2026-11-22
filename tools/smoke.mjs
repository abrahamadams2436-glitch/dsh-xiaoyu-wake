// 冒烟：用假的 ctx 把插件 apply 跑一遍，检查「能不能加载」和「每个工具声明对不对」。
// 目的：改完 5 秒内知道会不会把插件搞挂，不用整机重启。
// 用法：node tools/smoke.mjs
import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pluginPath = join(here, '..', 'index.js')

const registered = []
const logs = []
const problems = []

// 宽容的假服务：不知道的属性就当成「可调用的空实现 + 可继续取属性」。
function anyStub(name = 'stub') {
  const fn = function () {}
  return new Proxy(fn, {
    get(_t, k) {
      if (k === 'then') return undefined
      if (k === Symbol.toPrimitive) return () => `[${name}]`
      if (k === 'toString') return () => `[${name}]`
      return anyStub(`${name}.${String(k)}`)
    },
    apply() {
      return anyStub(`${name}()`)
    },
  })
}

const logger = {
  info: (...a) => logs.push(['info', a.join(' ')]),
  warn: (...a) => logs.push(['warn', a.join(' ')]),
  error: (...a) => logs.push(['error', a.join(' ')]),
  debug: () => {},
}

const tools = {
  register(tool) {
    registered.push(tool)
    if (!tool || typeof tool.name !== 'string' || !tool.name) problems.push(`工具缺少 name`)
    if (!tool.parameters || typeof tool.parameters !== 'object') problems.push(`${tool.name}: 缺少 parameters`)
    const out = tool.output
    if (!out || typeof out !== 'object') {
      problems.push(`${tool.name}: 缺少 output（必须 { schema, render }）`)
      return
    }
    if (!out.schema) problems.push(`${tool.name}: output 缺 schema`)
    if (typeof out.render !== 'function') {
      problems.push(`${tool.name}: output 缺 render（注册会被 DSH 拒绝，整个插件不加载）`)
      return
    }
    // render 必须返回内容块数组
    try {
      const sample = { ok: true, path: 'x', key: 'k', day: '2026-01-01', title: 't', topic: '事件', scene: 's' }
      const blocks = out.render({}, sample)
      if (!Array.isArray(blocks)) {
        problems.push(`${tool.name}: render 返回 ${typeof blocks}，必须返回内容块数组（[{type:"text",text:"…"}]）`)
      } else if (!blocks.every((b) => b && typeof b.type === 'string')) {
        problems.push(`${tool.name}: render 返回的块缺 type`)
      }
    } catch (e) {
      problems.push(`${tool.name}: render 抛错 ${String((e && e.message) || e)}`)
    }
  },
}

const systemPrompt = {
  context(def) {
    if (!def || typeof def !== 'object') problems.push('systemPrompt.context 收到非对象')
    if (typeof def?.text !== 'function') problems.push('systemPrompt.context 缺 text()')
    try {
      if (typeof def?.text === 'function') def.text()
    } catch (e) {
      problems.push(`卡片 text() 抛错：${String((e && e.message) || e)}`)
    }
  },
}

const ctx = new Proxy(
  {
    logger,
    tools,
    systemPrompt,
    on: () => {},
    effect: () => {},
    get: () => anyStub('ctx.get'),
    plugin: () => anyStub('ctx.plugin'),
    emit: () => {},
    service: () => anyStub('ctx.service'),
    commands: { register: () => {} },
  },
  {
    get(t, k) {
      if (k in t) return t[k]
      if (k === 'then') return undefined
      return anyStub(`ctx.${String(k)}`)
    },
  },
)

const mod = await import(pathToFileURL(pluginPath).href)
if (typeof mod.apply !== 'function') problems.push('插件没导出 apply()')
const cfg = { identity: '陆小鱼', folder: 'xiaoyu', kind: 'daily', cos: { bucket: 'smoke-none', region: 'ap-chongqing' } }
try {
  await mod.apply(ctx, cfg)
} catch (e) {
  problems.push(`apply 抛错：${String((e && e.message) || e)}`)
}

const names = registered.map((t) => t.name)
console.log(`注册工具 ${registered.length} 个：${names.join(', ') || '（无）'}`)
const errs = logs.filter((l) => l[0] === 'error')
if (errs.length) console.log(`日志里有 ${errs.length} 条 error`)
if (problems.length) {
  console.log('\n发现：')
  for (const p of problems) console.log(`  ✗ ${p}`)
  process.exit(1)
}
console.log('\n冒烟通过：插件能加载，工具声明齐全。')
process.exit(0)
