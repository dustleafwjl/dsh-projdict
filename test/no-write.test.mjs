// DST-018 / DST-117：构建产物里没有写操作与浏览器本地存储（静态检查）。
// 对应规格 R-COMMON-003（解释不落盘）与 AC-009；PD-02 R-UX-006 增加的唯一合法写操作
// 是用户点击「复制」时的本机剪贴板写入（navigator.clipboard.writeText），单独放行。
// PD-03 的「保存为新会话」是用户二次确认后的显式动作：它调用宿主会话服务写新会话，
// 不写工作区文件、不使用浏览器存储；本检查仍守住 Host 无文件写入与 Client 无浏览器存储。
// 工作目录：containers/dsh-projdict（先 pnpm build，再 pnpm test）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const LIB = fileURLToPath(new URL('../lib/', import.meta.url))

/** Host 产物：lib 顶层的 .js 文件。lib/client/ 与 lib/client.js 属于 Client，不算 Host。 */
function hostArtifacts() {
  return readdirSync(LIB, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.js') && entry.name !== 'client.js')
    .map(entry => ({ name: `lib/${entry.name}`, text: readFileSync(`${LIB}${entry.name}`, 'utf8') }))
}

function clientArtifact() {
  return { name: 'lib/client.js', text: readFileSync(`${LIB}client.js`, 'utf8') }
}

/** `node:fs`、`node:fs/promises` 这类文件模块的导入，ESM 与 require 两种写法都算。 */
const FS_IMPORT = /["']node:fs(?:[/-][a-z]+)?["']/
const HOST_WRITE_CALLS = ['writeText', 'writeBytes', 'editText', 'deleteFile', 'mkdir', 'rename']
const CLIENT_STORAGE = ['localStorage', 'sessionStorage', 'indexedDB']

function count(text, word) {
  return text.split(word).length - 1
}

/** `writeText` 总数减去 `clipboard.writeText`（本机剪贴板复制，唯一放行的写操作）。 */
function nonClipboardWriteTextCount(text) {
  return count(text, 'writeText') - count(text, 'clipboard.writeText')
}

test('DST-018 Host 产物：没有 node:fs 导入，六类写操作调用各 0 处', () => {
  const files = hostArtifacts()
  assert.ok(files.length > 0, '没有找到 Host 产物，先执行 pnpm build')
  assert.ok(files.some(file => file.name === 'lib/index.js'), 'Host 入口 lib/index.js 不存在')
  for (const file of files) {
    assert.equal(FS_IMPORT.test(file.text), false, `${file.name} 导入了 node:fs`)
    for (const call of HOST_WRITE_CALLS) {
      assert.equal(count(file.text, call), 0, `${file.name} 出现了 ${call}`)
    }
  }
})

test('DST-018 Client 产物：不导入 node:fs；剪贴板复制之外没有写操作；浏览器本地存储各 0 处', () => {
  const client = clientArtifact()
  assert.equal(FS_IMPORT.test(client.text), false, `${client.name} 导入了 node:fs`)
  assert.equal(
    nonClipboardWriteTextCount(client.text), 0,
    `${client.name} 出现了剪贴板之外的 writeText`,
  )
  for (const storage of CLIENT_STORAGE) {
    assert.equal(count(client.text, storage), 0, `${client.name} 出现了 ${storage}`)
  }
})

test('DST-018 检查器自身有效：对正例报出，对反例放行', () => {
  // 正例必须被识别，否则上面两条断言只是空转。
  assert.equal(FS_IMPORT.test('import { readFileSync } from "node:fs"'), true)
  assert.equal(FS_IMPORT.test("import { readFile } from 'node:fs/promises'"), true)
  assert.equal(FS_IMPORT.test('const fs = require("node:fs")'), true)
  // 反例：Host 会用到的非文件模块不算；剪贴板复制是唯一放行的写操作（PD-02 R-UX-006）。
  assert.equal(FS_IMPORT.test('from "node:http"'), false)
  assert.equal(FS_IMPORT.test('from "node:path"'), false)
  assert.equal(count('const renameThing = 1; rename(x)', 'rename'), 2)
  assert.equal(count('const renamed = 1', 'rename'), 1)
  assert.equal(nonClipboardWriteTextCount('navigator.clipboard.writeText(text)'), 0)
  assert.equal(nonClipboardWriteTextCount('fs.writeText(target, text)'), 1)
  assert.equal(nonClipboardWriteTextCount('clipboard.writeText(a); writeText(b)'), 1)
})

test('插件独立：清单、依赖与全部构建产物里都没有 dsh-loupe', () => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const manifest = JSON.parse(readFileSync(`${root}package.json`, 'utf8'))
  const dependencyGroups = ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies']
  for (const group of dependencyGroups) {
    const deps = manifest[group] ?? {}
    assert.equal('dsh-loupe' in deps, false, `package.json 的 ${group} 里有 dsh-loupe`)
  }
  // 构建产物里不得出现 dsh-loupe 的模块导入，说明运行时不加载它。
  const artifacts = [...hostArtifacts(), clientArtifact()]
  for (const file of artifacts) {
    assert.equal(/(?:require\(|from\s*)["']dsh-loupe["']/.test(file.text), false, `${file.name} 导入了 dsh-loupe`)
  }
})
