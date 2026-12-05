// 插件管理器元数据测试（PD-03 DST-112 / AC-006）。
// 工作目录：containers/dsh-projdict。

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const readJson = (relative) => JSON.parse(readFileSync(`${ROOT}${relative}`, 'utf8'))

test('DST-112 package.json 声明图标、locale 导出与发布白名单', () => {
  const manifest = readJson('package.json')
  assert.equal(manifest.icon, './icon.svg')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  for (const entry of ['lib', 'cordis.patch.yml', 'locale', 'docs', 'icon.svg']) {
    assert.ok(manifest.files.includes(entry), `files 缺少 ${entry}`)
  }
})

test('DST-112 中英 locale 都有标题、说明与详情路径', () => {
  for (const locale of ['locale/zh.json', 'locale/en.json']) {
    const meta = readJson(locale).meta
    assert.equal(typeof meta.title, 'string')
    assert.ok(meta.title.trim().length > 0, `${locale} 缺 title`)
    assert.equal(typeof meta.description, 'string')
    assert.ok(meta.description.trim().length > 0, `${locale} 缺 description`)
    assert.equal(meta.detail, 'docs/DETAIL.md')
  }
  assert.equal(readJson('locale/zh.json').meta.title, '项目词典')
})

test('DST-112 详情文档与图标存在，图标是自包含的 SVG', () => {
  const detail = `${ROOT}docs/DETAIL.md`
  assert.ok(existsSync(detail))
  assert.ok(statSync(detail).size > 200)
  assert.match(readFileSync(detail, 'utf8'), /保存为新会话/)

  const icon = readFileSync(`${ROOT}icon.svg`, 'utf8')
  assert.ok(statSync(`${ROOT}icon.svg`).size < 256 * 1024)
  assert.match(icon, /^<svg[\s>]/)
  assert.match(icon, /viewBox="0 0 36 36"/)
  for (const forbidden of ['<script', '<style', '<image', 'foreignObject']) {
    assert.equal(icon.includes(forbidden), false, `图标不应包含 ${forbidden}`)
  }
})
