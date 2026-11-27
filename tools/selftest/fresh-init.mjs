// 冷启动自检：空目录下第一次写，父目录要能自己建出来。
// 三件事：①函数级——ensureParent 在父链全空时能建；②静态防回退——每个数据文件的写点前必须挂着
// ensure*；③数据路径不许写死 homedir。
import { readFileSync, existsSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ensureParent } from '../../index.js'

let pass = 0
const check = (ok, label, extra = '') => {
  if (ok) pass += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  ${extra}`}`)
}

// ① 父链全空的路径
const root = mkdtempSync(join(tmpdir(), 'xiaoyu-fresh-'))
try {
  const deep = join(root, 'x', 'y', 'z', 'MEMORY.md')
  ensureParent(deep)
  check(existsSync(join(root, 'x', 'y', 'z')), '空目录下建出三级父链')
  writeFileSync(deep, '# 骨架\n', 'utf8')
  check(readFileSync(deep, 'utf8').startsWith('# 骨架'), '建完之后能写进去')
} finally {
  rmSync(root, { recursive: true, force: true })
}

// ② 每个数据文件的写点：写之前必须有 ensure* / mkdir
const src = readFileSync(new URL('../../index.js', import.meta.url), 'utf8')
const lines = src.split('\n')
const guarded = (needle, window = 8) => {
  const i = lines.findIndex((l) => l.includes(needle))
  if (i < 0) return { ok: false, why: `找不到：${needle}` }
  const around = lines.slice(Math.max(0, i - window), Math.min(lines.length, i + 4)).join('\n')
  return { ok: /ensureParent\(|ensureDir\(|mkdirSync\(/.test(around), why: `第 ${i + 1} 行附近没有 ensure*` }
}

const WRITE_POINTS = [
  ['anchors 锚点', 'writeFileSync(path, `${headLines.join'],
  ['anchors/INDEX.md', "writeFileSync(path, '# 锚点索引"],
  ['journal 当日文件', 'writeFileSync(file, `# ${day} 近事'],
  ['watermark.json', 'writeFileSync(watermarkPath()'],
  ['peers.json', 'writeFileSync(statePath()'],
  ['last-step.json', 'writeFileSync(lastStepPath()'],
  ['path-index.json', 'writeFileSync(indexPathFile()'],
  ['_cue_index.json', 'writeFileSync(cueFile'],
  ['_error_lookup.jsonl', "const errLog = dataFile('_error_lookup.jsonl')"],
  ['backups/MEMORY-*', 'writeFileSync(join(backupDir, backupName)'],
  ['.archive-state.json', 'writeFileSync(archiveStateFile(cfg)'],
]
for (const [label, needle] of WRITE_POINTS) {
  const r = guarded(needle)
  check(r.ok, `写点有保底：${label}`, r.why || '')
}

// ③ collect 队列的创建在外部脚本里，也得自己建目录
const collector = readFileSync(new URL('../../tools/collect-device.mjs', import.meta.url), 'utf8')
check(
  collector.includes('mkdirSync(dir, { recursive: true })'),
  'collect-device 建队列目录',
  '找不到 mkdirSync(dir)',
)

// ④ apply 里一次建齐数据目录
for (const dir of ['journal', 'collect', 'backups', 'conflicts']) {
  check(src.includes(`ensureDir(join(DATA_ROOT, '${dir}'))`), `apply 初始化：${dir}`)
}
check(/ensureDir\(cfg\.anchorsDir\)/.test(src), 'apply 初始化：anchors')

// ⑤ 路径不许再写死 homedir：数据路径全部走 dshHome/dataRoot
const hardCoded = lines.filter((l) => l.includes("join(homedir(), '.dsh', 'xiaoyu-wake', ")).length
check(hardCoded === 0, '数据路径不再写死 homedir', `实际 ${hardCoded} 处`)

const TOTAL = 20
console.log(`\n${pass}/${TOTAL} 通过`)
process.exit(pass === TOTAL ? 0 : 1)
