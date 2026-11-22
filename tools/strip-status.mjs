#!/usr/bin/env node
/**
 * 剥离 client.js 里内联的本机状态。
 *
 * 那段 /*WAKE_STATUS_START* / ... / *WAKE_STATUS_END* / 是插件在运行期写进去的：
 * 里面有本机绝对路径、COS 桶名、锚点总数、最近一条记忆的标题。它属于「本机状态」，
 * 不属于要公开的代码——进了公开仓库或 npm 包，就是把人家的目录结构和记忆标题一起发出去。
 *
 * 网页半边读到的如果是 null，会自己去找 status.json、再退命令通道、最后降级成引导文案
 * （见 client.js 的 api('status')），所以换成空壳不影响任何一站。
 *
 * 用法：node tools/strip-status.mjs [仓库根]   默认就是本文件的上一级。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLACEHOLDER = '/*WAKE_STATUS_START*/window.__WAKE_STATUS__ = null;/*WAKE_STATUS_END*/'
const MARKER = /\/\*WAKE_STATUS_START\*\/[\s\S]*?\/\*WAKE_STATUS_END\*\//

const root = process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), '..')
const file = join(root, 'client.js')

let src
try {
  src = readFileSync(file, 'utf8')
} catch {
  console.log('[strip-status] 没有 client.js，跳过')
  process.exit(0)
}

if (!MARKER.test(src)) {
  console.log('[strip-status] 没有状态标记，跳过')
  process.exit(0)
}

const next = src.replace(MARKER, () => PLACEHOLDER)
if (next === src) {
  console.log('[strip-status] 已经是空壳')
  process.exit(0)
}

writeFileSync(file, next, 'utf8')
console.log('[strip-status] 内联状态已换成空壳')
