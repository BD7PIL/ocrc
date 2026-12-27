import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { act } from 'react'
import { KitTabs, SubCard } from './kit.js'
import type { TabItem } from '@openchamber/sdk/ui'

/**
 * Kit infrastructure tests:
 *   - SubCard: collapse/expand semantics — head row aria-expanded, collapsed
 *     summary line, expanded children, defaultOpen, onOpenChange (the hook
 *     where the panel resets masked state on collapse).
 *   - KitTabs: through the **real mountTabs** (jsdom, no mock — tabs only
 *     touch the DOM), the binding plus its shallow-compare guard: visually
 *     equal props skip update (keyboard focus survives peerlog-style
 *     re-renders); a changed activeId repaints.
 */

const ITEMS: TabItem[] = [
  { id: 'forward', label: 'Control-side forward' },
  { id: 'instance', label: 'Remote instance' },
  { id: 'app', label: 'Remote OpenChamber' },
]

describe('SubCard (collapsible section primitive)', () => {
  it('collapsed by default: summary visible, children out of the DOM, aria-expanded=false; the head row expands', async () => {
    await act(async () => {
      render(
        <SubCard title="Log" summary="Control side 5 lines · remote instance 2 lines">
          <div>log content line</div>
        </SubCard>,
      )
    })
    expect(screen.getByText('Control side 5 lines · remote instance 2 lines')).toBeTruthy()
    expect(screen.queryByText('log content line')).toBeNull()
    const head = screen.getByRole('button', { name: /Log/ }) as HTMLButtonElement
    expect(head.getAttribute('aria-expanded')).toBe('false')

    await act(async () => { head.click() })
    expect(screen.getByText('log content line')).toBeTruthy()
    expect(screen.queryByText('Control side 5 lines · remote instance 2 lines')).toBeNull()
    expect(head.getAttribute('aria-expanded')).toBe('true')

    await act(async () => { head.click() })
    expect(screen.queryByText('log content line')).toBeNull()
    expect(head.getAttribute('aria-expanded')).toBe('false')
  })

  it('defaultOpen=true: expanded on entry (the anchor text of an action-opened card is visible)', async () => {
    await act(async () => {
      render(
        <SubCard title="Check results" summary="2 checks failed" defaultOpen>
          <div>check results content line</div>
        </SubCard>,
      )
    })
    expect(screen.getByText('check results content line')).toBeTruthy()
    expect(screen.queryByText('2 checks failed')).toBeNull()
    const head = screen.getByRole('button', { name: /Check results/ }) as HTMLButtonElement
    expect(head.getAttribute('aria-expanded')).toBe('true')
  })

  it('onOpenChange receives the latest open state on every toggle (collapse=false is the panel\'s state-reset hook)', async () => {
    const onOpenChange = vi.fn()
    await act(async () => {
      render(
        <SubCard title="Pair link" summary="created" onOpenChange={onOpenChange}>
          <div>pair link content line</div>
        </SubCard>,
      )
    })
    const head = screen.getByRole('button', { name: /Pair link/ }) as HTMLButtonElement
    await act(async () => { head.click() })
    await act(async () => { head.click() })
    expect(onOpenChange).toHaveBeenCalledTimes(2)
    expect(onOpenChange).toHaveBeenNthCalledWith(1, true)
    expect(onOpenChange).toHaveBeenNthCalledWith(2, false)
  })
})

describe('KitTabs (real mountTabs + shallow-compare guard)', () => {
  it('real track rendering: active badge aria-selected, count chip, click callback carries the id', async () => {
    const onChange = vi.fn()
    const items = [...ITEMS, { id: 'peer', label: 'With count', count: 3 }]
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

  it('shallow-compare guard: visually equal props (even with a fresh onChange closure per render) skip update — keyboard focus survives', async () => {
    const view = await act(async () => render(<KitTabs items={ITEMS} activeId="forward" onChange={() => {}} />))
    const active = screen.getAllByRole('tab').find((el) => el.getAttribute('data-id') === 'forward')!
    await act(async () => { active.focus() })
    expect(document.activeElement).toBe(active)

    // Simulate the 5 s peerlog poll: re-render with equal items/activeId and a
    // fresh onChange closure — the guard must skip update (tabs.js update
    // clears the node and remounts every button, dropping focus).
    await act(async () => { view.rerender(<KitTabs items={ITEMS} activeId="forward" onChange={() => {}} />) })
    expect(document.activeElement).toBe(active)

    // activeId changes: the guard lets it through, a real repaint happens —
    // the new active tab carries aria-selected.
    await act(async () => { view.rerender(<KitTabs items={ITEMS} activeId="app" onChange={() => {}} />) })
    expect(document.activeElement).not.toBe(active)
    const nowActive = screen.getAllByRole('tab').find((el) => el.getAttribute('data-id') === 'app')
    expect(nowActive?.getAttribute('aria-selected')).toBe('true')
  })

  it('item content changes (label/count) pierce the guard: the new copy is visible after repaint', async () => {
    const view = await act(async () => render(<KitTabs items={ITEMS} activeId="forward" onChange={() => {}} />))
    const renamed: TabItem[] = [{ id: 'forward', label: 'Control-side forward (last 80 lines)' }, ITEMS[1]!, ITEMS[2]!]
    await act(async () => { view.rerender(<KitTabs items={renamed} activeId="forward" onChange={() => {}} />) })
    expect(screen.getByText('Control-side forward (last 80 lines)')).toBeTruthy()
  })
})
