// 打包前把骨架同步进 templates/，并校验里面没有本机内容。
// 骨架真源在 tools/skeleton/；templates/ 是产物，不许手改。
// 用法：node tools/sync-skeleton.mjs [仓库根]
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), '..'))
const src = join(root, 'tools', 'skeleton')
const dst = join(root, 'templates')

const FILES = [
  { name: 'MEMORY.md', maxBytes: 3000 },
  { name: 'MEMORY-SPEC.md', maxBytes: 12000 },
]

// 本机痕迹：名字、错字、盘符、QQ、桶名、用户目录。
const BANNED = [
  /陆小鱼/,
  /陆芜心/,
  /\b11258\b/,
  /1125896269/,
  /xiaoyu-1533955106/,
  /[A-Za-z]:[\\/]/,
  /Users[\\/]/i,
]

if (!existsSync(src)) {
  console.error('[sync-skeleton] 没有 tools/skeleton/，拒打包')
  process.exit(1)
}

const planned = []
let bad = 0
for (const { name, maxBytes } of FILES) {
  const from = join(src, name)
  if (!existsSync(from)) {
    console.error(`[sync-skeleton] 缺骨架 ${name}，拒打包`)
    bad += 1
    continue
  }
  const text = readFileSync(from, 'utf8')
  for (const re of BANNED) {
    if (re.test(text)) {
      console.error(`[sync-skeleton] ${name} 里有本机痕迹：${re}，拒打包`)
      bad += 1
    }
  }
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxBytes) {
    console.error(`[sync-skeleton] ${name} 有 ${bytes} 字节，超过骨架上限 ${maxBytes}，拒打包`)
    bad += 1
  }
  if (!/待填/.test(text)) {
    console.error(`[sync-skeleton] ${name} 里没有「待填」占位，不像骨架，拒打包`)
    bad += 1
  }
  planned.push({ name, from, bytes })
}

if (bad) {
  console.error(`[sync-skeleton] ${bad} 处不合格，没有生成 templates/`)
  process.exit(1)
}

mkdirSync(dst, { recursive: true })
for (const { name, from, bytes } of planned) {
  copyFileSync(from, join(dst, name))
  console.log(`[sync-skeleton] ${name} → templates/（${bytes} 字节）`)
}
const total = planned.reduce((n, p) => n + statSync(join(dst, p.name)).size, 0)
console.log(`[sync-skeleton] 完成，共 ${total} 字节`)
