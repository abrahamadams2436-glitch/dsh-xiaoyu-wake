// 纯 JS WordPiece 分词：按 models/bge-small-zh-v1.5/tokenizer.json 的规则
// （BertNormalizer → BertPreTokenizer → WordPiece），不依赖 Rust/WASM 分词器。
// 这样手机与电脑共用同一份运行时，语义层不再受平台二进制限制。
import { readFileSync } from 'node:fs'

const CLS = '[CLS]'
const SEP = '[SEP]'
const UNK = '[UNK]'
const PAD = '[PAD]'
const MAX_INPUT_CHARS = 100
const PUNCT = /\p{P}/u
const SPACE = /\s/u

// Rust tokenizers 的 is_control：C0（除 \t\n\r）与 C1
function isControl(c) {
  const cp = c.codePointAt(0)
  return ((cp >= 0 && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f)) && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d
}

// BertNormalizer.handle_chinese_chars 覆盖的区段
function isChinese(cp) {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) ||
    (cp >= 0x2b740 && cp <= 0x2b81f) ||
    (cp >= 0x2b820 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x2f800 && cp <= 0x2fa1f)
  )
}

export function loadTokenizer(tokenizerJsonPath) {
  const tj = JSON.parse(readFileSync(tokenizerJsonPath, 'utf8'))
  const vocab = tj.model.vocab
  const lower = Boolean(tj.normalizer?.lowercase)
  const cleanText = tj.normalizer?.clean_text ?? true
  const handleChinese = tj.normalizer?.handle_chinese_chars ?? true
  const unk = vocab[UNK] ?? 100
  const cls = vocab[CLS] ?? 101
  const sep = vocab[SEP] ?? 102
  const pad = vocab[PAD] ?? 0
  const has = (k) => Object.prototype.hasOwnProperty.call(vocab, k)

  function normalize(text) {
    let t = String(text)
    if (cleanText) {
      let out = ''
      for (const ch of t) if (!isControl(ch)) out += ch
      t = out
    }
    if (handleChinese) {
      let out = ''
      for (const ch of t) out += isChinese(ch.codePointAt(0)) ? ` ${ch} ` : ch
      t = out
    }
    if (lower) t = t.toLowerCase()
    return t
  }

  // BertPreTokenizer：按空白与标点切；空白丢弃，标点各自成 token
  function preTokenize(text) {
    const out = []
    let cur = ''
    for (const ch of text) {
      if (SPACE.test(ch)) {
        if (cur) { out.push(cur); cur = '' }
      } else if (PUNCT.test(ch)) {
        if (cur) { out.push(cur); cur = '' }
        out.push(ch)
      } else {
        cur += ch
      }
    }
    if (cur) out.push(cur)
    return out
  }

  // WordPiece：最长前缀匹配，非首段加 ##
  function wordPiece(token) {
    if (Buffer.byteLength(token) > MAX_INPUT_CHARS) return [unk]
    const ids = []
    let start = 0
    while (start < token.length) {
      let end = token.length
      let found = -1
      while (start < end) {
        const piece = start > 0 ? `##${token.slice(start, end)}` : token.slice(start, end)
        if (has(piece)) { found = vocab[piece]; break }
        end -= 1
      }
      if (found < 0) return [unk]
      ids.push(found)
      start = end
    }
    return ids
  }

  function encode(text) {
    const ids = []
    for (const w of preTokenize(normalize(text))) {
      if (w === CLS) { ids.push(cls); continue }
      if (w === SEP) { ids.push(sep); continue }
      if (w === PAD) continue
      ids.push(...wordPiece(w))
    }
    return [cls, ...ids, sep]
  }

  return { encode, pad, cls, sep, unk, vocabSize: Object.keys(vocab).length }
}
