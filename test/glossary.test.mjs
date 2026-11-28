// DST-002：项目术语表解析。输入 G1、G3、G4 三种内容。
// 对应规格 R-COMMON-008、R-COMMON-010 与字段表。
// 工作目录：containers/dsh-projdict（先 pnpm build，再 pnpm test）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { parseGlossary, glossaryIndex } from '../lib/glossary.js'
import { glossary } from './support/workspace.mjs'

test('DST-002 G1 解析出 1 个有效词条 token，字段齐全', () => {
  const parsed = parseGlossary(glossary('G1'))
  assert.equal(parsed.failed, false)
  assert.equal(parsed.entries.length, 1)
  const entry = parsed.entries[0]
  assert.equal(entry.term, 'token')
  assert.match(entry.projectSense, /访问凭证/)
  assert.match(entry.generalSense, /文本单元/)
})

test('DST-002 G3 解析不出有效词条，判为解析失败', () => {
  const parsed = parseGlossary(glossary('G3'))
  assert.deepEqual(parsed.entries, [])
  assert.equal(parsed.failed, true)
})

test('DST-002 G4 只得 lease：缺「项目义」行的 token 是无效词条', () => {
  const parsed = parseGlossary(glossary('G4'))
  assert.equal(parsed.failed, false)
  assert.deepEqual(parsed.entries.map(entry => entry.term), ['lease'])
  assert.match(parsed.entries[0].projectSense, /租约/)
})

test('空文件按无词条处理、不算解析失败；只有标题的文件算解析失败', () => {
  assert.deepEqual(parseGlossary(''), { entries: [], failed: false })
  assert.deepEqual(parseGlossary('# 项目术语表\n'), { entries: [], failed: true })
})

test('词条名去首尾空白，大小写区分；索引按词条名建', () => {
  const parsed = parseGlossary('##  Token  \n- 项目义：大写 T 的词条\n## token\n- 项目义：小写词条\n')
  assert.deepEqual(parsed.entries.map(entry => entry.term), ['Token', 'token'])
  const index = glossaryIndex(parsed.entries)
  assert.equal(index.get('token').projectSense, '小写词条')
  assert.equal(index.get('TOKEN'), undefined)
})

test('确认人与确认时间可选；缺项目义的有效性判定与字段表一致', () => {
  const parsed = parseGlossary('## lease\n- 通用义：租约\n- 确认人：@x\n')
  assert.equal(parsed.entries.length, 0)
  assert.equal(parsed.failed, true)
})
