import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { act } from 'react'
import { KitTabs, SubCard } from './kit.js'
import type { TabItem } from '@openchamber/sdk/ui'

/**
 * kit 基建单测（UI 对齐改造 Stage 1）：
 *   · SubCard：折叠/展开语义（D1）——标题行 aria-expanded、折叠态摘要行、
 *     展开态 children、defaultOpen、onOpenChange（遮罩复位承接点）。
 *   · KitTabs：经**真实 mountTabs**（jsdom，无 mock，tabs 只依赖 DOM）验证
 *     绑定与浅比较守卫（D6）——视觉 props 均等时跳过 update（键盘焦点不被
 *     peerlog 式重渲染打掉），activeId 变化才重画。
 */

const ITEMS: TabItem[] = [
  { id: 'forward', label: '控制端转发' },
  { id: 'instance', label: '远程实例' },
  { id: 'app', label: '远程 OpenChamber' },
]

describe('SubCard（D1 折叠区原语）', () => {
  it('默认折叠：摘要行可见、children 不在 DOM、aria-expanded=false；点标题行展开', async () => {
    await act(async () => {
      render(
        <SubCard title="日志" summary="控制端 5 行 · 远程实例 2 行">
          <div>日志内容行</div>
        </SubCard>,
      )
    })
    expect(screen.getByText('控制端 5 行 · 远程实例 2 行')).toBeTruthy()
    expect(screen.queryByText('日志内容行')).toBeNull()
    const head = screen.getByRole('button', { name: /日志/ }) as HTMLButtonElement
    expect(head.getAttribute('aria-expanded')).toBe('false')

    await act(async () => { head.click() })
    expect(screen.getByText('日志内容行')).toBeTruthy()
    expect(screen.queryByText('控制端 5 行 · 远程实例 2 行')).toBeNull()
    expect(head.getAttribute('aria-expanded')).toBe('true')

    await act(async () => { head.click() })
    expect(screen.queryByText('日志内容行')).toBeNull()
    expect(head.getAttribute('aria-expanded')).toBe('false')
  })

  it('defaultOpen=true：进入即展开（动作拉起的卡，锚文本可见）', async () => {
    await act(async () => {
      render(
        <SubCard title="检查结果" summary="2 项未通过" defaultOpen>
          <div>检查结果内容行</div>
        </SubCard>,
      )
    })
    expect(screen.getByText('检查结果内容行')).toBeTruthy()
    expect(screen.queryByText('2 项未通过')).toBeNull()
    const head = screen.getByRole('button', { name: /检查结果/ }) as HTMLButtonElement
    expect(head.getAttribute('aria-expanded')).toBe('true')
  })

  it('onOpenChange 随每次切换收到最新开合态（收起=false 是面板复位会话态的钩子）', async () => {
    const onOpenChange = vi.fn()
    await act(async () => {
      render(
        <SubCard title="配对链接" summary="已生成" onOpenChange={onOpenChange}>
          <div>配对链接内容行</div>
        </SubCard>,
      )
    })
    const head = screen.getByRole('button', { name: /配对链接/ }) as HTMLButtonElement
    await act(async () => { head.click() })
    await act(async () => { head.click() })
    expect(onOpenChange).toHaveBeenCalledTimes(2)
    expect(onOpenChange).toHaveBeenNthCalledWith(1, true)
    expect(onOpenChange).toHaveBeenNthCalledWith(2, false)
  })
})

describe('KitTabs（D6：真实 mountTabs + 浅比较守卫）', () => {
  it('真实轨道渲染：active 徽章 aria-selected、count 进位、点选回调带 id', async () => {
    const onChange = vi.fn()
    const items = [...ITEMS, { id: 'peer', label: '带计数', count: 3 }]
    await act(async () => { render(<KitTabs items={items} activeId="instance" onChange={onChange} />) })
    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(4)
    const active = tabs.find((el) => el.getAttribute('data-id') === 'instance')
    expect(active?.getAttribute('aria-selected')).toBe('true')
    expect(active?.getAttribute('tabindex')).toBe('0')
    expect(screen.getByText('3')).toBeTruthy()

    await act(async () => { tabs[2]!.click() })
    expect(onChange).toHaveBeenCalledWith('app')
  })

  it('浅比较守卫：视觉 props 均等（哪怕 onChange 每渲染新闭包）跳过 update——键盘焦点不被打掉', async () => {
    const view = await act(async () => render(<KitTabs items={ITEMS} activeId="forward" onChange={() => {}} />))
    const active = screen.getAllByRole('tab').find((el) => el.getAttribute('data-id') === 'forward')!
    await act(async () => { active.focus() })
    expect(document.activeElement).toBe(active)

    // 模拟 5 秒 peerlog 轮询：重渲染、items/activeId 同值、onChange 新闭包——
    // 守卫应跳过 update（tabs.js 的 update 会 clearNode 重挂全部按钮，焦点即失）。
    await act(async () => { view.rerender(<KitTabs items={ITEMS} activeId="forward" onChange={() => {}} />) })
    expect(document.activeElement).toBe(active)

    // activeId 变化：守卫放行，真实重画——新 active 挂 aria-selected。
    await act(async () => { view.rerender(<KitTabs items={ITEMS} activeId="app" onChange={() => {}} />) })
    expect(document.activeElement).not.toBe(active)
    const nowActive = screen.getAllByRole('tab').find((el) => el.getAttribute('data-id') === 'app')
    expect(nowActive?.getAttribute('aria-selected')).toBe('true')
  })

  it('items 内容变化（标签/计数）穿透守卫：重画后新文案可见', async () => {
    const view = await act(async () => render(<KitTabs items={ITEMS} activeId="forward" onChange={() => {}} />))
    const renamed: TabItem[] = [{ id: 'forward', label: '控制端转发（尾 80 行）' }, ITEMS[1]!, ITEMS[2]!]
    await act(async () => { view.rerender(<KitTabs items={renamed} activeId="forward" onChange={() => {}} />) })
    expect(screen.getByText('控制端转发（尾 80 行）')).toBeTruthy()
  })
})
