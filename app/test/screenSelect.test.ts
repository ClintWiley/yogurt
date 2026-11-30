import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The choice of which windows screen text may read, run through the real Mac helper (yogurt-mac screen-select): windows
 * are described as JSON, so no screen and no permission are involved. Skipped where the helper is not built (not a Mac).
 */
const helper = join(import.meta.dirname, '../resources/bin/yogurt-mac')
const mac = process.platform === 'darwin' && existsSync(helper)
const run = mac ? it : it.skip

type W = { id: number; bundleId: string; app: string; x: number; y: number; w: number; h: number; layer: number; onScreen: boolean }
const win = (id: number, bundleId: string, app: string, o: Partial<W> = {}): W => ({ id, bundleId, app, x: 0, y: 0, w: 1200, h: 800, layer: 0, onScreen: true, ...o })

/** a desktop in the middle of a call, with everything a person has open */
const desktop: W[] = [
  win(1, 'us.zoom.xos', 'zoom.us'),                                  // the live Zoom meeting window
  win(2, 'com.apple.mail', 'Mail', { w: 1400, h: 900 }),              // email, wide open
  win(3, 'com.google.Chrome', 'Google Chrome', { w: 1400, h: 900 }),  // a bank page in Chrome
  win(4, 'com.google.Chrome', 'Google Chrome', { w: 1000, h: 700 }),  // the Chrome window whose front tab is the Meet call
  win(5, 'com.apple.iWork.Keynote', 'Keynote', { w: 1400, h: 900 }),  // a slide deck
  win(6, 'com.apple.iWork.Keynote', 'Keynote', { w: 150, h: 100 }),   // a tiny Keynote palette
  win(7, 'com.1password.1password', '1Password', { w: 900, h: 700 }), // a password manager
  win(8, 'us.zoom.xos', 'zoom.us', { onScreen: false }),              // a Zoom window not on screen
  win(9, 'com.apple.iWork.Keynote', 'Keynote', { w: 900, h: 600, layer: 25 }), // a floating panel, not a normal window
  win(10, 'us.zoom.xos', 'zoom.us', { w: 80, h: 60 }),                // a sliver of a Zoom window
]

const pick = (o: { calls?: number[]; also?: string[]; exclude?: string[]; windows?: W[] }): Array<{ id: number; kind: string }> =>
  JSON.parse(execFileSync(helper, ['screen-select'], { input: JSON.stringify({ windows: o.windows ?? desktop, callWindowIds: o.calls ?? [], also: o.also ?? [], exclude: o.exclude ?? [] }), encoding: 'utf8' }))

describe('which windows screen text may read', () => {
  run('reads nothing when no window was found to be the call and no app was named', () => {
    expect(pick({})).toEqual([])
  })
  run('reads the windows found to be the call, and never the mail, the bank page or anything else open beside them', () => {
    expect(pick({ calls: [1, 4] })).toEqual([{ id: 1, kind: 'call' }, { id: 4, kind: 'call' }])
  })
  run('leaves out a call window that is hidden, floating as a sliver, or not even on screen', () => {
    expect(pick({ calls: [1, 8, 10] })).toEqual([{ id: 1, kind: 'call' }])
  })
  run('reads the normal, big-enough windows of an app the person named, and only those', () => {
    expect(pick({ also: ['com.apple.iWork.Keynote'] })).toEqual([{ id: 5, kind: 'also' }])
    expect(pick({ calls: [1], also: ['com.apple.iWork.Keynote'] })).toEqual([{ id: 1, kind: 'call' }, { id: 5, kind: 'also' }])
  })
  run('never reads a password manager, even named as a call window or an app to read', () => {
    expect(pick({ calls: [7, 1], also: ['com.1password.1password'], exclude: ['com.1password.1password'] })).toEqual([{ id: 1, kind: 'call' }])
  })
  run('drops a call window of an excluded app', () => {
    expect(pick({ calls: [1, 4], exclude: ['us.zoom.xos'] })).toEqual([{ id: 4, kind: 'call' }])
  })
  run('lists a window once, as a call, when it is both', () => {
    expect(pick({ calls: [5], also: ['com.apple.iWork.Keynote'] })).toEqual([{ id: 5, kind: 'call' }])
  })
  run('never reads a window nobody asked for, over many random choices', () => {
    let seed = 7
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
    const some = <T,>(all: T[], max: number) => all.filter(() => rand(3) === 0).slice(0, max)
    for (let i = 0; i < 150; i++) {
      const calls = some(desktop.map((d) => d.id), 4)
      const also = some(['com.apple.iWork.Keynote', 'com.apple.mail', 'us.zoom.xos'], 2)
      const exclude = some(['com.1password.1password', 'us.zoom.xos'], 1)
      for (const got of pick({ calls, also, exclude })) {
        const w = desktop.find((d) => d.id === got.id)!
        expect(calls.includes(w.id) || also.includes(w.bundleId), `window ${w.id} was not asked for`).toBe(true)
        expect(exclude.includes(w.bundleId), `window ${w.id} is excluded`).toBe(false)
        expect(w.onScreen, `window ${w.id} is not on screen`).toBe(true)
      }
    }
  })
})
