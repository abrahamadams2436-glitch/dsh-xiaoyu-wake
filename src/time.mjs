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

/** 本地 MM-DD HH:MM（卡片与流水用） */
export const mdhm = (ts) => {
  const d = new Date(ts)
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
}

/** 本地年月日时分秒，用于锚点文件名 */
export const stampOf = (date = new Date()) =>
  `${date.toISOString().slice(0, 10)}T${p2(date.getHours())}-${p2(date.getMinutes())}-${p2(date.getSeconds())}`
