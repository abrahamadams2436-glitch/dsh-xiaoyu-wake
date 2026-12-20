// 后台记忆任务的模型入口：走 DSH 自己的模型服务，不再直连任何第三方 API。
// provider/model 默认取 DSH 当前默认模型；也可以在插件配置里用 llm.provider / llm.model 覆盖。
// 没有模型服务或没有可用模型时明确抛错，让 episode-build / distill 在日志和工具返回里说出来。
export class LlmUnavailable extends Error {
  constructor(code, message) {
    super(message || String(code || 'LLM_ERROR'))
    this.name = 'LlmUnavailable'
    this.code = String(code || 'LLM_ERROR')
  }
}

const clean = (v) => String(v == null ? '' : v).trim()

export function createLlm(ctx, config = {}) {
  const cfg = (config && config.llm) || {}
  const explicitProvider = clean(cfg.provider || cfg.providerId)
  const explicitModel = clean(cfg.model || cfg.modelId)
  const explicitEffort = clean(cfg.reasoningEffort)
  const effortCache = new Map()

  // 每次用时再取服务：插件可能比模型服务先挂载；不把服务实例锁在 apply 那一刻。
  const serviceOf = () => (ctx && typeof ctx.get === 'function' && ctx.get('llm')) || (ctx && ctx.llm) || null
  const defaultsOf = () => (ctx && typeof ctx.get === 'function' && ctx.get('agentDefaultModel')) || (ctx && ctx.agentDefaultModel) || null

  // 后台归纳用最低推理档：会话默认的 reasoningEffort 可能很高，会把输出预算耗在思考上。
  // 想更高质量可在插件配置里 llm.reasoningEffort 覆盖。
  async function leastEffort(provider, model) {
    if (explicitEffort) return explicitEffort
    const key = `${provider}\u0000${model}`
    if (effortCache.has(key)) return effortCache.get(key)
    let effort = ''
    try {
      const service = serviceOf()
      if (service && typeof service.resolveModelInfo === 'function') {
        const info = await service.resolveModelInfo(provider, model)
        const efforts = info && info.reasoning && info.reasoning.efforts
        if (Array.isArray(efforts) && efforts.length) effort = clean(efforts[0] && efforts[0].id)
      }
    } catch { /* 取不到模型元数据就不传 effort，让适配器用默认 */ }
    effortCache.set(key, effort)
    return effort
  }

  async function resolveTarget() {
    const service = serviceOf()
    const defaults = defaultsOf()
    if (!service || typeof service.stream !== 'function') {
      throw new LlmUnavailable('NO_LLM', 'DSH 没有可用的模型服务')
    }
    let selected = null
    if (defaults && typeof defaults.currentSelection === 'function') {
      try { selected = defaults.currentSelection() } catch { selected = null }
    }
    if (explicitProvider && explicitModel) {
      const effort = await leastEffort(explicitProvider, explicitModel)
      return {
        provider: explicitProvider,
        model: explicitModel,
        ...(effort ? { reasoningEffort: effort } : {}),
      }
    }
    if (selected && selected.provider && selected.model) {
      const provider = explicitProvider || selected.provider
      const model = explicitModel || selected.model
      const effort = await leastEffort(provider, model)
      return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
    }
    // 没拿到 DSH 的默认选择时，从已挂载的 provider 里找一个有模型的。
    if (typeof service.listProviders === 'function') {
      let providers = []
      try { providers = await service.listProviders() } catch { providers = [] }
      for (const provider of providers || []) {
        const pid = clean(provider && provider.id)
        if (!pid || (explicitProvider && pid !== explicitProvider)) continue
        let models = []
        if (typeof service.listModels === 'function') {
          try { models = await service.listModels(pid) } catch { models = [] }
        }
        if (!Array.isArray(models) || !models.length) continue
        const picked = explicitModel ? models.find((x) => x && x.id === explicitModel) : models[0]
        if (!picked || !picked.id) continue
        const effort = await leastEffort(pid, String(picked.id))
        return {
          provider: pid,
          model: String(picked.id),
          ...(effort ? { reasoningEffort: effort } : {}),
        }
      }
    }
    throw new LlmUnavailable('NO_MODEL', 'DSH 没有可用模型；请先在 DSH 里选一个模型，或在插件配置里设置 llm.provider / llm.model')
  }

  async function ask(prompt, { maxTokens = 800, temperature, system } = {}) {
    const target = await resolveTarget()
    const service = serviceOf()
    const options = {
      provider: target.provider,
      model: target.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: String(prompt) }] }],
    }
    if (target.reasoningEffort) options.reasoningEffort = target.reasoningEffort
    if (maxTokens) options.maxTokens = maxTokens
    if (temperature !== undefined) options.temperature = temperature
    if (system) options.system = String(system)
    let text = ''
    try {
      for await (const chunk of service.stream(options)) {
        if (!chunk) continue
        if (chunk.type === 'text-delta') text += String(chunk.text || '')
        else if (chunk.type === 'finish') {
          const reason = chunk.reason || {}
          if (reason.kind === 'error' || reason.kind === 'aborted') {
            const failure = reason.failure || {}
            throw new LlmUnavailable(failure.code || (reason.kind === 'aborted' ? 'ABORTED' : 'LLM_ERROR'), failure.message || failure.code || '模型调用失败')
          }
        }
      }
    } catch (err) {
      if (err instanceof LlmUnavailable) throw err
      throw new LlmUnavailable(err && err.code ? err.code : 'LLM_ERROR', String((err && err.message) || err))
    }
    return text.trim()
  }

  async function describe() {
    try {
      const target = await resolveTarget()
      return { ok: true, provider: target.provider, model: target.model, reasoningEffort: target.reasoningEffort || '' }
    } catch (err) {
      return { ok: false, code: err && err.code || 'LLM_ERROR', reason: String((err && err.message) || err) }
    }
  }

  return { ask, resolveTarget, describe }
}
