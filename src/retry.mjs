// 重试策略（v4）：按显著度分级，别对普通流水死磕。
// 高显著：退避重试直到成功，间隔 15s → 1m → 5m → 30m，之后固定 30m。
// 普通：最多重试 2 次，然后放弃，等下次巩固顺带（对应"忘了就忘了"）。
const STEPS = [15e3, 60e3, 5 * 60e3, 30 * 60e3]

export function nextDelay(attempt, { high = false } = {}) {
  if (attempt <= 0) return 0
  const idx = Math.min(attempt - 1, STEPS.length - 1)
  const ms = STEPS[idx]
  if (!high && attempt > 2) return null // 普通内容放弃
  return ms
}

export function shouldGiveUp(attempt, { high = false } = {}) {
  return !high && attempt > 2
}

// 判断一批待传内容里有没有"值得死磕"的
export function hasHighValue(pending, items) {
  if (!pending || !pending.length) return false
  const days = new Set(pending.map((p) => p.day))
  return (items || []).some((it) => it.salience === 'high' && days.has(String(it.from).slice(0, 10)))
}
