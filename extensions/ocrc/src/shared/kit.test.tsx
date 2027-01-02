import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { act } from 'react'
import { KitButton, KitModal, KitTabs, SubCard } from './kit.js'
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
 *   - KitModal: size/role defaults, header/body/footer regions, initial focus
 *     + tabIndex=-1 fallback, single document-level Escape listener, hardened
 *     Tab trap, safe focus restore, and guest.css modal cascade regressions.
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

describe('KitModal (shell, a11y, focus trap, and guest.css cascade regressions)', () => {
  it('size="sm" defaults to role="alertdialog" without .oc-modal-lg; size="lg" defaults to role="dialog" with .oc-modal-lg', async () => {
    const v1 = await act(async () => render(
      <KitModal
        title="Confirm action"
        body={<p>Body copy</p>}
        footer={
          <div className="oc-row">
            <KitButton size="sm" variant="ghost" label="Cancel" onClick={() => {}} />
          </div>
        }
        onCancel={() => {}}
      />,
    ))
    const sm = screen.getByRole('alertdialog')
    expect(sm.className).toContain('oc-sdk-popup')
    expect(sm.className).toContain('oc-modal')
    expect(sm.className).not.toContain('oc-modal-lg')
    expect(sm.getAttribute('aria-modal')).toBe('true')
    v1.unmount()

    await act(async () => render(
      <KitModal
        size="lg"
        title="Manage items"
        body={<p>Body copy</p>}
        footer={
          <div className="oc-row oc-modal-footer-split">
            <KitButton size="sm" variant="ghost" label="Close" onClick={() => {}} />
          </div>
        }
        onCancel={() => {}}
      />,
    ))
    const lg = screen.getByRole('dialog')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(lg.className).toContain('oc-sdk-popup')
    expect(lg.className).toContain('oc-modal')
    expect(lg.className).toContain('oc-modal-lg')
  })

  it('renders tabIndex="-1", .oc-modal-head (title, optional subtitle, optional headerAction), .oc-modal-body, and .oc-modal-foot > .oc-modal-footer', async () => {
    await act(async () => render(
      <KitModal
        size="lg"
        title="Config diff & sync"
        subtitle="~/.config/opencode"
        headerAction={<KitButton size="xs" variant="outline" label="Refresh" onClick={() => {}} />}
        body={<p>Diff rows</p>}
        footer={
          <div className="oc-row oc-modal-footer-split">
            <KitButton size="sm" variant="ghost" label="Close" onClick={() => {}} />
          </div>
        }
        onCancel={() => {}}
      />,
    ))
    const dlg = screen.getByRole('dialog')
    expect(dlg.getAttribute('tabindex')).toBe('-1')
    const head = dlg.querySelector('.oc-modal-head')!
    expect(head.querySelector('.oc-modal-head-bar')).toBeTruthy()
    const h2 = head.querySelector('h2.oc-modal-title')!
    expect(h2.textContent).toBe('Config diff & sync')
    expect(h2.className).not.toContain('oc-card-title')
    expect(head.querySelector('.oc-modal-subtitle')?.textContent).toBe('~/.config/opencode')
    expect(head.querySelector('.oc-modal-head-action')).toBeTruthy()
    expect(dlg.querySelector('.oc-modal-body')?.textContent).toContain('Diff rows')
    expect(dlg.querySelector('.oc-modal-foot > .oc-modal-footer')).toBeTruthy()
    expect(dlg.getAttribute('aria-describedby')).toContain(head.querySelector('.oc-modal-subtitle')!.id)
    expect(dlg.getAttribute('aria-describedby')).toContain(dlg.querySelector('.oc-modal-body')!.id)
  })

  it('initial focus lands on .oc-modal-footer button:not(:disabled) despite headerAction/body controls, and falls back to dialog when all footer buttons are disabled', async () => {
    const v1 = await act(async () => render(
      <KitModal
        size="lg"
        title="Extensions"
        headerAction={<KitButton size="xs" variant="outline" label="Refresh list" onClick={() => {}} />}
        body={<KitButton size="xs" variant="outline" label="Body action" onClick={() => {}} />}
        footer={
          <div className="oc-row oc-modal-footer-split">
            <KitButton size="sm" variant="ghost" label="Close" onClick={() => {}} />
            <KitButton size="sm" variant="default" label="Sync" onClick={() => {}} />
          </div>
        }
        onCancel={() => {}}
      />,
    ))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))
    v1.unmount()

    const v2 = await act(async () => render(
      <KitModal
        size="sm"
        title="Clean up"
        headerAction={<KitButton size="xs" variant="outline" label="Refresh" onClick={() => {}} />}
        body={<p>Nothing loaded</p>}
        footer={
          <div className="oc-row">
            <KitButton size="sm" variant="ghost" label="Cancel" onClick={() => {}} />
            <KitButton size="sm" variant="destructive" label="Delete" disabled onClick={() => {}} />
          </div>
        }
        onCancel={() => {}}
      />,
    ))
    // Footer's first enabled button is Cancel.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
    v2.unmount()

    // All footer buttons disabled -> focus falls back to the dialog itself (tabIndex=-1).
    const view = await act(async () => render(
      <KitModal
        size="sm"
        title="Locked"
        body={<p>Locked state</p>}
        footer={
          <div className="oc-row">
            <button type="button" disabled>Cancel</button>
            <button type="button" disabled>Confirm</button>
          </div>
        }
        onCancel={() => {}}
      />,
    ))
    const dlg = screen.getByRole('alertdialog')
    expect(document.activeElement).toBe(dlg)
    view.unmount()
  })

  it('single document-level Escape handler dismisses once from inside dialog and from document.body; scrim dismisses, inside click does not; focus restore skips disabled/detached triggers', async () => {
    const onCancel = vi.fn()
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()
    expect(document.activeElement).toBe(opener)

    const view = await act(async () => render(
      <KitModal
        title="Confirm"
        body={<p>Modal content</p>}
        footer={
          <div className="oc-row">
            <KitButton size="sm" variant="ghost" label="Cancel" onClick={onCancel} />
          </div>
        }
        onCancel={onCancel}
      />,
    ))
    const dlg = screen.getByRole('alertdialog')
    // Inside click does not dismiss.
    await act(async () => { dlg.click() })
    expect(onCancel).not.toHaveBeenCalled()
    // Scrim click dismisses.
    const scrim = dlg.parentElement!
    await act(async () => { scrim.click() })
    expect(onCancel).toHaveBeenCalledTimes(1)
    // Escape fired from inside dialog calls onCancel exactly once (no dual handler).
    await act(async () => { fireEvent.keyDown(dlg, { key: 'Escape' }) })
    expect(onCancel).toHaveBeenCalledTimes(2)
    // Escape fired when focus is on document.body still dismisses once.
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    expect(document.activeElement).toBe(document.body)
    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })
    expect(onCancel).toHaveBeenCalledTimes(3)

    // Disable opener before unmount -> focus restore skips disabled trigger safely.
    opener.disabled = true
    await act(async () => { view.unmount() })
    expect(document.activeElement).toBe(document.body)
    opener.remove()

    // Detached trigger before unmount -> focus restore skips without error.
    const opener2 = document.createElement('button')
    document.body.appendChild(opener2)
    opener2.focus()
    const view2 = await act(async () => render(
      <KitModal
        title="Confirm 2"
        body={<p>Body</p>}
        footer={
          <div className="oc-row">
            <KitButton size="sm" variant="ghost" label="Cancel" onClick={() => {}} />
          </div>
        }
        onCancel={() => {}}
      />,
    ))
    opener2.remove()
    await act(async () => { view2.unmount() })
    expect(document.activeElement).toBe(document.body)
  })

  it('Tab trap calls preventDefault even with zero enabled focusables, cycles enabled controls skipping disabled/aria-disabled/tabindex=-1/hidden/inert, and handles current === -1', async () => {
    await act(async () => render(
      <KitModal
        size="lg"
        title="Trap test"
        headerAction={<KitButton size="xs" variant="outline" label="Refresh" onClick={() => {}} />}
        body={
          <div>
            <input type="hidden" value="secret" />
            <button type="button" disabled>DisabledBtn</button>
            <button type="button" aria-disabled="true">AriaDisabledBtn</button>
            <button type="button" tabIndex={-1}>NegTabIndexBtn</button>
            <div inert>
              <button type="button">InertBtn</button>
            </div>
            <input type="checkbox" aria-label="Check item" />
          </div>
        }
        footer={
          <div className="oc-row oc-modal-footer-split">
            <KitButton size="sm" variant="ghost" label="Close" onClick={() => {}} />
            <KitButton size="sm" variant="default" label="Sync" onClick={() => {}} />
          </div>
        }
        onCancel={() => {}}
      />,
    ))
    const dlg = screen.getByRole('dialog')
    const refreshBtn = screen.getByRole('button', { name: 'Refresh' })
    const checkInput = screen.getByRole('checkbox', { name: 'Check item' })
    const closeBtn = screen.getByRole('button', { name: 'Close' })
    const syncBtn = screen.getByRole('button', { name: 'Sync' })

    // Initial focus is Close.
    expect(document.activeElement).toBe(closeBtn)
    // Forward cycle: Close -> Sync -> Refresh -> Check item -> Close.
    const tabEv = () => {
      const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      dlg.dispatchEvent(ev)
      return ev
    }
    expect(tabEv().defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(syncBtn)
    expect(tabEv().defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(refreshBtn)
    expect(tabEv().defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(checkInput)
    expect(tabEv().defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(closeBtn)

    // When activeElement is outside focusables (current === -1), Tab -> first, Shift+Tab -> last.
    dlg.focus()
    expect(document.activeElement).toBe(dlg)
    const shiftEv = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    dlg.dispatchEvent(shiftEv)
    expect(shiftEv.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(syncBtn)

    dlg.focus()
    expect(tabEv().defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(refreshBtn)

    // Disable all controls -> Tab still calls preventDefault and keeps focus on dialog.
    for (const el of [refreshBtn, checkInput, closeBtn, syncBtn]) el.setAttribute('disabled', '')
    dlg.focus()
    const trappedEv = tabEv()
    expect(trappedEv.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(dlg)
  })

  it('guest.css locks modal cascade override, scrim, title scale, scoped footer, switch width, and narrow diff-table fallback', () => {
    const cssPath = join(dirname(fileURLToPath(import.meta.url)), 'guest.css')
    const css = readFileSync(cssPath, 'utf8')
    expect(css).toMatch(/\.oc-sdk-popup\.oc-modal\s*\{[^}]*width:\s*min\(calc\(460rem \/ 14\),\s*100%\)/s)
    expect(css).toMatch(/\.oc-sdk-popup\.oc-modal\s*\{[^}]*max-width:\s*100%/s)
    expect(css).toMatch(/\.oc-sdk-popup\.oc-modal\.oc-modal-lg\s*\{[^}]*width:\s*min\(calc\(680rem \/ 14\),\s*100%\)/s)
    const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(cssCode).not.toMatch(/\.oc-modal[\s\S]*?100vw/)
    expect(css).toMatch(/\.oc-modal-title\s*\{[^}]*font-size:\s*calc\(15rem \/ 14\)/s)
    expect(css).toMatch(/\.oc-modal-footer\s*>\s*\.oc-row\s*\{[^}]*justify-content:\s*flex-end/s)
    expect(css).not.toMatch(/\.oc-modal\s+\.oc-row\s*\{/)
    expect(css).toMatch(/\.oc-modal-overlay\s*\{[^}]*z-index:\s*60[^}]*background:\s*rgba\(0,\s*0,\s*0,\s*0\.32\)[^}]*backdrop-filter:\s*blur\(calc\(2rem \/ 14\)\)/s)
    expect(css).toContain(".oc-modal-block .oc-sdk-check[role='switch']")
    expect(css).toMatch(/@media\s*\(max-width:\s*460px\)\s*\{[\s\S]*\.oc-diff-row\.oc-diff-cols-change[\s\S]*\.oc-diff-type:empty\s*\{\s*display:\s*none;\s*\}/)
  })
})
