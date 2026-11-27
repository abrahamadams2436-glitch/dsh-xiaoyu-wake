// 打包前的最后一道闸：包里不许有本机的东西。
// 不过就 exit 1——宁可这次打不出来，也不把名字、QQ、盘符、桶名发出去。
// 与 tools/skeleton、tools/strip-status 的分工：
//   skeleton 管「骨架长什么样」，strip-status 管「client.js 里的运行时快照」，
//   这一份管「剩下的有没有漏网」，三样都在 prepack 里串着跑。
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, resolve, dirname, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), '..'))

// 与 package.json 的 files 白名单一致：进包的才扫，别扫构建脚本自己。
const SHIPPED = [
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'locale',
  'icon.svg',
  'docs',
  'skills',
  'templates',
  'DISCIPLINE.md',
  'discipline.json',
  'README.md',
  'LICENSE',
  'tools/collect-device.mjs',
  'tools/find-history.mjs',
  'tools/rawpool.mjs',
  'tools/hint-report.mjs',
  'tools/selftest',
]

// 扩展名白名单：只扫文本，二进制/图跳过。
const TEXT = new Set(['.js', '.mjs', '.json', '.md', '.yml', '.yaml', '.txt', '.svg'])

const BANNED = [
  ['身份名', /陆小鱼|陆芜心/],
  ['本机用户名', /\b11258\b/],
  ['私人 QQ', /1125896269/],
  ['桶名', /xiaoyu-1533955106/],
  ['写死的盘符路径', /[A-Za-z]:\\/],
  ['旧账号常量', /OWNER_QQ/],
]

const files = []
const walk = (rel) => {
  const abs = join(root, rel)
  if (!existsSync(abs)) return
  const st = statSync(abs)
  if (st.isFile()) {
    files.push(rel)
    return
  }
  for (const name of readdirSync(abs)) walk(join(rel, name))
}
for (const rel of SHIPPED) walk(rel)

let bad = 0
for (const rel of files) {
  if (!TEXT.has(extname(rel).toLowerCase())) continue
  let text = ''
  try {
    text = readFileSync(join(root, rel), 'utf8')
  } catch {
    continue
  }
  const lines = text.split('\n')
  for (const [label, re] of BANNED) {
    lines.forEach((line, i) => {
      if (!re.test(line)) return
      bad += 1
      console.error(`[prepack-check] ${rel}:${i + 1} 有${label}：${line.trim().slice(0, 80)}`)
    })
  }
}

// 本机状态文件不该躺在源码目录里（它们不会被 files 带走，但说明目录被运行时污染过）。
for (const stray of ['status.json']) {
  if (existsSync(join(root, stray))) {
    bad += 1
    console.error(`[prepack-check] 源码目录里有 ${stray}，先删掉再打包`)
  }
}
for (const rel of files) {
  if (/\.bak-\d+$|\.tmp$/.test(rel)) {
    bad += 1
    console.error(`[prepack-check] 残留临时文件：${rel}`)
  }
}

if (bad) {
  console.error(`[prepack-check] ${bad} 处不合格，拒绝打包`)
  process.exit(1)
}
console.log(`[prepack-check] 扫了 ${files.length} 个文件，没有本机痕迹`)
