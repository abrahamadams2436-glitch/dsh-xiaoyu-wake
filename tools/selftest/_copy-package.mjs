// 自检共用：按 package.json 的 files 白名单把包整份复制到临时目录。
// 为什么不再手挑文件：手挑会漏掉新增模块（2026-12-02 三个自检因缺 attachment-cache.mjs 一起挂），
// 而自检本来就该模拟「装完整的包」，不是模拟「只拷了 index.js 的包」。
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

function expand(root, entry) {
  const p = join(root, entry)
  if (existsSync(p)) return [p]
  const m = /^([^*]+)\*([^*]*)$/.exec(entry)
  if (m) {
    try {
      return readdirSync(join(root, m[1]))
        .filter((n) => !m[2] || n.endsWith(m[2]))
        .map((n) => join(root, m[1], n))
    } catch { return [] }
  }
  return []
}

export function copyPackage(pluginDir, dest) {
  mkdirSync(dest, { recursive: true })
  const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
  const files = Array.isArray(pkg.files) && pkg.files.length ? pkg.files : ['index.js', 'client.js']
  const copied = []
  for (const entry of ['package.json', ...files]) {
    for (const src of expand(pluginDir, entry)) {
      cpSync(src, join(dest, src.slice(pluginDir.length + 1)), { recursive: true })
      copied.push(src)
    }
  }
  return copied
}
