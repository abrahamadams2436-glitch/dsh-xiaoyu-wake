/**
 * dsh-xiaoyu-wake · 引导面板
 *
 * 挂在输入框下方的 dock 槽位：折叠是状态栏，展开是两页（上手 / 配置）。
 * 状态数据由宿主内联进本文件（见 index.js 的 inlineStatusIntoClient），
 * 保存配置走命令通道（/xiaoyu-config）——这个构建里插件没有自己的 HTTP 路由。
 *
 * 边界：组件不抛错（任何异常都降级成一行提示），样式全部本地渲染，
 * 面板用一套固定的深色底 + 高对比文字：底下常压着壁纸，半透明会让字发虚。
 */
/*WAKE_STATUS_START*/window.__WAKE_STATUS__ = {"ok":true,"version":"0.0.11","channel":"release","channelLabel":"正式版","identity":"客户","hintPreview":"本机锚点库（没配云端，换设备带不走）","archiveLocal":"C:\\Users\\11258\\AppData\\Local\\Temp\\real-upgrade-16216\\data\\MEMORY.md","anchorsDir":"C:\\Users\\11258\\AppData\\Local\\Temp\\real-upgrade-16216\\data\\anchors","count":5,"last":{"file":"2026-11-01T00-00-00-000Z-同内核旧锚点A.md","title":"同内核旧锚点A","mtime":"2026-11-28T20:43:08.788Z"},"lastRead":null,"cloudCheck":null,"conflicts":0,"sync":{"kind":"none","folder":"","folderExists":null,"mirror":"","mirrorExists":null,"cos":{"bucket":"","region":"","prefix":""}},"lastSync":null,"lastError":null,"autoSessions":0,"warnings":[],"automation":{"saveKeywords":["记住","记下","存档"],"loadKeywords":["读档","翻记忆","读记忆","读全文"],"saveEveryTurns":0,"rawPool":{"enabled":true,"intervalMinutes":2,"keepDays":7}},"generatedAt":"2026-11-28T20:43:08.807Z"};/*WAKE_STATUS_END*/
// 这个文件是普通脚本（不是 ES module），所以拿不到 import.meta；
// 但执行到这里时 document.currentScript 正指向我们自己那个 <script>，
// 由它的地址推出同级 status.json 的位置——宿主本来就有一条插件静态路由在服务这些文件。
try {
  window.__WAKE_SELF_SRC__ = (document.currentScript && document.currentScript.src) || ''
} catch {
  window.__WAKE_SELF_SRC__ = ''
}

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
      ['仅应用内保存', '只留在本机锚点库。'],
      ['自定义上传', '存锚点时复制一份到指定目录。'],
      ['云端 COS', '直连 COS，密钥从 DSH 凭证服务读。'],
    ]

    const TabStart = () => h('div', null,
      h('div', { style: { marginTop: 8 } },
        h('div', { style: C.row }, h('strong', null, '① 让它记住一件事')),
        h('div', { style: C.muted }, '说「记住：……」或让它存一条；写进锚点库，再按配置上传。'),

        h('div', { style: { ...C.row, marginTop: 10 } }, h('strong', null, '② 读回来')), 
        h('div', { style: C.muted }, '说「读档」或「列一下锚点」：会铺主档与最近几条锚点；装了别的记忆插件时，还会按你这句话去它那儿捞几条旧事（只读本机索引，不联网）。'),

        h('div', { style: { ...C.row, marginTop: 10 } }, h('strong', null, '③ 换机器带走')),
        h('div', { style: C.muted }, '记忆就在主档与锚点两处：主档用 anchor_cloud 读回，锚点用 pull 补齐。'),
      ),

      h('div', { style: { marginTop: 14 } }, h('strong', null, '上传去哪儿')),
      h('div', { style: { marginTop: 4 } },
        MODES.map(([name, desc]) => h('div', { key: name, style: { margin: '4px 0' } },
          h('span', { style: { fontWeight: 600 } }, name + '：'),
          h('span', { style: C.muted }, desc))),
        h('div', { style: { margin: '4px 0' } },
          h('span', { style: { fontWeight: 600 } }, '镜像目录（可选）：'),
          h('span', { style: C.muted }, '同步时额外抄一份到这里。')),
      ),

      h('div', { style: { marginTop: 12, ...C.muted } }, '锚点库位置：' + anchorsDir),
      h('div', { style: { marginTop: 6, ...C.muted } }, '上传方式，都在「配置」页改；新装的工具要新开会话才出现。'),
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
        h('div', { style: C.muted }, '每次同步或存锚点复制一份到这里。'),
        h('div', { style: { display: 'flex', gap: 6, marginTop: 4 } },
          h('input', {
            value: form.folder,
            onChange: (e) => setForm({ ...form, folder: e.target.value }),
            placeholder: '/home/you/notes/anchors',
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
                title: item.exists ? '点一下填入' : '这个目录现在不存在（同步时会自动创建）',
                onClick: () => setForm({ ...form, folder: item.path }),
              }, item.path))),
          )
          : null,
      ) : null,
      form.kind === 'cos' ? h('div', { style: { marginTop: 10 } },
        h('div', { style: C.muted }, '密钥从 DSH 凭证服务取，不写进配置。'),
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
        h('div', { style: { display: 'flex', gap: 6, marginTop: 4 } },
          h('input', {
            value: form.mirror,
            onChange: (e) => setForm({ ...form, mirror: e.target.value }),
            placeholder: '/home/you/Sync/xiaoyu',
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
          '名字空着，醒来卡就只剩一句通用的话。'),
        h('div', { style: { ...C.muted, marginTop: 6, fontSize: 11 } }, '名字（identity）'),
        h('input', {
          value: form.identity,
          onChange: (e) => setForm({ ...form, identity: e.target.value }),
          placeholder: '小鱼',
          style: { ...inputStyle, marginTop: 2 },
          spellCheck: false,
        }),
        h('div', { style: { ...C.muted, marginTop: 6, fontSize: 11 } }, '取档位置（自动生成）'),
        h('div', {
          style: {
            ...C.muted, marginTop: 2, padding: '6px 8px', borderRadius: 6,
            background: 'rgba(255,255,255,.06)', lineHeight: 1.6,
          },
        }, (status && status.hintPreview) || '保存后在这里显示'),
      ),
      h('div', { style: { marginTop: 14 } },
        h('strong', null, '自动存档 / 读档'),
        h('div', { style: { ...C.muted, marginTop: 2 } },
          '关键词触发记录；每 N 轮自动总结（0=关），多个用逗号分隔。'),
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
        h('div', { style: { ...C.muted, marginTop: 12 } }, '原文池（会话删了也能捞回原文，只存本机、不上云）'),
        h('label', { style: { ...C.row, marginTop: 4, gap: 6 } },
          h('input', {
            type: 'checkbox',
            checked: form.auto.rawEnabled !== false,
            onChange: (e) => setForm({ ...form, auto: { ...form.auto, rawEnabled: e.target.checked } }),
          }),
          h('span', { style: C.muted, fontSize: 12 }, '开启（关掉就没有兜底，只用存档时的采集）'),
        ),
        h('div', { style: { ...C.row, marginTop: 6, gap: 10 } },
          h('div', null,
            h('div', { style: { ...C.muted, fontSize: 11 } }, '间隔（分钟，1–60）'),
            h('input', {
              value: form.auto.rawInterval,
              onChange: (e) => setForm({ ...form, auto: { ...form.auto, rawInterval: e.target.value.replace(/[^0-9]/g, '') } }),
              placeholder: '2',
              style: { ...inputStyle, marginTop: 2, width: 70 },
              spellCheck: false,
            }),
          ),
          h('div', null,
            h('div', { style: { ...C.muted, fontSize: 11 } }, '保留（天，1–90）'),
            h('input', {
              value: form.auto.rawKeep,
              onChange: (e) => setForm({ ...form, auto: { ...form.auto, rawKeep: e.target.value.replace(/[^0-9]/g, '') } }),
              placeholder: '7',
              style: { ...inputStyle, marginTop: 2, width: 70 },
              spellCheck: false,
            }),
          ),
        ),
      ),
      h('div', { style: { ...C.row, marginTop: 12 } },
        h('button', { style: C.btn, type: 'button', onClick: onSave, disabled: saving }, saving ? '保存中…' : '保存配置'),
        h('span', { style: C.muted }, '保存后自动重载。'),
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
      // 第一顺位：宿主半边把状态内联进了本文件顶部（见 index.js 的 inlineStatusIntoClient）。
      // 这个构建没有给插件用的 HTTP 路由，插件脚本又是被打包拼成一个响应发出来的，
      // 所以「写在文件里」是唯一能让网页拿到宿主数据的通路。
      if ((method || 'GET') === 'GET' && path === 'status') {
        const inlined = typeof window !== 'undefined' ? window.__WAKE_STATUS__ : null
        if (inlined && inlined.ok) return inlined
      }
      if ((method || 'GET') === 'GET' && path === 'status') {
        const selfSrc = (typeof window !== 'undefined' && window.__WAKE_SELF_SRC__) || ''
        // 宿主怎么把插件静态文件映射成 URL，这里没法凭空知道；把几种可能的形态都试一遍，
        // 谁先成功用谁，全失败就照旧降级（不报错、不挡面板）。
        const candidates = []
        if (selfSrc) {
          candidates.push(selfSrc.replace(/client\.js[^/]*$/, 'status.json'))
          candidates.push(selfSrc.replace(/\/\?\?[^/]*$/, '/status.json'))
          candidates.push(selfSrc.replace(/\?\?[^/]*$/, 'status.json'))
          try { candidates.push(new URL('status.json', selfSrc).toString()) } catch { /* 地址不合法就算了 */ }
          const base = selfSrc.split('/').slice(0, -1).join('/')
          if (base) candidates.push(base + '/status.json')
        }
        candidates.push('dsh-app://app/plugins/dsh-xiaoyu-wake/status.json')
        candidates.push('/plugins/dsh-xiaoyu-wake/status.json')
        const tried = []
        for (const candidate of [...new Set(candidates.filter(Boolean))]) {
          tried.push(candidate)
          try {
            const res = await fetch(candidate + (candidate.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' })
            if (!res.ok) continue
            const data = await res.json()
            if (data && data.ok) {
              window.__WAKE_STATUS_URL__ = candidate
              return data
            }
          } catch {
            // 这个形态不通，试下一个
          }
        }
        // 全都不通就落回原来的接口，最后降级成引导文案；
        // 宿主把插件脚本拼成一个 /plugins/??a,b,c 的响应，插件目录里的其它文件不会被单独服务，
        // 所以这里注定取不到——保留循环只是万一将来宿主支持了，能自动用上。
      }
      // 第二顺位：走命令通道（这个构建里插件没有自己的 HTTP 路由，POST 一律 405）。
      // 只处理面板真正需要的三件事：列目录、读最近路径、保存配置。
      try {
        const viaCommand = async (payload) => {
          const r = await runCommand('/xiaoyu-config ' + JSON.stringify(payload))
          if (!r.ok) return { ok: false, error: r.text }
          try {
            return JSON.parse(r.text)
          } catch {
            return { ok: false, error: '命令返回不是 JSON：' + String(r.text).slice(0, 120) }
          }
        }
        if ((method || 'GET') === 'GET' && path.startsWith('browse')) {
          const q = path.split('?')[1] || ''
          const target = new URLSearchParams(q).get('path') || ''
          return await viaCommand({ action: 'browse', path: target })
        }
        if ((method || 'GET') === 'GET' && path === 'paths') {
          return await viaCommand({ action: 'paths' })
        }
        if ((method || 'POST') === 'POST' && path === 'config') {
          return await viaCommand({ action: 'save', patch: body || {} })
        }
      } catch {
        // 命令通道不通就继续往下试 HTTP
      }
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

    function StatusStrip({ status, error, busy, note, onRefresh }) {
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
        ? ' · 上次同步 ' + String(status.lastSync.at || '').slice(11, 19) + (status.lastSync.ok === false ? ' 失败' : ' 成功')
        : ''
      return h('div', { style: { marginBottom: 8 } },
        h('div', { style: C.bar },
          h('span', { style: C.dot(true) }),
          h('strong', null, status.identity || '（未设身份）'),
          h('span', { style: C.muted }, status.count + ' 条锚点'),
          h('span', { style: { flex: 1 } }),
          h('button', { style: C.btn, type: 'button', onClick: onRefresh, disabled: busy }, '刷新'),
        ),
        h('div', { style: { ...C.muted, margin: '2px 0 0 16px' } },
          '同步：' + syncText + lastSync),
        status.sync.kind === 'folder' && status.sync.folder && status.sync.folderExists === false
          ? h('div', { style: { ...C.muted, margin: '2px 0 0 16px' } }, '（这个目录现在不存在，第一次同步会自动创建）')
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

    function Panel(props) {
      // dock 槽位会把当前会话的东西传进来。命令的远端签名是
      // execute(agentId, line, submittedAttachments, signal)，其中 agentId 的 wire 类型就是 SessionId。
      const sessionIdOf = () => {
        const p = props || {}
        const candidates = [p.sessionId, p.session && p.session.id, p.session && p.session.sessionId, p.id]
        for (const c of candidates) if (typeof c === 'string' && c) return c
        return ''
      }
      sessionIdProvider = sessionIdOf
      const [open, setOpen] = useState(false)
      const [tab, setTab] = useState('start')
      const [status, setStatus] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState('')
      const [form, setFormState] = useState({
        identity: '', memoryHint: '',
        kind: 'none', folder: '', mirror: '',
        cos: { bucket: '', region: '', prefix: '' },
        auto: { saveKeywords: '', loadKeywords: '', saveEveryTurns: '0', rawEnabled: true, rawInterval: '2', rawKeep: '7' },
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
          if (!touched && data && data.sync) {
            setFormState({
              identity: data.identity || '',
              memoryHint: data.memoryHint || '',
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
                rawEnabled: !(data.automation && data.automation.rawPool && data.automation.rawPool.enabled === false),
                rawInterval: String((data.automation && data.automation.rawPool && data.automation.rawPool.intervalMinutes) || 2),
                rawKeep: String((data.automation && data.automation.rawPool && data.automation.rawPool.keepDays) || 7),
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
              rawPool: {
                enabled: form.auto.rawEnabled !== false,
                intervalMinutes: Number(form.auto.rawInterval) || 2,
                keepDays: Number(form.auto.rawKeep) || 7,
              },
            },
          })
          setTouched(false)
          setSaveNote('已保存，插件重载中…')
          // 轮询到「宿主回报的配置 == 我刚提交的配置」为止，再明确告诉用户结果。
          const want = JSON.stringify([
            form.kind, form.folder || '', form.mirror || '',
            form.cos.bucket || '', form.cos.region || '', form.cos.prefix || '',
            Number(form.auto.saveEveryTurns) || 0,
            form.auto.rawEnabled !== false,
            Number(form.auto.rawInterval) || 2,
            Number(form.auto.rawKeep) || 7,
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
                !(d.automation && d.automation.rawPool && d.automation.rawPool.enabled === false),
                Number((d.automation && d.automation.rawPool && d.automation.rawPool.intervalMinutes) || 2),
                Number((d.automation && d.automation.rawPool && d.automation.rawPool.keepDays) || 7),
              ])
              if (got === want) {
                setStatus(d)
                setSaveNote('✓ 已保存并重载完成')
                confirmed = true
                break
              }
            } catch {
              // 重载瞬间接口会短暂不可用，继续等
            }
          }
          if (!confirmed) {
            setSaveNote('已保存，但没等到重载——刷新或看日志。')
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

    // 手动「存档 / 读档」走宿主的 commands 通道：它是 log-only 的，
    // 只写 command/run、command/done 两条日志，不开对话轮，所以会话框里不会冒出一句回复。
    // 面板要跟宿主说话只有一条路：commands 通道（网页半边没有自己的 HTTP 路由）。
    // 这是验证过的配方：①信封 {ok,value} 要拆 ②agentId 是 SessionId ③apply 时 remote 还没挂上，必须点击时再解析。
    let remoteCommands = null
    let clientCtx = null
    let sessionIdProvider = () => ''
    const resolveCommands = () => {
      try {
        const remote = clientCtx && clientCtx.get('remote')
        if (remote && remote.commands) return remote.commands
      } catch { /* 取不到就用缓存 */ }
      return remoteCommands
    }
    const unwrapRemote = (x) => (x && typeof x === 'object' && 'value' in x ? x.value : x)
    const runCommand = async (line) => {
      const svc = resolveCommands()
      const exec = svc && typeof svc.execute === 'function' ? svc.execute.bind(svc) : null
      if (!exec) return { ok: false, text: '命令通道未通' }
      const sid = sessionIdProvider()
      const attempts = [
        ...(sid ? [() => exec(sid, line, [], new AbortController().signal)] : []),
        ...(sid ? [() => exec(sid, line, [])] : []),
        () => exec(line, []),
      ]
      let lastErr = ''
      for (const attempt of attempts) {
        try {
          const out = unwrapRemote(await attempt())
          if (out === undefined) continue
          return { ok: true, text: typeof out === 'string' ? out : JSON.stringify(out) }
        } catch (e) { lastErr = String((e && e.message) || e) }
      }
      return { ok: false, text: lastErr || '命令没被接受' }
    }

    return {
      inject: ['slots', 'remote', 'remote.commands'],
      apply(ctx) {
        clientCtx = ctx
        try { remoteCommands = (ctx.get('remote') && ctx.get('remote').commands) || null } catch { remoteCommands = null }
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'xiaoyu-wake-guide',
          order: 40,
        }, Panel))
      },
    }
  },
})
