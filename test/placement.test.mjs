// DST-006：入口与浮窗的定位计算。断言直接打在构建产物 lib/client/placement.js 上。
// 对应规格 R-QUERY-018（浮窗不遮挡选区）与 R-QUERY-019（入口避让其他划词插件）。
// 工作目录：containers/dsh-projdict（先 pnpm build，再 pnpm test）。

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AVOID_GAP, ENTRY_GAP, VIEWPORT_MARGIN, WINDOW_GAP,
  avoidOthers, intersects, placeEntry, placeWindow,
} from '../lib/client/placement.js'

const viewport = { width: 1280, height: 720 }
const windowSize = { width: 360, height: 200 }

/** 四边都在视口内（留白之外）。 */
function withinViewport(rect, vp = viewport) {
  return rect.left >= VIEWPORT_MARGIN && rect.top >= VIEWPORT_MARGIN
    && rect.right <= vp.width - VIEWPORT_MARGIN && rect.bottom <= vp.height - VIEWPORT_MARGIN
}

test('DST-006 选区在视口底部：浮窗翻到选区上方，与选区不相交，四边在视口内', () => {
  const selection = { left: 400, top: 650, right: 600, bottom: 670 }
  const placed = placeWindow(selection, windowSize, viewport)
  assert.equal(placed.side, 'above')
  assert.equal(placed.rect.bottom, selection.top - WINDOW_GAP)
  assert.equal(intersects(placed.rect, selection), false)
  assert.equal(withinViewport(placed.rect), true)
})

test('DST-006 选区贴左边缘：浮窗与选区左对齐，但不越出留白', () => {
  const selection = { left: 0, top: 100, right: 80, bottom: 120 }
  const placed = placeWindow(selection, windowSize, viewport)
  assert.equal(placed.side, 'below')
  assert.equal(placed.rect.top, selection.bottom + WINDOW_GAP)
  assert.equal(placed.rect.left, VIEWPORT_MARGIN)
  assert.equal(intersects(placed.rect, selection), false)
  assert.equal(withinViewport(placed.rect), true)
})

test('DST-006 选区贴右边缘：浮窗右缘被夹回视口内', () => {
  const selection = { left: 1200, top: 100, right: 1280, bottom: 120 }
  const placed = placeWindow(selection, windowSize, viewport)
  assert.equal(placed.rect.right, viewport.width - VIEWPORT_MARGIN)
  assert.equal(intersects(placed.rect, selection), false)
  assert.equal(withinViewport(placed.rect), true)
})

test('DST-006 选区在视口顶部：浮窗放下方；两侧都放不下时按可用高度收口，仍不相交', () => {
  const top = { left: 400, top: 0, right: 600, bottom: 20 }
  const below = placeWindow(top, windowSize, viewport)
  assert.equal(below.side, 'below')
  assert.equal(below.rect.top, top.bottom + WINDOW_GAP)

  // 上方空间 380、下方空间 280：两边都放不下 600，取空间大的上方并按 380 收口。
  const middle = { left: 400, top: 400, right: 600, bottom: 420 }
  const huge = { width: 360, height: 600 }
  const squeezed = placeWindow(middle, huge, viewport)
  assert.equal(squeezed.side, 'above')
  assert.equal(squeezed.maxHeight, middle.top - WINDOW_GAP - VIEWPORT_MARGIN)
  assert.equal(squeezed.rect.bottom, middle.top - WINDOW_GAP)
  assert.equal(squeezed.rect.top, VIEWPORT_MARGIN)
  assert.equal(intersects(squeezed.rect, middle), false)
})

test('入口：默认在选区下方 6 像素并水平居中；下方放不下翻到上方；左右不越出留白', () => {
  const entrySize = { width: 61, height: 32 }
  const normal = { left: 752, top: 103, right: 901, bottom: 122 }
  const placed = placeEntry(normal, entrySize, viewport)
  assert.equal(placed.side, 'below')
  assert.equal(placed.rect.top, normal.bottom + ENTRY_GAP)
  assert.equal(placed.rect.left + placed.rect.right, normal.left + normal.right)
  assert.equal(intersects(placed.rect, normal), false)

  const bottom = { left: 752, top: 690, right: 901, bottom: 709 }
  const flipped = placeEntry(bottom, entrySize, viewport)
  assert.equal(flipped.side, 'above')
  assert.equal(flipped.rect.bottom, bottom.top - ENTRY_GAP)
  assert.equal(intersects(flipped.rect, bottom), false)

  const leftEdge = placeEntry({ left: 0, top: 100, right: 20, bottom: 120 }, entrySize, viewport)
  assert.equal(leftEdge.rect.left, VIEWPORT_MARGIN)
  const rightEdge = placeEntry({ left: 1260, top: 100, right: 1280, bottom: 120 }, entrySize, viewport)
  assert.equal(rightEdge.rect.right, viewport.width - VIEWPORT_MARGIN)
})

test('入口避让：与 dsh-loupe 气泡同处选区下方时排到它右侧，左缘不小于它的右缘，两者不相交', () => {
  const selection = { left: 950, top: 103, right: 1099, bottom: 122 }
  const entrySize = { width: 61, height: 32 }
  const base = placeEntry(selection, entrySize, viewport).rect
  // dsh-loupe 的气泡：选区下方 6 像素、与选区左对齐（实测矩形）。
  const loupe = { left: 950, top: 128, right: 1069, bottom: 164 }
  assert.equal(intersects(base, loupe), true)
  const avoided = avoidOthers(base, [loupe], viewport)
  assert.equal(avoided.left, loupe.right + AVOID_GAP)
  assert.equal(avoided.top, base.top)
  assert.equal(intersects(avoided, loupe), false)
  assert.equal(withinViewport(avoided), true)
})

test('入口避让：右侧放不下时改排到它下方；不相交的障碍不触发移动', () => {
  const entrySize = { width: 61, height: 32 }
  const base = { left: 1210, top: 128, right: 1271, bottom: 160 }
  const wideObstacle = { left: 1100, top: 128, right: 1220, bottom: 164 }
  const moved = avoidOthers(base, [wideObstacle], viewport)
  assert.equal(moved.left, base.left)
  assert.equal(moved.top, wideObstacle.bottom + AVOID_GAP)
  assert.equal(intersects(moved, wideObstacle), false)

  const untouched = { left: 100, top: 500, right: 161, bottom: 532 }
  assert.equal(avoidOthers(untouched, [{ left: 300, top: 100, right: 400, bottom: 140 }], viewport), untouched)
})

test('intersects 自身有效：相交、仅挨边、包含三种情况', () => {
  const a = { left: 0, top: 0, right: 10, bottom: 10 }
  assert.equal(intersects(a, { left: 5, top: 5, right: 15, bottom: 15 }), true)
  assert.equal(intersects(a, { left: 10, top: 0, right: 20, bottom: 10 }), false)
  assert.equal(intersects(a, { left: 2, top: 2, right: 4, bottom: 4 }), true)
})
