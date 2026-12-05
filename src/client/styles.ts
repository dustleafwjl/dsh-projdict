/**
 * dsh-projdict 的样式注入（src/client/styles.ts）。
 *
 * 规格：docs/features/PD-02-ux-polish/spec.md 的 R-UX-001（骨架行）、R-UX-007（hover /
 * 焦点环 / 入场动画）、R-UX-009（颜色一律用宿主 `--dsw-*` token 带字面量回退）。
 *
 * 宿主的浮层插槽不提供样式通道，这里在调用时向 `document.head` 插入一条
 * `<style data-dsh-projdict="styles">`；所有选择器都挂在 `[data-dsh-projdict="…"]`
 * 上，不污染宿主界面。幂等：已存在同标记的 style 元素时直接跳过。
 * 布局仍由组件的 inline style 负责（见 src/client/FloatWindow.tsx），本表只管
 * hover、焦点环与动效这类 inline style 写不了的声明。
 */

/** 组件侧 DOM 钩子与样式表共用的属性名。 */
const STYLE_ATTR = 'data-dsh-projdict'
/** 本样式表的标记值，区别于组件上的 window / entry 等钩子值。 */
const STYLE_MARKER_VALUE = 'styles'

/**
 * 样式表内容。注意：
 * - hover 底色必须 `!important`：入口与浮窗内按钮的常态底色写在 inline style 里，
 *   普通样式表声明压不过 inline style，不加就永远看不到 hover 反馈（AC-008）。
 * - 动画（含 keyframes）全部包在 `prefers-reduced-motion: no-preference` 里；
 *   开启「减少动态效果」时骨架行停留在外面的静态低透明度底色上（R-UX-007）。
 * - 颜色与圆角全部用宿主 token，带回退字面量；回退用半透明灰，明暗主题都可读。
 */
const CSS_TEXT = /* css */ `
[data-dsh-projdict="entry"]:hover,
[data-dsh-projdict="window"] button:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14)) !important;
}

[data-dsh-projdict="entry"]:focus-visible,
[data-dsh-projdict="window"] button:focus-visible,
[data-dsh-projdict="followup-input"]:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, currentColor);
  outline-offset: 1px;
}

/* 失败文案：error token 在暗色下约 4.2:1，与主文字色混合后亮色压深、暗色提亮（PD-03 R-QUERY-022）。 */
[data-dsh-projdict="error"],
[data-dsh-projdict="followup-error"],
[data-dsh-projdict="save-note"][data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, #c62828);
  color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #c62828) 82%, var(--dsw-alias-label-primary, #1f2329));
}

/* 骨架行：约一行高（与 13px/20px 的正文行框齐平，换成文字时不跳动）、圆角、低透明度底色。 */
[data-dsh-projdict="skeleton"] {
  height: 20px;
  border-radius: var(--dsw-radius-xs, 4px);
  background: var(--dsw-alias-label-dimmed, rgba(128, 128, 128, 0.28));
}

@media (prefers-reduced-motion: no-preference) {
  /* 浮窗入场：fade + scale，opacity 0→1、scale .96→1，约 140ms ease-out。 */
  [data-dsh-projdict="window"] {
    animation: dsh-projdict-window-in 140ms ease-out;
  }

  /* 骨架行脉冲：靠透明度呼吸，不引入新的色值。 */
  [data-dsh-projdict="skeleton"] {
    animation: dsh-projdict-skeleton-pulse 1.4s ease-in-out infinite;
  }

  @keyframes dsh-projdict-window-in {
    from {
      opacity: 0;
      transform: scale(0.96);
    }
    to {
      opacity: 1;
      transform: scale(1);
    }
  }

  @keyframes dsh-projdict-skeleton-pulse {
    from {
      opacity: 1;
    }
    50% {
      opacity: 0.45;
    }
    to {
      opacity: 1;
    }
  }
}
`

/**
 * 注入本插件的样式表；重复调用是空操作。
 * 调用方是 src/client/index.tsx（在 apply 的 effect 里调用一次）。
 */
export function injectProjdictStyles(): void {
  const selector = `style[${STYLE_ATTR}="${STYLE_MARKER_VALUE}"]`
  if (document.querySelector(selector) !== null) return
  const element = document.createElement('style')
  element.setAttribute(STYLE_ATTR, STYLE_MARKER_VALUE)
  element.textContent = CSS_TEXT
  document.head.append(element)
}
