// 自检：旧工具 anchor_export 必须还在。
// 判据：注册块存在、execute 返回 deprecated、不生成文件。
// 挡的是「六步存档流程、旧提示词、外部脚本调它时撞未知工具」。
import { readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const src = readFileSync(join(pluginDir, 'index.js'), 'utf8')

const shimAt = src.indexOf("name: 'anchor_export'")
const shimBody = shimAt >= 0 ? src.slice(shimAt, shimAt + 1200) : ''

const checks = {
  '工具仍注册': shimAt >= 0,
  '标了已弃用': /已弃用|deprecated/.test(shimBody),
  'execute 返回 deprecated': shimBody.includes('deprecated: true'),
  '不写文件': !/writeFileSync|copyFileSync|cosPut/.test(shimBody),
  '指了替代路线': /anchor_cloud/.test(shimBody),
}

const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
console.log(`anchor_export shim ${Object.keys(checks).length - bad.length}/${Object.keys(checks).length}${bad.length ? `｜不过：${bad.join('、')}` : ''}`)
process.exit(bad.length ? 1 : 0)
