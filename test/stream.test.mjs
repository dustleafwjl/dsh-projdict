// DST-101：三行流式切分器（纯函数）。
// 对应 docs/features/PD-02-ux-polish/spec.md 的 R-UX-002。
// 工作目录：containers/dsh-projdict（先编译宿主侧 tsc，再跑测试；断言打在构建产物上）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { createSenseSplitter } from '../lib/stream.js'

/** 喂一串增量，返回拼接后的两层文字。 */
function collect(chunks) {
  const splitter = createSenseSplitter()
  let sense = ''
  let general = ''
  for (const chunk of chunks) {
    const split = splitter.feed(chunk)
    sense += split.senseDelta
    general += split.generalDelta
  }
  return { sense, general }
}

test('标准三行一次喂入：两层各得全文，依据编号不下发', () => {
  const { sense, general } = collect(['项目义：解析出工作区根目录\n通用义：解析沙箱作用域的函数\n依据：1, 3'])
  assert.equal(sense, '解析出工作区根目录')
  assert.equal(general, '解析沙箱作用域的函数')
})

test('标记跨 chunk 到达：逐字符喂入与整段喂入结果一致', () => {
  const answer = '项目义：解析出工作区根目录\n通用义：解析沙箱作用域的函数\n依据：1'
  const byChar = collect(Array.from(answer))
  assert.equal(byChar.sense, '解析出工作区根目录')
  assert.equal(byChar.general, '解析沙箱作用域的函数')
})

test('按词组喂入：拼接结果与权威值一致，且没有换行混进文字', () => {
  const { sense, general } = collect(['项目义：解', '析出工作区\n通用义：一个', '函数\n依据：1'])
  assert.equal(sense, '解析出工作区')
  assert.equal(general, '一个函数')
})

test('加粗标记与列表符号：流式期间与 parseAnswer 同口径清理', () => {
  const { sense, general } = collect(['**项目义：** 解析工作目录\n**通用义：** 一个函数\n**依据：** 1'])
  assert.equal(sense, '解析工作目录')
  assert.equal(general, '一个函数')
  const listed = collect(['- 项目义：租约\n- 通用义：凭证\n依据：1'])
  assert.equal(listed.sense, '租约')
  assert.equal(listed.general, '凭证')
})

test('加粗套在标记词上（**项目义**：）与 parseAnswer 同样可流式识别', () => {
  const whole = collect(['**项目义**：解析工作目录\n**通用义**：一个函数\n**依据**：1'])
  assert.equal(whole.sense, '解析工作目录')
  assert.equal(whole.general, '一个函数')
  const byChar = collect(Array.from('**项目义**：解析工作目录\n**通用义**：一个函数\n**依据**：1'))
  assert.equal(byChar.sense, '解析工作目录')
  assert.equal(byChar.general, '一个函数')
})

test('以标记词开头但没有冒号的行被跳过，后续标记行照常流式', () => {
  const { sense, general } = collect(['项目义相关说明见下\n项目义：真正答案\n通用义：一个函数\n依据：1'])
  assert.equal(sense, '真正答案')
  assert.equal(general, '一个函数')
  const byChar = collect(Array.from('项目义相关说明见下\n项目义：真正答案\n通用义：一个函数\n依据：1'))
  assert.equal(byChar.sense, '真正答案')
  assert.equal(byChar.general, '一个函数')
})

test('夹在两个标记行之间的 prose 行：暂态随当前层下发，done 覆盖后与 parseAnswer 一致', () => {
  // parseAnswer 会丢掉这行，流式期间随 sense 暂态显示；done 的权威结果不含它（plan §6 取舍）。
  const { sense, general } = collect(['项目义：第一句\n项目义相关说明见下\n通用义：一个函数\n依据：1'])
  assert.equal(sense, '第一句\n项目义相关说明见下')
  assert.equal(general, '一个函数')
})

test('半角冒号同样识别', () => {
  const { sense, general } = collect(['项目义: 解析工作目录\n通用义: 一个函数\n依据: 1'])
  assert.equal(sense, '解析工作目录')
  assert.equal(general, '一个函数')
})

test('没有任何标记时不下发任何文字（done 的权威值兜底）', () => {
  const { sense, general } = collect(['就是一个函数', '，用来解析工作目录。'])
  assert.equal(sense, '')
  assert.equal(general, '')
})

test('依据行之后不再下发任何文字', () => {
  const splitter = createSenseSplitter()
  splitter.feed('项目义：解析\n通用义：一个函数\n依据：1')
  const tail = splitter.feed('， 3，还有更多文字')
  assert.equal(tail.senseDelta, '')
  assert.equal(tail.generalDelta, '')
})

test('正文里恰好含「项目义」字样不被误切', () => {
  const { sense } = collect(['项目义：本项目的项目义指访问凭证\n通用义：一个词\n依据：1'])
  assert.equal(sense, '本项目的项目义指访问凭证')
})

test('标记只认行首：值里换行后的正文不会触发切段，真正的下一行才会', () => {
  const { sense, general } = collect(['项目义：第一行说通用义不换行\n通用义：第二行\n依据：1'])
  assert.equal(sense, '第一行说通用义不换行')
  assert.equal(general, '第二行')
})

test('首层未完成时第二层不先行下发：两层严格按顺序出现', () => {
  const splitter = createSenseSplitter()
  const first = splitter.feed('项目义：只喂了第一层')
  assert.equal(first.senseDelta, '只喂了第一层')
  assert.equal(first.generalDelta, '')
  const second = splitter.feed('\n通用义：第二层到了')
  assert.equal(second.senseDelta, '')
  assert.equal(second.generalDelta, '第二层到了')
})
