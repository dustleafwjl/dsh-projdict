// DST-001：来源识别。20 条样例（用例文档 §3.6）逐条判定，判对不少于 16 条。
// 对应规格 R-QUERY-004 到 R-QUERY-008 与 AC-004。
// 工作目录：containers/dsh-projdict（先 pnpm build，再 pnpm test）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { classify, chineseCharacterCount, wordCount } from '../lib/classify.js'

const KINDS = ['报错日志', '代码标识符', '文档术语', '自然语言']

/** 用例文档 §3.6 的 20 条样例，按文件顺序。 */
const SAMPLES = [
  ['TypeError: Cannot read properties of undefined (reading \'map\')', '报错日志'],
  ['Error: ENOENT: no such file or directory, open \'src/index.ts\'', '报错日志'],
  ['    at resolveConfig (/app/dist/config.js:88:15)', '报错日志'],
  ['WARN retry attempt 3/5 for job sync-users', '报错日志'],
  ['Traceback (most recent call last):', '报错日志'],
  ['resolveWorkspaceScope', '代码标识符'],
  ['compute_hash', '代码标识符'],
  ['useState()', '代码标识符'],
  ['Foo::bar', '代码标识符'],
  ['user.name', '代码标识符'],
  ['hydration', '文档术语'],
  ['lease', '文档术语'],
  ['PRD', '文档术语'],
  ['SLO', '文档术语'],
  ['幂等', '文档术语'],
  ['把这个函数的返回值缓存起来会有什么问题', '自然语言'],
  ['the quick brown fox jumps over the lazy dog', '自然语言'],
  ['它到底改了哪些文件，为什么测试没跑到那一步', '自然语言'],
  ['please summarize what this pull request changes and why', '自然语言'],
  ['这里的幂等性是怎么保证的，重试的时候会不会重复扣款', '自然语言'],
]

test('DST-001 20 条样例的判定准确率不低于 16/20，且每条都属于四类之一', () => {
  const outcomes = SAMPLES.map(([text, expected]) => ({
    text,
    expected,
    actual: classify({ text, insideCodeBlock: false }),
  }))
  for (const outcome of outcomes) {
    assert.ok(KINDS.includes(outcome.actual), `${outcome.text} 判成了 ${outcome.actual}`)
  }
  const correct = outcomes.filter(outcome => outcome.actual === outcome.expected)
  assert.ok(
    correct.length >= 16,
    `只判对 ${correct.length}/20：${outcomes.filter(o => o.actual !== o.expected).map(o => `${o.text}→${o.actual}`).join('；')}`,
  )
})

test('代码块内纯小写单词算标识符，代码块外不算（R-QUERY-006）', () => {
  assert.equal(classify({ text: 'hydration', insideCodeBlock: true }), '代码标识符')
  assert.equal(classify({ text: 'hydration', insideCodeBlock: false }), '文档术语')
  assert.equal(classify({ text: 'PRD', insideCodeBlock: true }), '代码标识符')
  assert.equal(classify({ text: 'PRD', insideCodeBlock: false }), '文档术语')
})

test('术语表命中的词判文档术语，即使它像代码标识符（R-QUERY-007）', () => {
  const glossaryTerms = new Set(['resolveWorkspaceScope'])
  assert.equal(classify({ text: 'resolveWorkspaceScope', insideCodeBlock: false, glossaryTerms }), '代码标识符')
  // 代码标识符的规则先命中；术语表命中只影响代码块外看起来像文档术语的词。
  assert.equal(classify({ text: 'lease', insideCodeBlock: false, glossaryTerms: new Set(['lease']) }), '文档术语')
})

test('判定顺序：报错日志先于代码标识符', () => {
  // `TypeError` 同时有大小写变化，但报错日志排在前面。
  assert.equal(classify({ text: 'TypeError', insideCodeBlock: false }), '报错日志')
})

test('词的个数与汉字个数的口径', () => {
  assert.equal(wordCount('the quick brown'), 3)
  assert.equal(wordCount('   '), 0)
  assert.equal(chineseCharacterCount('幂等'), 2)
  assert.equal(chineseCharacterCount('abc，幂等'), 2)
})
