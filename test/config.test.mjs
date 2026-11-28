// DST-007：配置夹取与默认值。断言直接打在构建产物 lib/config.js 上。
// 工作目录：containers/dsh-projdict（先 pnpm build，再 pnpm test）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, resolveConfig, readTestSwitches } from '../lib/config.js'

const DEFAULTS = {
  recentTurns: 3,
  contextTokenBudget: 2048,
  retrievalTimeoutMs: 1500,
  closeOnOutsideClick: true,
  glossaryPath: '.dsh/glossary.md',
}

test('DST-007 越界的三个整数项被夹到边界', () => {
  const got = resolveConfig({
    recentTurns: 99,
    contextTokenBudget: 1,
    retrievalTimeoutMs: 100000,
  })
  assert.equal(got.recentTurns, 10)
  assert.equal(got.contextTokenBudget, 256)
  assert.equal(got.retrievalTimeoutMs, 10000)
})

test('DST-007 全部缺省时得到规格里的默认值', () => {
  assert.deepEqual(resolveConfig({}), DEFAULTS)
  assert.deepEqual(resolveConfig(undefined), DEFAULTS)
  // 宿主走 Schema 补默认值，结果必须与直接夹取一致。
  assert.deepEqual(resolveConfig(Config({})), DEFAULTS)
})

test('范围内的值原样保留，布尔与路径不被改写', () => {
  const got = resolveConfig({
    recentTurns: 0,
    contextTokenBudget: 8192,
    retrievalTimeoutMs: 200,
    closeOnOutsideClick: false,
    glossaryPath: 'docs/glossary.md',
  })
  assert.deepEqual(got, {
    recentTurns: 0,
    contextTokenBudget: 8192,
    retrievalTimeoutMs: 200,
    closeOnOutsideClick: false,
    glossaryPath: 'docs/glossary.md',
  })
})

test('负数夹到下界；非整数截断；非数字回落到默认值', () => {
  const got = resolveConfig({
    recentTurns: -5,
    contextTokenBudget: 1000.9,
    retrievalTimeoutMs: Number.NaN,
  })
  assert.equal(got.recentTurns, 0)
  assert.equal(got.contextTokenBudget, 1000)
  assert.equal(got.retrievalTimeoutMs, 1500)
})

test('Schema 对越界值不报错：夹取发生在 Schema 之后，而不是让插件装配失败', () => {
  const got = Config({ recentTurns: 99, retrievalTimeoutMs: 100000 })
  assert.equal(got.recentTurns, 99)
  assert.equal(got.retrievalTimeoutMs, 100000)
  assert.equal(resolveConfig(got).recentTurns, 10)
  assert.equal(resolveConfig(got).retrievalTimeoutMs, 10000)
})

test('测试开关：环境里什么都没有时全部关闭', () => {
  assert.deepEqual(readTestSwitches({}), {
    retrievalDelayMs: undefined,
    retrievalFail: false,
    modelFail: false,
    modelStall: false,
    modelStubPath: undefined,
    echoContext: false,
    noWorkspace: false,
  })
})

test('测试开关：七个开关各自只在显式设置时生效', () => {
  const got = readTestSwitches({
    PROJDICT_TEST_RETRIEVAL_DELAY_MS: '5000',
    PROJDICT_TEST_RETRIEVAL_FAIL: '1',
    PROJDICT_TEST_MODEL_FAIL: '1',
    PROJDICT_TEST_MODEL_STALL: '1',
    PROJDICT_TEST_MODEL_STUB: ' C:/temp/stub.txt ',
    PROJDICT_TEST_ECHO_CONTEXT: '1',
    PROJDICT_TEST_NO_WORKSPACE: '1',
  })
  assert.deepEqual(got, {
    retrievalDelayMs: 5000,
    retrievalFail: true,
    modelFail: true,
    modelStall: true,
    modelStubPath: 'C:/temp/stub.txt',
    echoContext: true,
    noWorkspace: true,
  })
})

test('测试开关：布尔开关只认字面量 1，非法的延迟与空路径视为未设置', () => {
  const got = readTestSwitches({
    PROJDICT_TEST_RETRIEVAL_DELAY_MS: '0',
    PROJDICT_TEST_RETRIEVAL_FAIL: 'true',
    PROJDICT_TEST_MODEL_FAIL: 'yes',
    PROJDICT_TEST_MODEL_STUB: '   ',
    PROJDICT_TEST_NO_WORKSPACE: '0',
  })
  assert.equal(got.retrievalDelayMs, undefined)
  assert.equal(got.retrievalFail, false)
  assert.equal(got.modelFail, false)
  assert.equal(got.modelStubPath, undefined)
  assert.equal(got.noWorkspace, false)
})
