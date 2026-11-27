// 自检：旧版配置键必须还被认。
// 判据：codewordAnswer 默认「在」、handbookMode/handbookFile 有解析、coexist 有写回、
// 主档解析只有一处（不再有 cfg.archiveLocal || join(dataRoot()) 的散装写法）。
// 挡的是「老配置留着不报错但静默失效」。
import { readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const src = readFileSync(join(pluginDir, 'index.js'), 'utf8')

const checks = {
  "codewordAnswer 不带出厂答案": /codewordAnswer: str\(c\.codewordAnswer, ''\)/.test(src),
  '源码里不出现「在」当暗号答案': !/codewordAnswer[^\n]*'在'/.test(src),
  'handbookMode 仍解析': /handbookMode: \['once', 'always', 'off'\]\.includes\(c\.handbookMode\)/.test(src),
  'handbookFile 仍解析': /handbookFile: str\(c\.handbookFile, ''\)/.test(src),
  'coexist 写回配置': /\(coexistEnabled \? \{ coexist:/.test(src),
  '主档只有一个解析口': (src.split("cfg.archiveLocal || join(dataRoot()").length - 1) === 0,
  '显式配置仍优先': /function resolveArchiveLocal\(c, anchorsDir\) \{[\s\S]{0,200}if \(explicit\) return explicit/.test(src),
}

const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
console.log(`旧配置兼容 ${Object.keys(checks).length - bad.length}/${Object.keys(checks).length}${bad.length ? `｜不过：${bad.join('、')}` : ''}`)
process.exit(bad.length ? 1 : 0)
