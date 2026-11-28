// DST-003：token 估算、截断与条目组装；附带会话轮次切分的离线部分。
// 对应规格 R-COMMON-004、R-QUERY-012 与 AC-014。
// 工作目录：containers/dsh-projdict（先 pnpm build，再 pnpm test）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { applyTokenBudget, assembleContext, estimateTokens, isInsidePath, truncateToTokens } from '../lib/context.js'
import { selectRecentTurns, sessionTurns } from '../lib/session.js'

test('token 估算：汉字与全角标点每个 1，其余每 4 个 1 并向上取整', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('汉字'), 2)
  assert.equal(estimateTokens('abcd'), 1)
  assert.equal(estimateTokens('abcde'), 2)
  assert.equal(estimateTokens('ab汉字'), 3)
  assert.equal(estimateTokens('，'), 1)
})

test('truncateToTokens 只按 token 预算截前缀', () => {
  assert.equal(truncateToTokens('abcde', 1), 'abcd')
  assert.equal(truncateToTokens('汉字汉字', 2), '汉字')
  assert.equal(truncateToTokens('短', 10), '短')
  assert.equal(truncateToTokens('abc', 0), '')
})

test('路径包含判断按分段比较：同前缀的兄弟目录不算在内', () => {
  assert.equal(isInsidePath('C:/ws/W1', 'C:/ws/W1/src/a.ts'), true)
  assert.equal(isInsidePath('C:/ws/W1', 'C:/ws/W1'), true)
  assert.equal(isInsidePath('C:/ws/W1', 'C:/ws/W1-sibling/x.md'), false)
  assert.equal(isInsidePath('C:/ws/W1', 'C:/ws/W2/a.ts'), false)
  assert.equal(isInsidePath('C:/ws/W1', 'C:/ws/W1-evil/x.md'), false)
  assert.equal(isInsidePath('/ws/W1', '/ws/W1/sub/a.ts'), true)
  assert.equal(isInsidePath('/ws/W1', '/ws/W10/a.ts'), false)
})

test('DST-003 上限 256、四类条目都超长：估算不超上限，顺序不变，选区所在轮最后才被截', () => {
  const entries = [
    { id: 1, kind: '术语表', location: '.dsh/glossary.md', text: '汉'.repeat(60) },
    { id: 2, kind: '定义上下文', location: 'src/scope.ts:41', text: '汉'.repeat(60) },
    { id: 3, kind: '项目元文件', location: 'README.md', text: '汉'.repeat(60) },
    { id: 4, kind: '会话近轮', location: '选区所在轮', text: '汉'.repeat(80) },
    { id: 5, kind: '会话近轮', location: '最近第 1 轮', text: '汉'.repeat(80) },
  ]
  const budgeted = applyTokenBudget(entries, 256)
  assert.ok(budgeted.estimatedTokens <= 256)
  assert.equal(budgeted.estimatedTokens, 256)
  assert.deepEqual(budgeted.entries.map(entry => entry.kind), ['术语表', '定义上下文', '项目元文件', '会话近轮'])
  assert.deepEqual(budgeted.entries.map(entry => entry.id), [1, 2, 3, 4])
  // 选区所在轮还在（被截短到 76 token），排在它后面的那一轮整条被丢掉。
  const selectionTurn = budgeted.entries[3]
  assert.equal(selectionTurn.location, '选区所在轮')
  assert.equal(estimateTokens(selectionTurn.text), 76)
})

test('预算充足时原样保留；预算为 0 时全部丢掉', () => {
  const entries = [{ id: 1, kind: '项目元文件', location: 'README.md', text: 'abcd' }]
  assert.deepEqual(applyTokenBudget(entries, 100).entries, entries)
  assert.deepEqual(applyTokenBudget(entries, 0), { entries: [], estimatedTokens: 0 })
})

test('assembleContext 按术语表命中、定义上下文、项目元文件、会话近轮的顺序编号', () => {
  const assembled = assembleContext({
    glossaryHit: { location: '.dsh/glossary.md', entry: { term: 'token', projectSense: '访问凭证' } },
    retrieval: [{ location: 'src/scope.ts:41', text: 'export function resolveWorkspaceScope' }],
    meta: [{ location: 'README.md', text: '# sandbox-kit' }],
    recentTurns: ['看一下 resolveWorkspaceScope', '上一条'],
    budget: 2048,
  })
  assert.deepEqual(assembled.entries.map(entry => entry.kind), ['术语表', '定义上下文', '项目元文件', '会话近轮', '会话近轮'])
  assert.deepEqual(assembled.entries.map(entry => entry.id), [1, 2, 3, 4, 5])
  assert.deepEqual(assembled.entries.map(entry => entry.location), [
    '.dsh/glossary.md', 'src/scope.ts:41', 'README.md', '选区所在轮', '最近第 1 轮',
  ])
})

/** 造消息：每条一个对象。 */
function message(role, text, sourceKind = 'user') {
  return {
    role,
    source: role === 'user' ? { kind: sourceKind } : undefined,
    content: text === '' ? [] : [{ type: 'text', text }],
  }
}

test('会话轮次切分：一条真人提问起到下一条为止算一轮，注入上下文与工具结果不单独成轮', () => {
  const turns = sessionTurns([
    message('user', '第一问'),
    message('assistant', '第一答'),
    message('user', '注入的上下文', 'runtime-context'),
    message('tool', '工具结果'),
    message('assistant', '补充'),
    message('user', ''),
    message('user', '第二问', 'retry'),
  ])
  assert.equal(turns.length, 2)
  assert.match(turns[0], /第一问/)
  assert.match(turns[0], /补充/)
  assert.match(turns[1], /第二问/)
})

test('最近 N 轮：选区所在轮占第 1 个名额，其余从新到旧补足；N=0 时为空', () => {
  const turns = ['第一条', '第二条', '第三条 resolveWorkspaceScope', '第四条']
  assert.deepEqual(
    selectRecentTurns(turns, 'resolveWorkspaceScope', '', 3),
    ['第三条 resolveWorkspaceScope', '第四条', '第二条'],
  )
  assert.deepEqual(selectRecentTurns(turns, 'resolveWorkspaceScope', '', 1), ['第三条 resolveWorkspaceScope'])
  assert.deepEqual(selectRecentTurns(turns, 'resolveWorkspaceScope', '', 0), [])
})

test('选区不在会话里时用 Client 带来的所在消息文字补位，且不会重复', () => {
  const turns = ['第一条', '第二条']
  assert.deepEqual(selectRecentTurns(turns, 'ZZZ', '客户端的这条消息', 1), ['客户端的这条消息'])
  assert.deepEqual(selectRecentTurns(turns, 'ZZZ', '', 2), ['第二条', '第一条'])
})
