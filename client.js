/*WAKE_STATUS_START*/window.__WAKE_STATUS__={"ok":true,"build":"2026-12-04T21:35","version":"1.0.0","device":"a9f2","events":7496,"items":1024,"high":147,"anchors":429,"sync":{"kind":"cos","bucket":"xiaoyu-1533955106","region":"ap-chongqing","prefix":"xiaoyu/mem-v4/","folder":"","mirror":"","secretIdRef":"DSH_COS_SECRET_ID","secretKeyRef":"DSH_COS_SECRET_KEY"},"syncRaw":{"kind":["cos"],"bucket":"xiaoyu-1533955106","region":"ap-chongqing","prefix":"xiaoyu/mem-v4/","folder":"","mirror":""},"flowRetainDays":15,"cloudRetainDays":90,"card":true,"saveKeywords":[],"loadKeywords":[],"lastSaved":"20:50","lastSync":"13:55 推 2","recent":[{"title":"技能机制五步落地-轨迹候选+向量触发+云端同步+规则区","when":"2026-12-04T13:33:25.251Z"},{"title":"技能候选只从成功轨迹来，不扫历史结论","when":"2026-12-04T13:33:19.503Z"},{"title":"技能候选只从成功轨迹来，不扫历史结论","when":"2026-12-04T13:32:55.395Z"},{"title":"技能机制第1步落地-设计定稿在-skill-design-v1","when":"2026-12-04T13:21:38.063Z"},{"title":"他手动删的配置不要自动恢复","when":"2026-12-04T12:51:08.545Z"}]};/*WAKE_STATUS_END*/
// 挂对话输入框下面：折叠是一条状态栏，展开是同步状态、最近锚点和配置。
// 状态由宿主写进上面的标记区（src/client-status.mjs），这里只读；
// 保存配置走命令通道 /xiaoyu-config（这个构建里插件没有自己的 HTTP 路由）。
window.__ModuleLoader__.load({
  id: 'dsh-xiaoyu-wake',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect } = React

    const BORDER = '1px solid color-mix(in srgb, CanvasText 18%, transparent)'
    const INPUT = {
      padding: '3px 6px', minWidth: 0, flex: '1 1 160px',
      border: '1px solid color-mix(in srgb, CanvasText 22%, transparent)',
      borderRadius: 6, background: 'color-mix(in srgb, Canvas 92%, transparent)',
      color: 'CanvasText', fontSize: 12,
    }
    const BTN = {
      padding: '3px 10px', borderRadius: 6, cursor: 'pointer', fontSize: 12,
      border: '1px solid color-mix(in srgb, CanvasText 22%, transparent)',
      background: 'color-mix(in srgb, CanvasText 12%, transparent)',
      color: 'CanvasText',
    }
    const S = {
      wrap: { maxWidth: 720, boxSizing: 'border-box' },
      bar: {
        display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
        padding: '5px 10px', margin: '3px 0',
        border: BORDER, borderRadius: 9,
        background: 'color-mix(in srgb, Canvas 82%, transparent)',
        color: 'CanvasText', fontSize: 12, lineHeight: 1.5,
        cursor: 'pointer', userSelect: 'none',
      },
      dot: (ok) => ({ width: 7, height: 7, borderRadius: '50%', flex: '0 0 auto', background: ok ? '#4cc38a' : '#d9534f' }),
      muted: { color: 'color-mix(in srgb, CanvasText 55%, transparent)' },
      panel: {
        margin: '0 0 6px', padding: '8px 10px',
        border: BORDER, borderRadius: 9,
        background: 'color-mix(in srgb, Canvas 88%, transparent)',
        color: 'CanvasText', fontSize: 12, lineHeight: 1.6,
        display: 'grid', gap: 6,
      },
      row: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
      item: { display: 'flex', gap: 6, minWidth: 0 },
      title: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 520 },
      form: { display: 'grid', gap: 6, borderTop: BORDER, paddingTop: 6, marginTop: 2 },
      label: { color: 'color-mix(in srgb, CanvasText 65%, transparent)', minWidth: 76 },
      check: { display: 'flex', gap: 4, alignItems: 'center', cursor: 'pointer' },
    }

    let clientCtx = null
    let cachedCommands = null
    const resolveCommands = () => {
      try {
        const remote = clientCtx && clientCtx.get('remote')
        if (remote && remote.commands) return remote.commands
      } catch { /* 用缓存 */ }
      return cachedCommands
    }
    const unwrap = (x) => {
      if (!x || typeof x !== 'object') return x
      if ('value' in x) return unwrap(x.value)
      return x
    }
    const normalize = (out) => {
      if (out == null) return { ok: false, text: '' }
      if (typeof out === 'string') return { ok: true, text: out }
      // 命令通道回的是 {commandId, result:{kind,text}}；rejection 是 kind=error
      if (out.result && typeof out.result === 'object') {
        const text = typeof out.result.text === 'string' ? out.result.text : JSON.stringify(out.result)
        return { ok: out.result.kind !== 'error', text }
      }
      if (typeof out.text === 'string') return { ok: out.kind !== 'error', text: out.text }
      return { ok: true, text: JSON.stringify(out) }
    }
    const sessionIdOf = (p) => {
      const c = [p && p.sessionId, p && p.session && p.session.id, p && p.session && p.session.sessionId, p && p.id]
      for (const x of c) if (typeof x === 'string' && x) return x
      return ''
    }
    const runCommand = async (p, line) => {
      const svc = resolveCommands()
      const exec = svc && typeof svc.execute === 'function' ? svc.execute.bind(svc) : null
      if (!exec) return { ok: false, text: '命令通道未通' }
      const sid = sessionIdOf(p)
      const attempts = [
        ...(sid ? [() => exec(sid, line, [], new AbortController().signal)] : []),
        ...(sid ? [() => exec(sid, line, [])] : []),
        () => exec(line, []),
      ]
      const withTimeout = (promise, ms) => Promise.race([
        promise,
        new Promise((res) => setTimeout(() => res({ __timeout: true }), ms)),
      ])
      let lastErr = ''
      for (const attempt of attempts) {
        try {
          const raw = await withTimeout(attempt(), 8000)
          if (raw && raw.__timeout) { lastErr = '没等到回执（可能插件在重载）'; continue }
          const out = normalize(unwrap(raw))
          if (!out.text) continue
          return out
        } catch (e) { lastErr = String((e && e.message) || e) }
      }
      return { ok: false, text: lastErr || '命令没被接受' }
    }

    const kindsOf = (k) => (Array.isArray(k) ? k : String(k || '').split('+')).filter((x) => x === 'cos' || x === 'folder')
    const targetOf = (s) => {
      const sync = s.sync || {}
      const kinds = kindsOf(sync.kind)
      const parts = []
      if (kinds.includes('cos') && sync.bucket) parts.push(`COS ${sync.bucket}`)
      if (kinds.includes('folder') && sync.folder) parts.push(`导出 ${sync.folder}`)
      if (sync.mirror) parts.push(`mirror ${sync.mirror}`)
      return parts.join(' · ') || '未配同步，只跑本地'
    }

    function Row(props) {
      return h('label', { style: S.row },
        h('span', { style: S.label }, props.label),
        props.children || h('input', {
          style: INPUT, value: props.value ?? '',
          placeholder: props.placeholder || '',
          onChange: (e) => props.onChange(e.target.value),
        }),
      )
    }

    function StatusBar(props) {
      const [open, setOpen] = useState(() => {
        try { return localStorage.getItem('xiaoyu:open') === '1' } catch { return false }
      })
      const [form, setForm] = useState(null)
      const [msg, setMsg] = useState('')
      // 重载会重建组件：展开状态和提示都从 localStorage 读回来
      useEffect(() => {
        try { localStorage.setItem('xiaoyu:open', open ? '1' : '0') } catch { /* 忽略 */ }
      }, [open])
      useEffect(() => {
        try {
          const t = Number(localStorage.getItem('xiaoyu:last-save') || 0)
          if (t && Date.now() - t < 120000) setMsg('配置已保存')
        } catch { /* 忽略 */ }
      }, [])
      const s = (typeof window !== 'undefined' && window.__WAKE_STATUS__) || {}
      const sync = s.sync || {}
      const recent = Array.isArray(s.recent) ? s.recent.slice(0, 5) : []

      const openForm = async () => {
        setMsg('')
        let cfg = null
        try {
          const r = await runCommand(props, '/xiaoyu-config ' + JSON.stringify({ action: 'get' }))
          const parsed = JSON.parse(r.text)
          if (r.ok && parsed && parsed.config) cfg = parsed.config
        } catch { /* 拿不到就用状态 */ }
        const raw = (cfg && cfg.sync) || s.syncRaw || {}
        const kinds = kindsOf(raw.kind || (cfg ? 'cos' : sync.kind))
        const saved = cfg && Array.isArray(cfg.saveKeywords) ? cfg.saveKeywords : (s.saveKeywords || [])
        const loaded = cfg && Array.isArray(cfg.loadKeywords) ? cfg.loadKeywords : (s.loadKeywords || [])
        setForm({
          kinds,
          none: kinds.length === 0,
          bucket: raw.bucket || '',
          region: raw.region || '',
          prefix: raw.prefix || 'xiaoyu/mem-v4/',
          secretIdRef: raw.secretIdRef || 'DSH_COS_SECRET_ID',
          secretKeyRef: raw.secretKeyRef || 'DSH_COS_SECRET_KEY',
          folder: raw.folder || '',
          mirror: raw.mirror || '',
          flowRetainDays: String((cfg && cfg.flowRetainDays) ?? s.flowRetainDays ?? 14),
          cloudRetainDays: String((cfg && cfg.cloudRetainDays) ?? s.cloudRetainDays ?? 90),
          card: cfg && cfg.card !== undefined ? cfg.card !== false : s.card !== false,
          saveKeywords: saved.join('，'),
          loadKeywords: loaded.join('，'),
        })
      }
      const set = (k, v) => setForm((f) => ({ ...f, [k]: v }))
      const toggleKind = (name) => setForm((f) => {
        const has = f.kinds.includes(name)
        const kinds = has ? f.kinds.filter((x) => x !== name) : [...f.kinds, name]
        return { ...f, kinds, none: kinds.length === 0 }
      })
      const toggleNone = () => setForm((f) => (f.none
        ? { ...f, none: false, kinds: ['cos'] }
        : { ...f, none: true, kinds: [] }))
      const splitWords = (v) => String(v || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean)
      const save = async () => {
        if (!form) return
        if (form.none !== (form.kinds.length === 0)) {
          setMsg('同步方式和勾选对不上，再点一下')
          return
        }
        setMsg('已提交，等插件重载…')
        try { localStorage.setItem('xiaoyu:last-save', String(Date.now())) } catch { /* 忽略 */ }
        const patch = {
          sync: {
            kind: form.none ? 'none' : form.kinds,
            bucket: form.bucket,
            region: form.region,
            prefix: form.prefix,
            secretIdRef: form.secretIdRef,
            secretKeyRef: form.secretKeyRef,
            folder: form.folder,
            mirror: form.mirror,
          },
          flowRetainDays: Number(form.flowRetainDays) || 14,
          cloudRetainDays: Number(form.cloudRetainDays) || 90,
          card: Boolean(form.card),
          saveKeywords: splitWords(form.saveKeywords),
          loadKeywords: splitWords(form.loadKeywords),
        }
        const r = await runCommand(props, '/xiaoyu-config ' + JSON.stringify({ action: 'set', patch }))
        let parsed = null
        try { parsed = JSON.parse(r.text) } catch { /* 不是 JSON */ }
        if (r.ok && parsed && parsed.ok) { setMsg('已保存，插件会重载一下'); setForm(null) }
        else if (String(r.text || '').includes('没等到回执')) setMsg('已提交；重载后看「上次保存」时间')
        else setMsg('没存上：' + ((parsed && parsed.error) || r.text || '未知'))
      }

      const cosOn = form && form.kinds.includes('cos')
      const folderOn = form && form.kinds.includes('folder')

      return h('div', { style: S.wrap },
        h('div', { style: S.bar, onClick: () => setOpen(!open), title: '记忆状态，点开看' },
          h('span', { style: S.dot(s.ok !== false) }),
          h('span', null, `记忆 ${s.items ?? 0} · 锚点 ${s.anchors ?? 0} · ${targetOf(s)}`),
          msg ? h('span', { style: { color: msg.startsWith('没') ? '#d9534f' : '#4cc38a' } }, msg) : null,
          h('span', { style: S.muted }, open ? '收起' : '展开'),
        ),
        open ? h('div', { style: S.panel },
          h('div', { style: S.row },
            h('span', null, `事件 ${s.events ?? 0}`),
            h('span', { style: S.muted }, `高显著 ${s.high ?? 0}`),
            h('span', { style: S.muted }, `设备 ${s.device || '?'}`),
            h('span', { style: S.muted }, `v${s.version || '?'}`),
          ),
          h('div', { style: S.row },
            h('span', { style: S.muted }, '同步'),
            h('span', null, targetOf(s)),
            s.lastSaved ? h('span', { style: S.muted }, `上次保存 ${s.lastSaved}`) : null,
            s.lastSync ? h('span', { style: S.muted }, `上次 ${s.lastSync}`) : null,
            s.lastError ? h('span', { style: { color: '#d9534f' } }, `错误 ${s.lastError}`) : null,
            h('button', { style: BTN, onClick: (e) => { e.stopPropagation(); openForm() } }, '改配置'),
          ),
          form ? h('div', { style: S.form },
            h('div', { style: S.row },
              h('span', { style: S.label }, '同步方式'),
              h('label', { style: { ...S.check, opacity: form.none ? 0.45 : 1 } },
                h('input', { type: 'checkbox', checked: cosOn, disabled: form.none, onChange: () => toggleKind('cos') }), 'COS'),
              h('label', { style: { ...S.check, opacity: form.none ? 0.45 : 1 } },
                h('input', { type: 'checkbox', checked: folderOn, disabled: form.none, onChange: () => toggleKind('folder') }), '导出目录'),
              h('label', { style: S.check },
                h('input', { type: 'checkbox', checked: form.none, onChange: toggleNone }), '都不用'),
            ),
            cosOn ? h(Row, { label: '桶', value: form.bucket, placeholder: 'COS 桶名', onChange: (v) => set('bucket', v) }) : null,
            cosOn ? h(Row, { label: '区域', value: form.region, placeholder: 'ap-chongqing', onChange: (v) => set('region', v) }) : null,
            folderOn ? h(Row, { label: '导出目录', value: form.folder, placeholder: '主档和锚点导出到这里', onChange: (v) => set('folder', v) }) : null,
            h(Row, { label: '镜像目录', value: form.mirror, placeholder: '双向同步目录（可空）', onChange: (v) => set('mirror', v) }),
            h('div', { style: S.row },
              h('span', { style: S.label }, '保留天数'),
              h('span', { style: S.muted }, '本机'),
              h('input', { style: { ...INPUT, flex: '0 0 64px' }, value: form.flowRetainDays, onChange: (e) => set('flowRetainDays', e.target.value) }),
              h('span', { style: S.muted }, '云端'),
              h('input', { style: { ...INPUT, flex: '0 0 64px' }, value: form.cloudRetainDays, onChange: (e) => set('cloudRetainDays', e.target.value) }),
              h('label', { style: S.check },
                h('input', { type: 'checkbox', checked: form.card, onChange: () => set('card', !form.card) }), '注入醒来卡'),
            ),
            h(Row, { label: '存档词', value: form.saveKeywords, placeholder: '记住，存档（留空则不用）', onChange: (v) => set('saveKeywords', v) }),
            h(Row, { label: '读档词', value: form.loadKeywords, placeholder: '读档，翻记忆（留空则不用）', onChange: (v) => set('loadKeywords', v) }),
            h('div', { style: S.row },
              h('button', { style: BTN, onClick: (e) => { e.stopPropagation(); save() } }, '保存'),
              h('button', { style: BTN, onClick: (e) => { e.stopPropagation(); setForm(null); setMsg('') } }, '取消'),
              msg ? h('span', { style: S.muted }, msg) : null,
            ),
          ) : null,
          recent.length ? h('div', null,
            h('div', { style: S.muted }, '最近锚点'),
            ...recent.map((r, i) => h('div', { key: i, style: S.item },
              h('span', { style: S.muted }, (r.when || '').slice(0, 10)),
              h('span', { style: S.title, title: r.title || '' }, r.title || '(无标题)'),
            )),
          ) : h('div', { style: S.muted }, '还没有锚点'),
          h('div', { style: { ...S.muted, marginTop: 2 } }, '密钥本身在 DSH credentials 里配；保存后插件会重载一次。'),
        ) : null,
      )
    }

    return {
      inject: ['slots', 'remote', 'remote.commands'],
      apply(ctx) {
        clientCtx = ctx
        try { cachedCommands = (ctx.get('remote') && ctx.get('remote').commands) || null } catch { cachedCommands = null }
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'xiaoyu-mem-v4', order: 5,
        }, StatusBar))
      },
    }
  },
})
