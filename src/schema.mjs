// 线索 schema：写入与检索共用同一份定义（编码特异性：存什么才查得到什么）
export const DIMENSIONS = {
  when: { weight: 4, label: '时间' },
  topic: { weight: 3, label: '主题' },
  entity: { weight: 2, label: '实体' },
  scene: { weight: 3, label: '情境' },
  question: { weight: 3, label: '问题' },
  text: { weight: 1.5, label: '原话' },
  title: { weight: 2.2, label: '标题' },
  note: { weight: 1.2, label: '我说的' },
}

export function terms(text) {
  const out = []
  for (const run of String(text).match(/[\u4e00-\u9fa5A-Za-z0-9]+/g) || []) {
    if (/^[A-Za-z0-9]+$/.test(run)) { out.push(run.toLowerCase()); continue }
    if (run.length === 1) out.push(run)
    for (let i = 0; i + 1 < run.length; i += 1) out.push(run.slice(i, i + 2))
  }
  return out
}

export function cuesOf(item) {
  return {
    when: [String(item.from || '').slice(0, 10)].filter(Boolean),
    topic: item.topics || [],
    entity: item.entities || [],
    scene: item.scene ? [item.scene] : [],
    question: item.question ? [item.question] : [],
    text: [item.gist, item.indexText || item.text, item.title].filter(Boolean),
    note: item.noteText ? [item.noteText] : [],
    title: item.title ? [item.title] : [],
  }
}
