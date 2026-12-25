import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  mountBadge, mountBanner, mountButton, mountCheckbox, mountEmpty, mountList, mountMenu, mountSelect,
  mountSeparator, mountSpinner, mountSwitch, mountTabs, mountTextField,
  type BadgeProps, type BannerProps, type ButtonProps, type CheckboxProps, type EmptyProps,
  type Handle, type ListProps, type MenuProps, type SelectProps, type SeparatorProps, type SpinnerProps,
  type TabItem, type TextFieldProps, type TabsProps,
} from '@openchamber/sdk/ui'

/** Every kit mount has this shape: `update` merges props, `dispose` unpaints. */
type Mount<P> = (root: Element, props: P) => Handle<P>

/**
 * Bind one kit primitive to React.
 *
 * The kit is imperative by design — mount once, then push prop changes through
 * `update`, which repaints in place. That matters beyond style: rebuilding the
 * text field on every keystroke would drop the caret, and rebuilding the select
 * would close its popup. So mount happens in a `[]`-deps effect and everything
 * after it goes through `update`.
 */
function useKit<P>(mount: Mount<P>, props: P) {
  const ref = useRef<HTMLSpanElement | null>(null)
  const handle = useRef<Handle<P> | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount once; later renders go through update
  useEffect(() => {
    const root = ref.current
    if (!root) return
    const mounted = mount(root, props)
    handle.current = mounted
    return () => {
      handle.current = null
      mounted.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- first props only; later renders use update
  }, [])

  useEffect(() => { handle.current?.update(props) })

  return ref
}

/** The kit paints the host's own components; the wrapper only has to stay out of layout.
 *  `title` 不是 kit 契约的一部分（ButtonProps/BadgeProps 没有），但 H3 规则 21 要求
 *  禁用必须自我解释——由包裹 span 承载。注意（评审⑪二轮）：.oc-kit 在 guest.css 里
 *  是 display:contents（无生成盒），Chromium 系沿扁平树命中祖先仍能弹 tooltip
 *  （blink HitTestResult::Title），跨引擎不可依赖；KitMenu 因此把 title 挪到触发
 *  按钮本体（见下），其余控件的 span 承载是既有口径、本批不动。 */
export function KitButton(props: ButtonProps & { title?: string }) {
  const { title, ...rest } = props
  return <span ref={useKit(mountButton, rest)} className="oc-kit" title={title} />
}

export function KitBadge(props: BadgeProps & { title?: string }) {
  const { title, ...rest } = props
  return <span ref={useKit(mountBadge, rest)} className="oc-kit" title={title} />
}

export function KitField(props: TextFieldProps) {
  return <span ref={useKit(mountTextField, props)} className="oc-kit" />
}

export function KitSelect(props: SelectProps) {
  return <span ref={useKit(mountSelect, props)} className="oc-kit" />
}

export function KitEmpty(props: EmptyProps) {
  return <span ref={useKit(mountEmpty, props)} className="oc-kit" />
}

export function KitSpinner(props: SpinnerProps) {
  return <span ref={useKit(mountSpinner, props)} className="oc-kit" />
}

export function KitBanner(props: BannerProps) {
  return <span ref={useKit(mountBanner, props)} className="oc-kit" />
}

export function KitCheck(props: CheckboxProps) {
  return <span ref={useKit(mountCheckbox, props)} className="oc-kit" />
}

export function KitSwitch(props: CheckboxProps & { title?: string }) {
  const { title, ...rest } = props
  return <span ref={useKit(mountSwitch, rest)} className="oc-kit" title={title} />
}

export function KitSeparator(props: SeparatorProps) {
  return <span ref={useKit(mountSeparator, props)} className="oc-kit" />
}

export function KitList(props: ListProps) {
  return <span ref={useKit(mountList, props)} className="oc-kit" />
}

/**
 * D1 SubCard 原语：卡内折叠区 = 标题行（chevron 150ms 旋转，aria-expanded）+
 * **折叠态摘要行** + 展开态 children。语义 = 官方「折叠后留一行状态」——替换
 * 旧的「收起 = 整卡消失」习语（面板 6 处子卡收起钮 + 详情文本钮）。
 *
 * children **条件挂载**：折叠即离场（与被替换的旧实现同形，测试的「收起后
 * 不可见」断言、audit 的 HAS_TEXT 等待语义都不变）；展开挂载播 `.oc-in`
 * 150ms fade+rise（motion v2 既有档，非新时长）。
 *
 * 折叠不再清卡 ⇒ 会话态的复位（如配对链接/界面密码的遮罩复位，R3#4/#7）由
 * `onOpenChange(false)` 承接——面板在收起时清「已显示」标志。
 */
export function SubCard(props: {
  title: string
  /** 折叠态摘要行——折叠时唯一可见的状态（一句话）。 */
  summary?: ReactNode
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  children: ReactNode
}) {
  const [open, setOpen] = useState(props.defaultOpen ?? false)
  const toggle = () => {
    const next = !open
    setOpen(next)
    props.onOpenChange?.(next)
  }
  return (
    <div className="oc-subcard">
      <button type="button" className="oc-subcard-head" aria-expanded={open} onClick={toggle}>
        <KitIcon name="chevron" size={12} />
        <span className="oc-card-title oc-truncate">{props.title}</span>
        {open ? null : (
          <span className="oc-subcard-summary oc-xs oc-muted oc-truncate">{props.summary}</span>
        )}
      </button>
      {open ? <div className="oc-subcard-body oc-col oc-in">{props.children}</div> : null}
    </div>
  )
}

/**
 * D6：SDK tabs 的 React 绑定，带**浅比较守卫**（守卫在绑定层，不碰 SDK）。
 * tabs.js 的 update() 是全量重建（clearNode 后重挂全部 tab 按钮），而 useKit
 * 的 update 每渲染都跑——面板里 5 秒 peerlog 轮询这类高频重渲染会反复打掉
 * tab 轨道的键盘焦点。所以视觉 props（items 的 id/label/count、activeId、
 * trackBackground）均等时跳过 update。
 *
 * 跳过时旧监听捕获的还是上一次 paint 的 props ⇒ **onChange 闭包不得依赖会变
 * 的渲染值**（面板侧走函数式 patchCard，天然满足；本组件契约之一）。
 */
export function KitTabs(props: TabsProps) {
  const ref = useRef<HTMLSpanElement | null>(null)
  const handle = useRef<Handle<TabsProps> | null>(null)
  const painted = useRef<{ items: TabItem[]; activeId: string; trackBackground: boolean } | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount once; later renders go through the guarded update
  useEffect(() => {
    const root = ref.current
    if (!root) return
    const mounted = mountTabs(root, props)
    handle.current = mounted
    painted.current = { items: props.items, activeId: props.activeId, trackBackground: props.trackBackground === true }
    return () => {
      handle.current = null
      painted.current = null
      mounted.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- first props only; later renders use the guarded update
  }, [])

  useEffect(() => {
    const prev = painted.current
    const next = { items: props.items, activeId: props.activeId, trackBackground: props.trackBackground === true }
    const same = prev !== null
      && prev.activeId === next.activeId
      && prev.trackBackground === next.trackBackground
      && prev.items.length === next.items.length
      && prev.items.every((it, i) => {
        const cur = next.items[i]
        return cur.id === it.id && cur.label === it.label && cur.count === it.count
      })
    if (same) return
    painted.current = next
    handle.current?.update(props)
  })

  return <span ref={ref} className="oc-kit" />
}

/** `title`（H3 规则 21，评审⑪二轮修正）：挂到 mountMenu 造出的**触发按钮本体**上。
 *  包裹层 span.oc-kit 与外层 .oc-menu-more 在 guest.css 里都是 display:contents——
 *  两个包裹层都没有生成盒，title 放在谁身上都等于放在无盒元素上；SDK 触发按钮
 *  （.oc-sdk-btn，inline-flex）是这里唯一确定生成盒子的元素。update() 只重绘按钮
 *  不重建节点（menu.js 挂载时创建一次 triggerNode），所以每次渲染后回填属性即可。 */
export function KitMenu(props: MenuProps & { title?: string }) {
  const { title, ...rest } = props
  const ref = useKit(mountMenu, rest)
  useEffect(() => {
    const btn = ref.current?.querySelector('button')
    if (!btn) return
    if (title) btn.setAttribute('title', title)
    else btn.removeAttribute('title')
  })
  return <span ref={ref} className="oc-kit" />
}

/**
 * 分段开关（方向 A；全局选项原则：≤5 个互斥选项用可见控件，不用下拉）。
 * 真实 radio input（宿主建议的原语义元素；同 name 分组内原生键盘箭头导航）+
 * label 即段钮：选中段实底 = --interactive-selection + --interactive-selection-
 * foreground（kit 触发器同款令牌，:has(:checked) 驱动），未选段弱化 =
 * --surface-muted-foreground。`hint` = 选中项的说明——下拉弹层里的选项 hint
 * 文案平移到选中态下方，一句不丢。即时切换无过渡（动效表外零条目）。
 * `xs` = 行内紧凑档（差异表格控制列）；默认档给表单字段。name 用 useId 逐实例
 * 隔离——无 form 包裹时同名 radio 在文档级分组，跨卡会互相顶掉选中态。
 */
export function KitSegmented(props: {
  label?: string
  value: string
  options: Array<{ id: string; label: string; hint?: string }>
  onChange: (id: string) => void
  size?: 'md' | 'xs'
}) {
  const group = useId()
  const selected = props.options.find((o) => o.id === props.value)
  const cls = `oc-seg${props.size === 'xs' ? ' oc-seg-xs' : ''}`
  return (
    <span className={cls}>
      {props.label ? <span className="oc-seg-label">{props.label}</span> : null}
      <span className="oc-seg-track" role="radiogroup" aria-label={props.label}>
        {props.options.map((o) => (
          <label key={o.id} className="oc-seg-btn" data-on={o.id === props.value ? 'true' : 'false'}>
            <input
              type="radio"
              className="oc-seg-input"
              name={`oc-seg-${group}`}
              value={o.id}
              checked={o.id === props.value}
              onChange={() => props.onChange(o.id)}
              aria-label={o.label}
            />
            {o.label}
          </label>
        ))}
      </span>
      {selected?.hint ? <span className="oc-seg-hint">{selected.hint}</span> : null}
    </span>
  )
}

/**
 * SDK 图标（Remixicon outlines）。SDK 的 `icon()` 没有从 `@openchamber/sdk/ui`
 * 出口导出（kit 控件内部自用），这里按 `icons.js` 的原 path 复刻——同一套图标
 * 体系，不引入第二种视觉语言。颜色跟 `currentColor`（宿主令牌）。
 */
const ICON_PATHS = {
  chevron: 'M12 13.172l4.95-4.95 1.414 1.414L12 16 5.636 9.636 7.05 8.222z',
  check: 'M10 15.172l9.192-9.193 1.415 1.414L10 18l-6.364-6.364 1.414-1.414z',
  close: 'M12 10.586l4.95-4.95 1.414 1.414-4.95 4.95 4.95 4.95-1.414 1.414-4.95-4.95-4.95 4.95-1.414-1.414 4.95-4.95-4.95-4.95L7.05 5.636z',
  /** ⚠ = Remixicon `alert-line`（System/alert-line.svg），path 逐字节取自
   *  node_modules/@remixicon/react（依赖已在 package.json，H7§1.3「同 path 复用」）；
   *  与宿主 `@remixicon/react ^4.7.0` 的同名图标 path 一致（本机 tarball 实比）。 */
  warn: 'M12.8659 3.00017L22.3922 19.5002C22.6684 19.9785 22.5045 20.5901 22.0262 20.8662C21.8742 20.954 21.7017 21.0002 21.5262 21.0002H2.47363C1.92135 21.0002 1.47363 20.5525 1.47363 20.0002C1.47363 19.8246 1.51984 19.6522 1.60761 19.5002L11.1339 3.00017C11.41 2.52187 12.0216 2.358 12.4999 2.63414C12.6519 2.72191 12.7782 2.84815 12.8659 3.00017ZM10.9999 16.0002V18.0002H12.9999V16.0002H10.9999ZM10.9999 9.00017V14.0002H12.9999V9.00017H10.9999Z',
} as const

export type KitIconName = keyof typeof ICON_PATHS

export function KitIcon({ name, size = 12 }: { name: KitIconName; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true" className="oc-icon">
      <path d={ICON_PATHS[name]} />
    </svg>
  )
}
