// 时间格式化只有一份。之前五份各写各的，是最容易悄悄漂开的那种重复。
const p2 = (n) => String(n).padStart(2, '0')

/** 本地日期 YYYY-MM-DD（与事件分文件、卡片显示保持一致） */
export const dayOf = (ts) => {
  const d = new Date(ts)
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
}

/** 本地 HH:MM */
export const hm = (ts) => {
  const d = new Date(ts)
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`
}

/** 本地 YYYY-MM-DD HH:MM，给工具输出用，避免把 UTC 误当成本地时间 */
export const ymdhm = (ts) => {
  const d = new Date(ts)
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
}

/** 本地时区偏移，如 +08:00 */
export const tzOffset = (ts = new Date()) => {
  const d = new Date(ts)
  const off = -d.getTimezoneOffset()
  const abs = Math.abs(off)
  return `${off >= 0 ? '+' : '-'}${p2(Math.floor(abs / 60))}:${p2(abs % 60)}`
}

/** 本地 ISO（带偏移），给锚点原文/可读时间用；不要用 toISOString() 当本地时间 */
export const localIso = (ts = new Date()) => {
  const d = new Date(ts)
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}${tzOffset(d)}`
}

/** 本地 MM-DD HH:MM（卡片与流水用） */
export const mdhm = (ts) => {
  const d = new Date(ts)
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
}

/** 本地年月日时分秒，用于锚点文件名 */
export const stampOf = (date = new Date()) =>
  `${dayOf(date)}T${p2(date.getHours())}-${p2(date.getMinutes())}-${p2(date.getSeconds())}`
