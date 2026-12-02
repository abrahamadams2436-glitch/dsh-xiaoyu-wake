// 工具脚本共用的数据根：不写死 homedir，跟着用户把家安在哪儿走。
// 顺序：显式参数 → DSH_HOME → 插件写的 status.json 里的真实位置 → homedir/.dsh
//
// 为什么要有这一层：用户把数据目录建在 D 盘、插件设置也指过去了，但这几个附带脚本
// 原来各自写死 ~/.dsh，于是在 C 盘找旧屋——同一份记忆被劈成两半（2026-11-29 用户反馈）。
import { readFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** 插件首页（DSH_HOME）。会话目录在它下面的 sessions/。 */
export function dshHome(explicit) {
  const direct = String(explicit || '').trim()
  if (direct) return resolve(direct)
  const env = String(process.env.DSH_HOME || '').trim()
  if (env) return resolve(env)
  return join(homedir(), '.dsh')
}

/** 记忆数据根（锚点、journal、collect、rawpool 的父级）。 */
export function dataRoot(explicit) {
  const direct = String(explicit || '').trim()
  if (direct) return resolve(direct)

  const env = String(process.env.DSH_HOME || '').trim()
  if (env) return join(resolve(env), 'xiaoyu-wake')

  // 插件把真实位置写在包目录的 status.json：anchorsDir 的父级就是数据根。
  try {
    const st = JSON.parse(readFileSync(join(HERE, '..', 'status.json'), 'utf8'))
    const anchors = st && typeof st.anchorsDir === 'string' ? st.anchorsDir.trim() : ''
    if (anchors) return dirname(resolve(anchors))
  } catch { /* 没有就往下走 */ }

  return join(homedir(), '.dsh', 'xiaoyu-wake')
}

/** 主档案路径：插件写在 status.json 的 archiveLocal，没有才回退旧位置。 */
export function mainArchive() {
  try {
    const st = JSON.parse(readFileSync(join(HERE, '..', 'status.json'), 'utf8'))
    const p = st && typeof st.archiveLocal === 'string' ? st.archiveLocal.trim() : ''
    if (p) return resolve(p)
  } catch { /* 没有就往下 */ }
  return join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace', 'xiaoyu', 'MEMORY.md')
}
