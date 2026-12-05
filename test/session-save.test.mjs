// 保存为新会话的纯函数与服务适配测试（PD-03 DST-118/119/120）。
// 工作目录：containers/dsh-projdict（先 pnpm build，再 pnpm test）。

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_SESSION_TEXT_LENGTH, buildSessionText, hasSessionService, saveToNewSession, sessionTitleOf,
} from '../lib/client/session-save.js'

function fakeSessions(overrides = {}) {
  const calls = []
  const reference = {
    ready: Promise.resolve(),
    binding: {
      session: {
        async prompt(content, mode) {
          calls.push(['prompt', content, mode])
          return overrides.promptResult ?? { ok: true, value: { accepted: true } }
        },
        async rename(title) {
          calls.push(['rename', title])
          return overrides.renameResult ?? { ok: true, value: { title } }
        },
      },
    },
    release() { calls.push(['release']) },
  }
  return {
    calls,
    list: {
      getSnapshot: () => ({ byId: { 'session-1': { cwd: 'D:/ws/sample' } } }),
    },
    async create(options) {
      calls.push(['create', options])
      if (overrides.createError) throw overrides.createError
      return 'new-session'
    },
    retain(id, options) {
      calls.push(['retain', id, options])
      return reference
    },
  }
}

const INPUT = {
  text: 'token',
  projectSense: '认证模块签发的短期访问凭证',
  generalSense: '文本单元或凭证',
  evidence: [{ type: '文件', location: 'src/auth/token.ts:12' }],
  turns: [
    { question: '怎么刷新？', answer: '重新申请。', phase: 'ready' },
    { question: '失败轮不该出现', answer: '', phase: 'failed' },
    { question: '在途轮不该出现', answer: '半截', phase: 'loading' },
  ],
}

test('DST-118 buildSessionText：只含可见信息，跳过失败/在途轮，长度有上限', () => {
  const text = buildSessionText(INPUT)
  assert.match(text, /选中内容：token/)
  assert.match(text, /项目义：认证模块签发的短期访问凭证/)
  assert.match(text, /通用义：文本单元或凭证/)
  assert.match(text, /依据：\n- 文件 · src\/auth\/token\.ts:12/)
  assert.match(text, /追问：怎么刷新？\n回答：重新申请。/)
  assert.equal(text.includes('失败轮不该出现'), false)
  assert.equal(text.includes('在途轮不该出现'), false)
  assert.equal(text.includes('半截'), false)
  assert.match(text, /请基于以上内容继续/)

  const long = buildSessionText({
    ...INPUT,
    projectSense: '义'.repeat(3000),
    generalSense: '义'.repeat(3000),
    turns: [{ question: '问'.repeat(200), answer: '答'.repeat(3000), phase: 'ready' }],
  })
  assert.ok(long.length <= MAX_SESSION_TEXT_LENGTH)
  assert.match(long, /…$/)
})

test('DST-120 hasSessionService：缺服务为 false；有 create/retain 为 true', () => {
  assert.equal(hasSessionService(undefined), false)
  assert.equal(hasSessionService({}), false)
  assert.equal(hasSessionService({ create: () => {} }), false)
  assert.equal(hasSessionService({ create: () => {}, retain: () => {} }), true)
})

test('DST-119 saveToNewSession：create → retain → ready → prompt → rename → release，工作区按路径匹配', async () => {
  const sessions = fakeSessions()
  const workspaces = {
    list: { getSnapshot: () => ({ items: [{ workspaceId: 'ws-1', path: 'D:/ws/sample' }] }) },
  }
  const result = await saveToNewSession({
    sessions,
    workspaces,
    sessionId: 'session-1',
    text: buildSessionText(INPUT),
    selection: 'token',
  })
  assert.equal(result.sessionId, 'new-session')
  assert.equal(result.title, '项目词典 · token')
  assert.deepEqual(sessions.calls[0], ['create', { workspaceId: 'ws-1' }])
  assert.equal(sessions.calls[1][0], 'retain')
  assert.equal(sessions.calls[1][1], 'new-session')
  assert.equal(sessions.calls[1][2].source, 'controllerOperation')
  assert.equal(sessions.calls[2][0], 'prompt')
  assert.equal(sessions.calls[2][2], 'queue')
  assert.equal(sessions.calls[2][1][0].type, 'text')
  assert.match(sessions.calls[2][1][0].text, /选中内容：token/)
  assert.equal(sessions.calls[3][0], 'rename')
  assert.equal(sessions.calls.at(-1)[0], 'release')
})

test('DST-119 发送失败：报出失败原因，说明会话已创建，并且一定 release', async () => {
  const sessions = fakeSessions({ promptResult: { ok: false, error: { message: 'MISSING_CREDENTIAL' } } })
  await assert.rejects(
    () => saveToNewSession({ sessions, sessionId: 'session-1', text: '内容', selection: 'token' }),
    (error) => {
      assert.match(error.message, /发送内容失败/)
      assert.match(error.message, /MISSING_CREDENTIAL/)
      assert.match(error.message, /会话已创建/)
      return true
    },
  )
  assert.equal(sessions.calls.at(-1)[0], 'release')
})

test('DST-119 创建失败：报创建失败，不调用 retain', async () => {
  const sessions = fakeSessions({ createError: new Error('workspace unavailable') })
  await assert.rejects(
    () => saveToNewSession({ sessions, sessionId: 'session-1', text: '内容', selection: 'token' }),
    /创建新会话失败：workspace unavailable/,
  )
  assert.equal(sessions.calls.some(call => call[0] === 'retain'), false)
})

test('DST-120 没有会话服务：保存直接报可继续的错误', async () => {
  await assert.rejects(
    () => saveToNewSession({ sessions: undefined, sessionId: 'session-1', text: '内容' }),
    /当前环境没有会话服务/,
  )
})

test('DST-119 保存挂起：超时后报可继续错误，不把按钮永远留在「正在创建」', async () => {
  const sessions = {
    create: () => new Promise(() => {}),
    retain: () => { throw new Error('不应走到 retain') },
  }
  await assert.rejects(
    () => saveToNewSession({ sessions, sessionId: 'session-1', text: '内容', selection: 'token', timeoutMs: 20 }),
    (error) => {
      assert.match(error.message, /创建新会话失败/)
      assert.match(error.message, /保存超时/)
      assert.match(error.message, /会话可能已创建/)
      return true
    },
  )
})

test('DST-118 sessionTitleOf：压平空白、截断、空选区给默认标题', () => {
  assert.equal(sessionTitleOf('  token\n刷新  '), '项目词典 · token 刷新')
  assert.equal(sessionTitleOf('   '), '项目词典对话')
  assert.equal(sessionTitleOf('字'.repeat(100)).length, '项目词典 · '.length + 40)
})
