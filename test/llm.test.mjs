// 后台模型入口：默认走 DSH 自己的模型服务；provider/model 可覆盖。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLlm } from '../src/llm.mjs'

function fakeCtx({ selection, providers = [], models = {}, chunks = null } = {}) {
  const seen = []
  const svc = {
    listProviders: () => providers,
    listModels: async (pid) => models[pid] || [],
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model, reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] } }),
    stream: (opts) => {
      seen.push(opts)
      return (async function* () {
        for (const chunk of (chunks || [{ type: 'text-delta', text: '好' }, { type: 'finish', reason: { kind: 'stop' } }])) yield chunk
      })()
    },
  }
  const def = selection === undefined ? null : { currentSelection: () => selection }
  const ctx = { get: (name) => (name === 'llm' ? svc : name === 'agentDefaultModel' ? def : null) }
  return { ctx, svc, def, seen }
}

test('默认用 DSH 默认模型，后台取最低推理档并收集文本块', async () => {
  const { ctx, seen } = fakeCtx({ selection: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' } })
  const llm = createLlm(ctx, {})
  const out = await llm.ask('你好', { maxTokens: 123 })
  assert.equal(out, '好')
  assert.equal(seen[0].provider, 'deepseek-official')
  assert.equal(seen[0].model, 'deepseek-flash')
  assert.equal(seen[0].reasoningEffort, 'low', '后台任务用支持的最低推理档，不吃会话默认的高档')
  assert.equal(seen[0].maxTokens, 123)
  assert.equal(seen[0].messages[0].role, 'user')
})

test('插件配置可覆盖 provider/model', async () => {
  const { ctx, seen } = fakeCtx({ selection: { provider: 'deepseek-official', model: 'deepseek-flash' } })
  const llm = createLlm(ctx, { llm: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' } })
  await llm.ask('x')
  assert.equal(seen[0].provider, 'deepseek-account')
  assert.equal(seen[0].model, 'deepseek-v4-pro')
  assert.equal(seen[0].reasoningEffort, 'high')
})

test('没有默认选择时从 provider/model 目录里挑一个', async () => {
  const { ctx, seen } = fakeCtx({ selection: undefined, providers: [{ id: 'p1' }, { id: 'p2' }], models: { p2: [{ id: 'm2' }] } })
  const llm = createLlm(ctx, {})
  const out = await llm.ask('x')
  assert.equal(out, '好')
  assert.equal(seen[0].provider, 'p2')
  assert.equal(seen[0].model, 'm2')
})

test('没有模型服务时明确抛 NO_LLM', async () => {
  const ctx = { get: () => null }
  const llm = createLlm(ctx, {})
  await assert.rejects(() => llm.ask('x'), (e) => e.code === 'NO_LLM')
})

test('模型流以 error 结束时把 failure 传出来', async () => {
  const { ctx } = fakeCtx({
    selection: { provider: 'p', model: 'm' },
    chunks: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL', message: '没有 key' } } }],
  })
  const llm = createLlm(ctx, {})
  await assert.rejects(() => llm.ask('x'), (e) => e.code === 'MISSING_CREDENTIAL' && /没有 key/.test(e.message))
})