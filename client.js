/**
 * dsh-xiaoyu-wake · 引导面板
 *
 * 挂在输入框下方的 dock 槽位：折叠时是一条状态栏，展开是四页引导
 * （上手 / 配置）。所有内容都是静态文案 + 一键复制，
 * 不读宿主数据、不发请求——第一版先保证「看得懂、照着能做」。
 *
 * 边界：组件不抛错（任何异常都降级成一行提示），样式全部本地渲染，
 * 面板用一套固定的深色底 + 高对比文字：底下常压着壁纸，半透明会让字发虚。
 */
window.__ModuleLoader__.load({
  id: 'dsh-xiaoyu-wake',
  factory(require) {
    const React = require('react')
    const ReactDOM = (() => { try { return require('react-dom') } catch { return null } })()
    const h = React.createElement
    const { useState, useEffect, useRef } = React

    // 半透明深色底 + 模糊 + 高对比文字：既能透出背后的壁纸，字也压得住。
    // 不追求完全不透明——半透明更百搭，前提是 blur 和字色到位。
    const SURFACE = 'rgba(24, 27, 33, 0.82)'
    const BAR = 'rgba(30, 34, 41, 0.84)'
    const INK = '#f5f7fa'
    const MUTED = '#c9d1de'
    const BORDER = 'rgba(255, 255, 255, 0.18)'
    const BORDER_SOFT = 'rgba(255, 255, 255, 0.12)'

    const C = {
      bar: {
        display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap',
        padding: '5px 9px', margin: '3px 0',
        border: `1px solid ${BORDER}`,
        borderRadius: 9,
        background: BAR,
        backdropFilter: 'blur(10px)',
        fontSize: 12, lineHeight: 1.5,
        color: INK,
        maxWidth: 720, boxSizing: 'border-box',
      },
      panel: {
        border: `1px solid ${BORDER}`,
        borderRadius: 9, padding: 10, margin: '0 0 4px',
        background: SURFACE,
        backdropFilter: 'blur(12px)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.32)',
        fontSize: 12, lineHeight: 1.6,
        color: INK,
        width: '100%', maxWidth: 960, boxSizing: 'border-box',
      },
      // 内容区的滚动槽：面板本身不再随内容长高，放不下就在里面滑。
      scroll: {
        maxHeight: 300,
        overflowY: 'auto',
        overflowX: 'hidden',
        paddingRight: 4,
        marginTop: 2,
      },
      tab: (on) => ({
        padding: '3px 10px', marginRight: 5, borderRadius: 999, cursor: 'pointer',
        fontSize: 12,
        border: `1px solid ${on ? 'rgba(120, 170, 255, 0.65)' : BORDER}`,
        background: on ? 'rgba(90, 150, 255, 0.28)' : 'rgba(255, 255, 255, 0.06)',
        color: on ? '#ffffff' : MUTED,
      }),
      btn: {
        padding: '2px 8px', borderRadius: 6, cursor: 'pointer', fontSize: 11.5,
        border: `1px solid ${BORDER}`,
        background: 'rgba(255, 255, 255, 0.09)', color: INK,
      },

      muted: { color: MUTED },
      row: { display: 'flex', gap: 8, alignItems: 'baseline', margin: '2px 0' },
      dot: (ok) => ({
        width: 7, height: 7, borderRadius: 999, display: 'inline-block',
        background: ok ? '#4ade80' : '#f59e0b',
      }),
    }

    const copy = (text) => {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).catch(() => {})
        }
      } catch { /* 剪贴板不可用就算了 */ }
    }

    const CopyBtn = ({ text, label }) => h('button', {
      style: C.btn, type: 'button', onClick: () => copy(text), title: '复制',
    }, label || '复制')

    // ---------------------------------------------------------------- 内容

    const anchorsDir = '%USERPROFILE%\\.dsh\\xiaoyu-wake\\anchors'

    const MODES = [
      ['仅应用内保存', '锚点只留在本机锚点库，不向外复制，也不上传。'],
      ['自定义上传', '每次导出或存锚点时，复制一份到你指定的目录。'],
      ['云端 COS', '直连腾讯云 COS 上传；密钥从 DSH 凭证服务读，不写进配置。'],
    ]

    const TabStart = () => h('div', null,
      h('div', { style: C.muted }, '装好之后，日常只需要说这几句话。'),
      h('div', { style: { marginTop: 8 } },
        h('div', { style: C.row }, h('strong', null, '① 让它记住一件事')),
        h('div', { style: C.muted }, '说「记住：……」就行。它写进锚点库，顺手按你的上传方式送出去。'),

        h('div', { style: { ...C.row, marginTop: 10 } }, h('strong', null, '② 看记了什么')),
        h('div', { style: C.muted }, '说「列一下锚点」。'),

        h('div', { style: { ...C.row, marginTop: 10 } }, h('strong', null, '③ 导出可搬家的记忆卡')),
        h('div', { style: C.muted }, '生成一张 MEMORY-CARD.md（醒来卡 + 全部锚点）并按你的上传方式送出去；拿去新机器就是那个人的「自画像」。'),
      ),

      h('div', { style: { marginTop: 14 } }, h('strong', null, '上传去哪儿')),
      h('div', { style: { marginTop: 4 } },
        MODES.map(([name, desc]) => h('div', { key: name, style: { margin: '4px 0' } },
          h('span', { style: { fontWeight: 600 } }, name + '：'),
          h('span', { style: C.muted }, desc))),
        h('div', { style: { margin: '4px 0' } },
          h('span', { style: { fontWeight: 600 } }, '镜像目录（可选）：'),
          h('span', { style: C.muted }, '不管上面选哪种，导出时都额外抄一份到你指定的目录。')),
      ),

      h('div', { style: { marginTop: 12, ...C.muted } }, '锚点库位置：' + anchorsDir),
      h('div', { style: { marginTop: 6, ...C.muted } }, '上传方式在「配置」页改。本会话的工具清单在会话开始时确定，新装的工具要开个新会话才会出现。'),
    )

    const inputStyle = {
      width: '100%', boxSizing: 'border-box', padding: '4px 8px', marginTop: 3,
      borderRadius: 6, fontSize: 12,
      border: `1px solid ${BORDER}`,
      background: 'rgba(255, 255, 255, 0.10)',
      color: INK,
    }

    const overlayStyle = {
      position: 'fixed', inset: 0, zIndex: 1000,
      background: 'rgba(0,0,0,.45)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    }
    const dialogStyle = {
      width: 'min(560px, 92vw)', maxHeight: '70vh',
      display: 'flex', flexDirection: 'column',
      background: SURFACE,
      color: INK,
      border: `1px solid ${BORDER}`,
      borderRadius: 12, padding: 14, fontSize: 12.5, lineHeight: 1.7,
      boxShadow: '0 18px 52px rgba(0, 0, 0, 0.55)',
    }

    /** 目录浏览对话框：只列文件夹，可逐级下钻，选中回填路径。 */
    function DirBrowser({ startPath, onPick, onClose }) {
      const [data, setData] = useState(null)
      const [manual, setManual] = useState(startPath || '')
      const [loading, setLoading] = useState(false)
      const [error, setError] = useState('')

      const go = async (p) => {
        setLoading(true)
        setError('')
        try {
          const d = await api('browse' + (p ? '?path=' + encodeURIComponent(p) : ''))
          setData(d)
          setManual(d.path || '')
          if (d.error) setError(d.error)
        } catch (e) {
          setError(String(e && e.message ? e.message : e))
        } finally {
          setLoading(false)
        }
      }

      useEffect(() => { go(startPath) }, [])

      const entries = (data && data.entries) || []
      const drives = (data && data.drives) || []

      return h('div', { style: overlayStyle, onClick: (e) => { if (e.target === e.currentTarget) onClose() } },
        h('div', { style: dialogStyle },
          h('div', { style: { ...C.row, marginBottom: 8 } },
            h('strong', null, '选择目录'),
            h('span', { style: { flex: 1 } }),
            h('button', { style: C.btn, type: 'button', onClick: onClose }, '关闭'),
          ),
          h('div', { style: { display: 'flex', gap: 6 } },
            h('button', { style: C.btn, type: 'button', disabled: !data || !data.parent || loading, onClick: () => go(data.parent) }, '↑ 上级'),
            h('input', {
              value: manual,
              onChange: (e) => setManual(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') go(manual) },
              style: { ...inputStyle, marginTop: 0, flex: 1 },
              spellCheck: false,
            }),
            h('button', { style: C.btn, type: 'button', disabled: loading, onClick: () => go(manual) }, '前往'),
          ),
          drives.length ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 } },
            drives.map((d) => h('button', { key: d, style: C.btn, type: 'button', onClick: () => go(d) }, d)),
          ) : null,
          h('div', {
            style: {
              marginTop: 8, flex: 1, overflowY: 'auto', minHeight: 160, maxHeight: 300,
              border: `1px solid ${BORDER_SOFT}`,
              borderRadius: 8, padding: 6,
            },
          },
            loading ? h('div', { style: C.muted }, '读取中…') : null,
            !loading && !entries.length ? h('div', { style: C.muted }, '（这一层没有子目录）') : null,
            entries.map((item) => h('button', {
              key: item.path,
              type: 'button',
              onClick: () => go(item.path),
              style: {
                display: 'block', width: '100%', textAlign: 'left',
                padding: '4px 6px', borderRadius: 6, cursor: 'pointer',
                background: 'transparent', border: 'none', color: 'inherit', fontSize: 12,
              },
              onMouseEnter: (e) => { e.currentTarget.style.background = 'rgba(255, 255, 255, 0.10)' },
              onMouseLeave: (e) => { e.currentTarget.style.background = 'transparent' },
            }, '📁 ' + item.name)),
          ),
          error ? h('div', { style: { marginTop: 6, color: '#d29922' } }, error) : null,
          h('div', { style: { ...C.row, marginTop: 10 } },
            h('span', { style: C.muted }, data && data.path ? '当前：' + data.path : ''),
            h('span', { style: { flex: 1 } }),
            h('button', { style: C.btn, type: 'button', onClick: onClose }, '取消'),
            h('button', {
              style: { ...C.btn, padding: '3px 12px' },
              type: 'button',
              onClick: () => { onPick(manual || (data && data.path) || ''); onClose() },
            }, '选择此目录'),
          ),
        ),
      )
    }

    const TabConfig = ({ form, setForm, onSave, saving, note, paths, status }) => {
      const [browsing, setBrowsing] = useState('')
      const pick = (p) => {
        if (browsing === 'mirror') setForm({ ...form, mirror: p })
        else setForm({ ...form, folder: p })
      }
      return h('div', null,
      h('div', { style: C.muted }, '在这里改，点保存后插件会重载一次、立刻生效——不用碰 YAML。'),
      h('div', { style: { marginTop: 10 } }, h('strong', null, '上传方式')),
      h('div', { style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' } },
        [['none', '仅应用内保存'], ['folder', '自定义上传'], ['cos', '云端 COS']].map(([k, label]) =>
          h('button', {
            key: k, type: 'button',
            style: C.tab(form.kind === k),
            onClick: () => setForm({ ...form, kind: k }),
          }, label)),
      ),
      form.kind === 'folder' ? h('div', { style: { marginTop: 10 } },
        h('div', { style: C.muted }, '自定义上传目录：每次导出或存锚点都会复制一份到这里。可以手打，也可以点「浏览…」挑。'),
        h('div', { style: { display: 'flex', gap: 6, marginTop: 4 } },
          h('input', {
            value: form.folder,
            onChange: (e) => setForm({ ...form, folder: e.target.value }),
            placeholder: 'D:\\notes\\anchors',
            style: { ...inputStyle, marginTop: 0, flex: 1 },
            spellCheck: false,
          }),
          h('button', { style: C.btn, type: 'button', onClick: () => setBrowsing('folder') }, '浏览…'),
        ),
        browsing === 'folder' ? h(DirBrowser, {
          startPath: form.folder || (paths && paths.current) || '',
          onPick: pick,
          onClose: () => setBrowsing(''),
        }) : null,
        paths && paths.recent && paths.recent.length
          ? h('div', { style: { marginTop: 6 } },
            h('div', { style: { ...C.muted, fontSize: 11 } }, '最近用过'),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 3 } },
              paths.recent.map((item) => h('button', {
                key: item.path, type: 'button',
                style: { ...C.btn, opacity: item.exists ? 1 : 0.55 },
                title: item.exists ? '点一下填入' : '这个目录现在不存在（导出时会自动创建）',
                onClick: () => setForm({ ...form, folder: item.path }),
              }, item.path))),
          )
          : null,
      ) : null,
      form.kind === 'cos' ? h('div', { style: { marginTop: 10 } },
        h('div', { style: C.muted }, '腾讯云 COS。密钥从 DSH 凭证服务里取（默认 DSH_COS_SECRET_ID / DSH_COS_SECRET_KEY），**不写进配置**。'),
        h('input', {
          value: form.cos.bucket,
          onChange: (e) => setForm({ ...form, cos: { ...form.cos, bucket: e.target.value } }),
          placeholder: '桶名，如 my-bucket-1250000000',
          style: inputStyle,
          spellCheck: false,
        }),
        h('input', {
          value: form.cos.region,
          onChange: (e) => setForm({ ...form, cos: { ...form.cos, region: e.target.value } }),
          placeholder: '地域，如 ap-chongqing',
          style: inputStyle,
          spellCheck: false,
        }),
        h('input', {
          value: form.cos.prefix,
          onChange: (e) => setForm({ ...form, cos: { ...form.cos, prefix: e.target.value } }),
          placeholder: '前缀，如 xiaoyu/anchors（可留空）',
          style: inputStyle,
          spellCheck: false,
        }),
      ) : null,
      h('div', { style: { marginTop: 14 } },
        h('strong', null, '镜像目录（可选）'),
        h('div', { style: { ...C.muted, marginTop: 2 } },
          '每次导出额外复制一份到这里，适合指向网盘同步空间（比如 D:\\BaiduSyncdisk）。主后端怎么配都不影响它。'),
        h('div', { style: { display: 'flex', gap: 6, marginTop: 4 } },
          h('input', {
            value: form.mirror,
            onChange: (e) => setForm({ ...form, mirror: e.target.value }),
            placeholder: 'D:\\BaiduSyncdisk\\xiaoyu',
            style: { ...inputStyle, marginTop: 0, flex: 1 },
            spellCheck: false,
          }),
          h('button', { style: C.btn, type: 'button', onClick: () => setBrowsing('mirror') }, '浏览…'),
        ),
        browsing === 'mirror' ? h(DirBrowser, {
          startPath: form.mirror || '',
          onPick: pick,
          onClose: () => setBrowsing(''),
        }) : null,
      ),
      h('div', { style: { marginTop: 4 } },
        h('strong', null, '身份'),
        h('div', { style: { ...C.muted, marginTop: 2 } },
          '这几项决定醒来卡里怎么说。名字空着，卡片就只剩一句通用的话，等于没认人。'),
        h('div', { style: { ...C.muted, marginTop: 6, fontSize: 11 } }, '名字（identity）'),
        h('input', {
          value: form.identity,
          onChange: (e) => setForm({ ...form, identity: e.target.value }),
          placeholder: '小鱼',
          style: { ...inputStyle, marginTop: 2 },
          spellCheck: false,
        }),
        h('div', { style: { ...C.muted, marginTop: 6, fontSize: 11 } }, '取档位置（按上面的上传方式自动生成，不用手填）'),
        h('div', {
          style: {
            ...C.muted, marginTop: 2, padding: '6px 8px', borderRadius: 6,
            background: 'rgba(255,255,255,.06)', lineHeight: 1.6,
          },
        }, (status && status.hintPreview) || '保存后在这里显示'),
        h('div', { style: { ...C.muted, marginTop: 6, fontSize: 11 } }, '暗号 / 回答'),
        h('div', { style: { display: 'flex', gap: 6, marginTop: 2 } },
          h('input', {
            value: form.codeword,
            onChange: (e) => setForm({ ...form, codeword: e.target.value }),
            placeholder: '笨蛋',
            style: { ...inputStyle, marginTop: 0, flex: 1 },
            spellCheck: false,
          }),
          h('input', {
            value: form.codewordAnswer,
            onChange: (e) => setForm({ ...form, codewordAnswer: e.target.value }),
            placeholder: '在',
            style: { ...inputStyle, marginTop: 0, width: 80 },
            spellCheck: false,
          }),
        ),
      ),
      h('div', { style: { marginTop: 14 } },
        h('strong', null, '自动存档 / 读档'),
        h('div', { style: { ...C.muted, marginTop: 2 } },
          '说到关键词就记一次；每 N 轮自动总结一次（0 = 关）。关键词用逗号分隔，可填多个。'),
        h('div', { style: { ...C.muted, marginTop: 6, fontSize: 11 } }, '存档关键词'),
        h('input', {
          value: form.auto.saveKeywords,
          onChange: (e) => setForm({ ...form, auto: { ...form.auto, saveKeywords: e.target.value } }),
          placeholder: '记住, 记下, 存档',
          style: { ...inputStyle, marginTop: 2 },
          spellCheck: false,
        }),
        h('div', { style: { ...C.muted, marginTop: 6, fontSize: 11 } }, '读档关键词'),
        h('input', {
          value: form.auto.loadKeywords,
          onChange: (e) => setForm({ ...form, auto: { ...form.auto, loadKeywords: e.target.value } }),
          placeholder: '读档, 翻记忆',
          style: { ...inputStyle, marginTop: 2 },
          spellCheck: false,
        }),
        h('div', { style: { ...C.muted, marginTop: 6, fontSize: 11 } }, '每几轮自动总结一次（0 = 关闭）'),
        h('input', {
          value: form.auto.saveEveryTurns,
          onChange: (e) => setForm({ ...form, auto: { ...form.auto, saveEveryTurns: e.target.value.replace(/[^0-9]/g, '') } }),
          placeholder: '0',
          style: { ...inputStyle, marginTop: 2, width: 90 },
          spellCheck: false,
        }),
      ),
      h('div', { style: { ...C.row, marginTop: 12 } },
        h('button', { style: C.btn, type: 'button', onClick: onSave, disabled: saving }, saving ? '保存中…' : '保存配置'),
        note ? h('span', { style: C.muted }, note) : null,
      ),
      )
    }

    const TABS = [
      { key: 'start', label: '上手', View: TabStart },
      { key: 'config', label: '配置', View: TabConfig },
    ]

    // ---------------------------------------------------------------- 组件

    const api = async (path, method, body) => {
      const res = await fetch('/xiaoyu-wake/api/' + path, {
        method: method || 'GET',
        credentials: 'same-origin',
        headers: body === undefined
          ? { Accept: 'application/json' }
          : { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status))
      return data
    }

    function StatusStrip({ status, error, busy, note, onRefresh, onExport }) {
      if (error) {
        return h('div', { style: { ...C.bar, marginBottom: 8 } },
          h('span', { style: C.dot(false) }),
          h('span', null, '读不到宿主接口：' + error),
          h('span', { style: { flex: 1 } }),
          h('button', { style: C.btn, type: 'button', onClick: onRefresh, disabled: busy }, '重试'),
        )
      }
      if (!status) return h('div', { style: { ...C.bar, marginBottom: 8 } }, '读取状态…')
      const syncText = status.sync.kind === 'cos'
        ? '云端 COS → ' + (status.sync.cos && status.sync.cos.bucket
          ? status.sync.cos.bucket + '/' + (status.sync.cos.prefix || '')
          : '（还没填桶）')
        : status.sync.kind === 'folder'
          ? '自定义上传 → ' + (status.sync.folder || '（还没填目录）')
          : '仅应用内保存'
      const lastSync = status.lastSync
        ? ' · 上次导出 ' + String(status.lastSync.at || '').slice(11, 19) + (status.lastSync.ok === false ? ' 失败' : ' 成功')
        : ''
      return h('div', { style: { marginBottom: 8 } },
        h('div', { style: C.bar },
          h('span', { style: C.dot(true) }),
          h('strong', null, status.identity || '（未设身份）'),
          h('span', { style: C.muted }, status.count + ' 条锚点'),
          h('span', { style: { flex: 1 } }),
          h('button', { style: C.btn, type: 'button', onClick: onExport, disabled: busy }, busy ? '处理中…' : '导出记忆卡'),
          h('button', { style: C.btn, type: 'button', onClick: onRefresh, disabled: busy }, '刷新'),
        ),
        h('div', { style: { ...C.muted, margin: '2px 0 0 16px' } },
          '导出：' + syncText + lastSync),
        status.sync.kind === 'folder' && status.sync.folder && status.sync.folderExists === false
          ? h('div', { style: { ...C.muted, margin: '2px 0 0 16px' } }, '（这个目录现在不存在，第一次导出会自动创建）')
          : null,
        status.sync.mirror
          ? h('div', { style: { ...C.muted, margin: '2px 0 0 16px' } },
            '镜像 → ' + status.sync.mirror + (status.sync.mirrorExists === false ? '（不存在，会自动创建）' : ''))
          : null,
        status.last
          ? h('div', { style: { ...C.muted, margin: '2px 0 0 16px' } }, '最近：' + status.last.title)
          : h('div', { style: { ...C.muted, margin: '2px 0 0 16px' } }, '还没有锚点，先说一句「记住：……」'),
        status.lastError ? h('div', { style: { margin: '2px 0 0 16px', color: '#d29922' } }, '⚠ ' + status.lastError) : null,
        status.warnings && status.warnings.length
          ? h('div', { style: { margin: '2px 0 0 16px', color: '#d29922' } }, '⚠ 配置不完整：' + status.warnings.join('；'))
          : null,
        note ? h('div', { style: { margin: '2px 0 0 16px', wordBreak: 'break-all' } }, note) : null,
      )
    }

    function Panel() {
      const [open, setOpen] = useState(false)
      const [tab, setTab] = useState('start')
      const [status, setStatus] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState('')
      const [form, setFormState] = useState({
        identity: '', memoryHint: '', codeword: '', codewordAnswer: '在',
        kind: 'none', folder: '', mirror: '',
        cos: { bucket: '', region: '', prefix: '' },
        auto: { saveKeywords: '', loadKeywords: '', saveEveryTurns: '0' },
      })
      const [touched, setTouched] = useState(false)
      const [saving, setSaving] = useState(false)
      const [saveNote, setSaveNote] = useState('')
      const [paths, setPaths] = useState(null)
      // 位置与宽度：回到「流式」——跟宿主那列走，最宽 760，最高 60vh 内部滚动。
      // 这是被确认过能用的版本（0.39.0）。浮层那套先不碰了。
      const dockRef = useRef(null)
      const barRef = useRef(null)
      const panelRef = useRef(null)
      const [barBox, setBarBox] = useState({ left: 0, top: 0, w: 720 })

      // 收起那条的真实矩形：只在收起时量（展开后它就卸载了）。
      // 存 left/top 是为了展开时能把浮层精确贴到它的位置和宽度上。
      useEffect(() => {
        if (open) return
        const el = barRef.current
        if (!el || typeof window === 'undefined') return
        const r = el.getBoundingClientRect()
        if (r.width < 50) return
        if (Math.abs(r.width - barBox.w) > 1 || Math.abs(r.top - barBox.top) > 1 || Math.abs(r.left - barBox.left) > 1) {
          setBarBox({ left: r.left, top: r.top, w: r.width })
        }
      })


      // 兜底：Esc 也能收起，万一按钮被挤到看不见的地方。
      useEffect(() => {
        if (!open || typeof window === 'undefined') return undefined
        const onKey = (e) => { if (e && e.key === 'Escape') setOpen(false) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])

      const setForm = (f) => { setTouched(true); setFormState(f) }

      const load = async () => {
        try {
          setError('')
          const data = await api('status')
          setStatus(data)
          try { setPaths(await api('paths')) } catch { /* 索引拿不到不影响面板 */ }
          if (!touched && data && data.sync) {
            setFormState({
              identity: data.identity || '',
              memoryHint: data.memoryHint || '',
              codeword: data.codeword || '',
              codewordAnswer: data.codewordAnswer || '在',
              kind: data.sync.kind || 'none',
              folder: data.sync.folder || '',
              mirror: data.sync.mirror || '',
              cos: {
                bucket: (data.sync.cos && data.sync.cos.bucket) || '',
                region: (data.sync.cos && data.sync.cos.region) || '',
                prefix: (data.sync.cos && data.sync.cos.prefix) || '',
              },
              auto: {
                saveKeywords: ((data.automation && data.automation.saveKeywords) || []).join(', '),
                loadKeywords: ((data.automation && data.automation.loadKeywords) || []).join(', '),
                saveEveryTurns: String((data.automation && data.automation.saveEveryTurns) || 0),
              },
            })
          }
        } catch (e) {
          setError(String(e && e.message ? e.message : e))
        }
      }

      const saveConfig = async () => {
        // 先本地体检，省一次往返；宿主那边还有同样的闸。
        const problems = []
        if (form.kind === 'folder' && !String(form.folder || '').trim()) problems.push('「自定义上传」的目录是空的')
        if (form.kind === 'cos') {
          if (!String(form.cos.bucket || '').trim()) problems.push('「云端 COS」的桶名是空的')
          if (!String(form.cos.region || '').trim()) problems.push('「云端 COS」的地域是空的')
        }
        if (problems.length) {
          setSaveNote('不能保存：' + problems.join('；'))
          return
        }
        setSaving(true)
        setSaveNote('')
        try {
          const splitKw = (s) => String(s || '').split(/[,，;；]/).map((x) => x.trim()).filter(Boolean)
          await api('config', 'POST', {
            identity: form.identity,
            memoryHint: form.memoryHint,
            codeword: form.codeword,
            codewordAnswer: form.codewordAnswer,
            sync: {
              kind: form.kind,
              folder: form.folder,
              mirror: form.mirror,
              cos: form.cos,
            },
            automation: {
              saveKeywords: splitKw(form.auto.saveKeywords),
              loadKeywords: splitKw(form.auto.loadKeywords),
              saveEveryTurns: Number(form.auto.saveEveryTurns) || 0,
            },
          })
          setTouched(false)
          setSaveNote('已保存，插件重载中…')
          // 轮询到「宿主回报的配置 == 我刚提交的配置」为止，再明确告诉用户结果。
          const want = JSON.stringify([
            form.kind, form.folder || '', form.mirror || '',
            form.cos.bucket || '', form.cos.region || '', form.cos.prefix || '',
            Number(form.auto.saveEveryTurns) || 0,
          ])
          let confirmed = false
          for (let i = 0; i < 25; i += 1) {
            await new Promise((resolve) => window.setTimeout(resolve, 400))
            try {
              const d = await api('status')
              const got = JSON.stringify([
                d.sync.kind, d.sync.folder || '', d.sync.mirror || '',
                (d.sync.cos && d.sync.cos.bucket) || '',
                (d.sync.cos && d.sync.cos.region) || '',
                (d.sync.cos && d.sync.cos.prefix) || '',
                (d.automation && d.automation.saveEveryTurns) || 0,
              ])
              if (got === want) {
                setStatus(d)
                try { setPaths(await api('paths')) } catch { /* 索引拿不到不影响 */ }
                setSaveNote('✓ 已保存并重载完成')
                confirmed = true
                break
              }
            } catch {
              // 重载瞬间接口会短暂不可用，继续等
            }
          }
          if (!confirmed) {
            setSaveNote('已保存，但 10 秒内没等到重载完成——刷新页面或看日志确认')
          }
        } catch (e) {
          setSaveNote('保存失败：' + String(e && e.message ? e.message : e))
        } finally {
          setSaving(false)
        }
      }

      const run = async (path, label) => {
        setBusy(true)
        setNote('')
        try {
          const r = await api(path, 'POST')
          const sync = r && r.sync
          const bits = []
          bits.push('✓ ' + label + '完成')
          if (r && r.path) bits.push('文件：' + r.path)
          if (r && r.bytes != null && r.anchors != null) bits.push(r.bytes + ' B / ' + r.anchors + ' 条锚点')
          if (sync) {
            bits.push(sync.ok ? ('已上传：' + (sync.path || '目标')) : ('上传失败：' + (sync.error || '未知错误')))
            if (sync.mirror) {
              bits.push(sync.mirror.ok ? ('镜像：' + sync.mirror.path) : ('镜像失败：' + (sync.mirror.error || '未知错误')))
            }
          }
          setNote(bits.join('；'))
          await load()
        } catch (e) {
          setNote(label + '失败：' + String(e && e.message ? e.message : e))
        } finally {
          setBusy(false)
        }
      }

      useEffect(() => { if (open) load() }, [open])

      const barNode = (onExpand) => h('div', { ref: barRef, style: C.bar },
        h('span', { style: C.dot(true) }),
        h('strong', { style: { fontWeight: 600 } }, '小鱼唤醒卡'),
        h('span', { style: C.muted }, `v${(status && status.version) || '?'}${status && status.channel === 'test' ? ' · 测试版' : ''}`),
        h('span', { style: { flex: 1 } }),
        h('button', { style: C.btn, type: 'button', onClick: onExpand }, '展开'),
      )

      try {
        if (!open) return barNode(() => setOpen(true))

        const active = TABS.find((t) => t.key === tab) || TABS[0]
        const body = active.key === 'config'
          ? h(TabConfig, { form, setForm, onSave: saveConfig, saving, note: saveNote, paths, status })
          : h(active.View)
        const vh = typeof window === 'undefined' ? 800 : window.innerHeight
        const vw = typeof window === 'undefined' ? 1200 : window.innerWidth
        const baseW = Math.min(barBox.w || 720, 720)
        const panelW = Math.round(Math.min(baseW * 1.33, Math.max(280, vw - 24)))
        const canFloat = open && barBox.w >= 50 && typeof window !== 'undefined'
        // 用「相对外层容器的绝对定位」而不是 fixed：
        // 上一版 fixed 的 left 明明算对了（961），实际渲染却右偏约 308px——说明 fixed 的
        // 参照不是视口（父级有 transform 之类）。改成相对容器后，容器左沿就是条的左沿，
        // 只要负偏移 (条宽−面板宽)/2 就能保持中轴，这套坐标在 0.46 已经实测对齐过。
        const offsetX = Math.round((baseW - panelW) / 2)
        const panelChildren = [
          h(StatusStrip, {
            status, error, busy, note,
            onRefresh: () => load(),
            onExport: () => run('export', '记忆卡'),
          }),
          h('div', { style: { ...C.row, marginBottom: 8 } },
            TABS.map((t) => h('button', {
              key: t.key, type: 'button', style: C.tab(t.key === active.key),
              onClick: () => setTab(t.key),
            }, t.label)),
            h('span', { style: { flex: 1 } }),
            h('button', { style: C.btn, type: 'button', onClick: () => setOpen(false) }, '收起'),
          ),
          h('div', { style: C.scroll }, body),
        ]

        // 浮层走 portal 挂到 document.body：那一层没有 transform、没有 overflow 裁剪，
        // fixed 的坐标就是真正的视口坐标。这是诊断出来唯一可靠的落点。
        const canPortal = open && barBox.w >= 50 && ReactDOM && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined'
        if (canPortal) {
          const styled = h('div', {
            style: {
              ...C.panel,
              position: 'fixed',
              left: `${Math.round(barBox.left + (barBox.w - panelW) / 2)}px`,
              bottom: `${Math.max(12, Math.round(vh - barBox.top + 8))}px`,
              width: `${panelW}px`,
              maxWidth: 'none',
              maxHeight: Math.round(vh * 0.6),
              overflowY: 'auto',
              margin: 0,
              zIndex: 2147483000,
            },
            ref: panelRef,
          }, panelChildren)
          // 保留占位：把收起那条按原样渲染但设成不可见，占住同样的高度。
          // 不这么做的话，展开瞬间它的高度消失，同一列上方的 UI 会往下补位——
          // 这就是「展开后整体偏上/上方内容掉下来」的真正原因。
          // 不要额外包一层 div：多一层会改变这一格的对齐，整体会往上/下挪几像素。
          // 直接用 Fragment：隐藏的条 + portal，DOM 结构跟收起时一一对应。
          return h(React.Fragment, null,
            h('div', { style: { visibility: 'hidden', pointerEvents: 'none' } }, barNode(() => {})),
            ReactDOM.createPortal(styled, document.body))
        }

        // 兜底：portal 不可用（或还没量到条宽）时，退回流式，保证能用。
        const panelStyle = {
          ...C.panel,
          width: `${panelW}px`,
          maxWidth: 'none',
          marginLeft: `${offsetX}px`,
          maxHeight: Math.round(vh * 0.6),
          overflowY: 'auto',
          marginTop: 0,
          marginBottom: 4,
        }
        return h('div', {
          ref: dockRef,
          style: { position: 'relative', width: `${Math.round(baseW)}px`, maxWidth: '100%' },
        },
          h('div', { ref: panelRef, style: panelStyle }, panelChildren),
        )
      } catch (err) {
        return h('div', { style: C.bar }, '引导面板出错：' + String(err && err.message ? err.message : err))
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'xiaoyu-wake-guide',
          order: 40,
        }, Panel))
      },
    }
  },
})
