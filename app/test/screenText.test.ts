import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type Meeting, type Store } from '../src/main/store'
import { hookScreenText, MAX_RESTARTS, MAX_ROWS, NEVER_READ, WHOLE_DISPLAY, type ScreenLine, type ScreenReach, type ScreenWatch } from '../src/main/screenText'
import { helperScreenWatch, screenWatchArgs } from '../src/main/screenText/watch'
import { screenTextApps, screenTextOn, screenTextWholeDisplay } from '../src/main/settings'

const dirs: string[] = [], stores: Store[] = []
afterEach(() => { stores.splice(0).forEach((s) => s.close()); dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })) })

function newStore() {
  const root = mkdtempSync(join(tmpdir(), 'yogurt-screen-')); dirs.push(root)
  const store = openStore(join(root, 'yogurt.db')); stores.push(store)
  const meeting = (title = 'Sync') => store.createMeeting({ title, startedAt: 1_000_000, endedAt: null, eventId: null, app: 'Zoom', attendees: [], state: 'recording' })
  return { store, meeting }
}
const ftsHits = (store: Store, word: string) => (store.db.prepare('SELECT rowid FROM screen_text_fts WHERE screen_text_fts MATCH ?').all(word) as unknown[]).length

describe('the store keeps screen text', () => {
  it('saves readings in meeting time and gives them back in order, with the app in front', () => {
    const { store, meeting } = newStore(); const m = meeting()
    expect(store.addScreenText(m.id, 5_000, 'Zoom', 'Q4 pricing review')).toBe(true)
    expect(store.addScreenText(m.id, 1_000, 'Slack', 'Gustine rollout thread')).toBe(true)
    expect(store.screenText(m.id).map((r) => [r.atMs, r.app, r.text])).toEqual([[1_000, 'Slack', 'Gustine rollout thread'], [5_000, 'Zoom', 'Q4 pricing review']])
  })
  it('does not add the same text twice in a row, nor an empty reading', () => {
    const { store, meeting } = newStore(); const m = meeting()
    expect(store.addScreenText(m.id, 1_000, 'Zoom', 'same slide')).toBe(true)
    expect(store.addScreenText(m.id, 2_000, 'Zoom', '  same slide \n')).toBe(false)
    expect(store.addScreenText(m.id, 3_000, 'Zoom', '   ')).toBe(false)
    expect(store.addScreenText(m.id, 4_000, 'Zoom', 'next slide')).toBe(true)
    // coming back to an earlier text is a new reading: the screen did change in between
    expect(store.addScreenText(m.id, 5_000, 'Zoom', 'same slide')).toBe(true)
    expect(store.screenText(m.id)).toHaveLength(3)
  })
  it('keeps each meeting its own', () => {
    const { store, meeting } = newStore(); const a = meeting('A'), b = meeting('B')
    store.addScreenText(a.id, 1, null, 'alpha text'); store.addScreenText(b.id, 1, null, 'beta text')
    expect(store.screenText(a.id).map((r) => r.text)).toEqual(['alpha text'])
    expect(store.screenText(b.id).map((r) => r.text)).toEqual(['beta text'])
  })
  it('indexes the text for search, and deleting the meeting deletes the text and its index', () => {
    const { store, meeting } = newStore(); const m = meeting(); const other = meeting('Other')
    store.addScreenText(m.id, 1, 'Zoom', 'fiber backlog spreadsheet'); store.addScreenText(other.id, 1, 'Zoom', 'fiber budget')
    expect(ftsHits(store, 'backlog')).toBe(1)
    expect(ftsHits(store, 'fiber')).toBe(2)
    store.deleteMeeting(m.id)
    expect(store.screenText(m.id)).toEqual([])
    expect(ftsHits(store, 'backlog')).toBe(0)
    expect(ftsHits(store, 'fiber')).toBe(1)
    expect(store.screenText(other.id)).toHaveLength(1)
  })
})

/** A reader the test drives by hand: its lines, its end, and whether it was stopped */
function fakeWatch() {
  const readers: { line(l: ScreenLine): void; exit(): void; stopped: boolean; opts: ScreenReach & { excluded: string[]; fast?: boolean } }[] = []
  const watch: ScreenWatch = (opts, onLine, onExit) => {
    const r = { line: onLine, exit: onExit, stopped: false, opts }
    readers.push(r)
    return { stop() { r.stopped = true } }
  }
  return { watch, readers }
}

function hooked(o: { enabled?: boolean; later?: (fn: () => void, ms: number) => unknown } = {}) {
  const { store, meeting } = newStore()
  const { watch, readers } = fakeWatch()
  const starts: ((m: Meeting & { resume?: { part: number; startMs: number; startedAt: number; capturedMs: number } }) => void)[] = []
  const stops: ((m: Meeting) => void)[] = []
  const logs: string[] = []
  const askPermission = vi.fn(async () => ({ granted: false }))
  const enabled = { on: o.enabled ?? true }
  const reach: ScreenReach = { callApps: ['us.zoom.xos'], also: [], display: false }
  const recording: { m: Meeting | null } = { m: null }
  const paused = { on: false }
  const pausedMs = { n: 0 }
  const warnings: string[] = []
  const hook = hookScreenText({
    store, watch, enabled: () => enabled.on, active: () => recording.m, paused: () => paused.on, pausedMs: () => pausedMs.n, warn: (s) => warnings.push(s), reach: () => ({ ...reach }), askPermission, log: (s) => logs.push(s),
    onStart: (fn) => starts.push(fn), onStop: (fn) => stops.push(fn), later: o.later ?? ((fn) => fn()),
  })
  return { store, meeting, readers, starts, stops, logs, warnings, askPermission, enabled, reach, recording, paused, pausedMs, refresh: () => hook.refresh() }
}

describe('screen text during a meeting', () => {
  it('stops on pause, ignores late lines and settings refreshes, and resumes only after unpausing', () => {
    const h = hooked(); const m = h.meeting(); h.starts.forEach(f => f(m)); h.recording.m = m
    h.paused.on = true; h.refresh()
    expect(h.readers[0].stopped).toBe(true)
    h.readers[0].line({ t: 1_010_000, text: 'private' })
    h.reach.display = true; h.refresh()
    expect(h.readers).toHaveLength(1)
    expect(h.store.screenText(m.id)).toEqual([])
    h.paused.on = false; h.refresh()
    expect(h.readers).toHaveLength(2)
    h.readers[1].line({ t: 1_020_000, text: 'after resume' })
    expect(h.store.screenText(m.id).map(r => r.text)).toEqual(['after resume'])
  })
  it('stamps a reading on the meeting clock, which leaves out the time paused', () => {
    const h = hooked(); const m = h.meeting(); h.starts.forEach(f => f(m)); h.recording.m = m
    const zero = m.startedAt
    h.readers[0].line({ t: zero + 60_000, text: 'before the pause' })
    h.paused.on = true; h.refresh()
    h.paused.on = false; h.pausedMs.n = 300_000; h.refresh()
    h.readers[1].line({ t: zero + 400_000, text: 'after a five minute pause' })
    expect(h.store.screenText(m.id).map(r => [r.text, r.atMs])).toEqual([['before the pause', 60_000], ['after a five minute pause', 100_000]])
  })
  it('notifies the person when the call window cannot be found', () => {
    const h = hooked(); const m = h.meeting(); h.starts.forEach(f => f(m))
    h.readers[0].line({ t: 1, error: 'no-call-window' })
    expect(h.warnings).toEqual([expect.stringContaining('cannot find the call window')])
  })
  it('restarts the same meeting reader if permission is granted after its initial denial', async () => {
    const h = hooked(); h.askPermission.mockResolvedValue({ granted: true })
    const m = h.meeting(); h.starts.forEach(f => f(m)); h.recording.m = m
    h.readers[0].line({ t: 1, error: 'no-permission' })
    await vi.waitFor(() => expect(h.readers).toHaveLength(2))
    expect(h.readers[0].stopped).toBe(true)
    h.readers[0].line({ t: 1_010_000, text: 'late' })
    h.readers[1].line({ t: 1_020_000, text: 'after permission' })
    expect(h.store.screenText(m.id).map(r => r.text)).toEqual(['after permission'])
  })
  it('reads nothing unless the setting is on', () => {
    const h = hooked({ enabled: false }); const m = h.meeting()
    h.starts.forEach((f) => f(m))
    expect(h.readers).toHaveLength(0)
  })
  it('starts a reader with the meeting, leaves password managers out, and ends it with the meeting', () => {
    const h = hooked(); const m = h.meeting()
    h.starts.forEach((f) => f(m))
    expect(h.readers).toHaveLength(1)
    expect(h.readers[0].opts.excluded).toEqual(NEVER_READ)
    expect(h.readers[0].stopped).toBe(false)
    h.stops.forEach((f) => f(m))
    expect(h.readers[0].stopped).toBe(true)
    expect(h.logs.at(-1)).toMatch(/stopped, 0 readings saved of 0 read/)
  })
  it('saves each reading at the meeting clock, and only text arrives from the reader', () => {
    const h = hooked(); const m = h.meeting()   // started at 1_000_000
    h.starts.forEach((f) => f(m))
    h.readers[0].line({ t: 1_010_000, text: 'Agenda\n1. Pricing', app: 'Keynote', lines: 2 })
    h.readers[0].line({ t: 1_070_000, text: 'Pricing table', app: 'Keynote', lines: 1 })
    expect(h.store.screenText(m.id).map((r) => [r.atMs, r.app, r.text])).toEqual([[10_000, 'Keynote', 'Agenda\n1. Pricing'], [70_000, 'Keynote', 'Pricing table']])
  })
  it('counts resumed recordings from the first part: the clock is the whole meeting, not this part', () => {
    const h = hooked(); const m = h.meeting()
    // part 2 starts at wall time 5_000_000, and the meeting had 600 s of capture before it
    h.starts.forEach((f) => f({ ...m, resume: { part: 1, startMs: 600_000, startedAt: 5_000_000, capturedMs: 600_000 } }))
    h.readers[0].line({ t: 5_030_000, text: 'after the break', app: 'Zoom' })
    expect(h.store.screenText(m.id)[0].atMs).toBe(630_000)
  })
  it('never lets a negative time through', () => {
    const h = hooked(); const m = h.meeting()
    h.starts.forEach((f) => f(m))
    h.readers[0].line({ t: 900_000, text: 'a reading from just before the clock started', app: 'Zoom' })
    expect(h.store.screenText(m.id)[0].atMs).toBe(0)
  })
  it('keeps the text out of main.log: counts only', () => {
    const h = hooked(); const m = h.meeting()
    h.starts.forEach((f) => f(m))
    h.readers[0].line({ t: 1_010_000, text: 'salary spreadsheet for Jordan Smith', app: 'Excel', lines: 1 })
    h.stops.forEach((f) => f(m))
    expect(h.logs.join('\n')).not.toMatch(/salary|Jordan|spreadsheet/)
    expect(h.logs.join('\n')).toMatch(/1 readings saved \(35 characters, 1 lines/)
  })
  it('without Screen Recording permission: says so once, asks the system once, and does not start the reader again', () => {
    const h = hooked(); const m = h.meeting()
    h.starts.forEach((f) => f(m))
    h.readers[0].line({ t: 1, error: 'no-permission' })
    h.readers[0].exit()
    expect(h.readers).toHaveLength(1)
    expect(h.askPermission).toHaveBeenCalledTimes(1)
    expect(h.logs.filter((l) => l.includes('no Screen Recording permission'))).toHaveLength(1)
    // the next meeting does not ask again while Yogurt runs
    const m2 = h.meeting('Next')
    h.starts.forEach((f) => f(m2))
    h.readers[1].line({ t: 2, error: 'no-permission' })
    expect(h.askPermission).toHaveBeenCalledTimes(1)
  })
  it('tells each other trouble once', () => {
    const h = hooked(); const m = h.meeting()
    h.starts.forEach((f) => f(m))
    for (let i = 0; i < 5; i++) h.readers[0].line({ t: i, error: 'no display' })
    expect(h.logs.filter((l) => l.includes('no display'))).toHaveLength(1)
  })
  it('starts a reader that ends on its own again, a few times, then gives up for the meeting', () => {
    const h = hooked(); const m = h.meeting()
    h.starts.forEach((f) => f(m))
    for (let i = 0; i < MAX_RESTARTS + 3; i++) h.readers.at(-1)!.exit()
    expect(h.readers).toHaveLength(MAX_RESTARTS + 1)
    expect(h.logs.some((l) => l.includes('keeps ending'))).toBe(true)
  })
  it('does not start a reader again after the meeting stopped, even if its end arrives late', () => {
    const queued: (() => void)[] = []
    const h = hooked({ later: (fn) => { queued.push(fn) } }); const m = h.meeting()
    h.starts.forEach((f) => f(m))
    h.readers[0].exit()                 // ended by itself: a restart is waiting
    h.stops.forEach((f) => f(m))        // then the meeting stops
    queued.forEach((fn) => fn())
    expect(h.readers).toHaveLength(1)
  })
  it('ignores readings that arrive after the stop', () => {
    const h = hooked(); const m = h.meeting()
    h.starts.forEach((f) => f(m))
    h.stops.forEach((f) => f(m))
    h.readers[0].line({ t: 1_050_000, text: 'too late', app: 'Zoom' })
    expect(h.store.screenText(m.id)).toEqual([])
  })
  it('stops saving at the cap, so a bug can never fill the disk', () => {
    const h = hooked(); const m = h.meeting()
    h.starts.forEach((f) => f(m))
    for (let i = 0; i < MAX_ROWS + 50; i++) h.readers[0].line({ t: 1_000_000 + i * 1000, text: `reading ${i}`, app: 'Zoom' })
    expect(h.store.screenText(m.id)).toHaveLength(MAX_ROWS)
  })
  it('by default asks to read only the call window of the meeting\'s app: never the whole display, never other apps', () => {
    const h = hooked(); const m = h.meeting()
    h.starts.forEach((f) => f(m))
    expect(h.readers[0].opts).toMatchObject({ callApps: ['us.zoom.xos'], also: [], display: false })
    expect(h.logs.some((l) => /reading only the call window for this meeting/.test(l))).toBe(true)
    expect(h.logs.join('\n')).not.toMatch(/WHOLE DISPLAY/)
  })
  it('reads the apps the person named too, and says how many (never which words are in them)', () => {
    const h = hooked(); h.reach.also = ['com.apple.iWork.Keynote', 'com.microsoft.Powerpoint']
    const m = h.meeting(); h.starts.forEach((f) => f(m))
    expect(h.readers[0].opts).toMatchObject({ also: ['com.apple.iWork.Keynote', 'com.microsoft.Powerpoint'], display: false })
    expect(h.logs.some((l) => /the call window and the windows of 2 named apps/.test(l))).toBe(true)
  })
  it('reads the whole display only when the person chose it, and the log says so in capitals', () => {
    const h = hooked(); h.reach.display = true
    const m = h.meeting(); h.starts.forEach((f) => f(m))
    expect(h.readers[0].opts.display).toBe(true)
    expect(h.logs.some((l) => /reading the WHOLE DISPLAY for this meeting \(the person chose this/.test(l))).toBe(true)
  })
  it('a meeting with nothing it may read starts no reader at all', () => {
    const h = hooked(); h.reach.callApps = []
    const m = h.meeting(); h.starts.forEach((f) => f(m))
    expect(h.readers).toHaveLength(0)
    expect(h.logs.some((l) => /nothing to read for this meeting/.test(l))).toBe(true)
  })
  it('labels a whole-display reading as the whole display, whatever app the reader said, so the record never points at one app', () => {
    const h = hooked(); h.reach.display = true
    const m = h.meeting(); h.starts.forEach((f) => f(m))
    h.readers[0].line({ t: 1_010_000, text: 'text from several windows', scope: 'display', app: 'Mail', bundleId: 'com.apple.mail' })
    expect(h.store.screenText(m.id)[0].app).toBe(WHOLE_DISPLAY)
  })
  it('labels a call-window reading with the app whose window it was read in', () => {
    const h = hooked(); const m = h.meeting(); h.starts.forEach((f) => f(m))
    h.readers[0].line({ t: 1_010_000, text: 'Dana is sharing', scope: 'call', app: 'zoom.us' })
    h.readers[0].line({ t: 1_020_000, text: 'Q4 deck slide 3', scope: 'also', app: 'Keynote' })
    h.readers[0].line({ t: 1_030_000, text: 'no app named', scope: 'call' })
    expect(h.store.screenText(m.id).map((r) => r.app)).toEqual(['zoom.us', 'Keynote', null])
  })
  it('with no Accessibility, or no call window yet, says what is happening once and reads nothing', () => {
    const h = hooked(); const m = h.meeting(); h.starts.forEach((f) => f(m))
    for (let i = 0; i < 4; i++) { h.readers[0].line({ t: i, error: 'no-accessibility' }); h.readers[0].line({ t: i, error: 'no-call-window' }) }
    expect(h.logs.filter((l) => /no Accessibility permission, so the call window cannot be found and nothing is read/.test(l))).toHaveLength(1)
    expect(h.logs.filter((l) => /no call window on screen yet: nothing is read until there is one/.test(l))).toHaveLength(1)
    expect(h.store.screenText(m.id)).toEqual([])
    // a call window appearing later is read as usual
    h.readers[0].line({ t: 1_040_000, text: 'the call', scope: 'call', app: 'zoom.us' })
    expect(h.store.screenText(m.id)).toHaveLength(1)
  })
  it('switched off in Settings during a meeting: stops reading at once, and what a late line says is not saved', () => {
    const h = hooked(); const m = h.meeting(); h.starts.forEach((f) => f(m)); h.recording.m = m
    h.readers[0].line({ t: 1_010_000, text: 'before it was turned off', scope: 'call', app: 'zoom.us' })
    h.enabled.on = false; h.refresh()
    expect(h.readers[0].stopped).toBe(true)
    expect(h.logs.at(-1)).toMatch(/turned off, 1 readings saved of 1 read/)
    h.readers[0].line({ t: 1_020_000, text: 'a line that was already on its way', scope: 'call', app: 'zoom.us' })
    expect(h.store.screenText(m.id).map((r) => r.text)).toEqual(['before it was turned off'])
    // and the reader ending afterwards is no reason to start another
    h.readers[0].exit()
    expect(h.readers).toHaveLength(1)
  })
  it('switched on during a meeting: starts reading now, at the meeting\'s own clock', () => {
    const h = hooked({ enabled: false }); const m = h.meeting(); h.starts.forEach((f) => f(m)); h.recording.m = m
    expect(h.readers).toHaveLength(0)
    h.enabled.on = true; h.refresh()
    expect(h.readers).toHaveLength(1)
    h.readers[0].line({ t: 1_090_000, text: 'ninety seconds in', scope: 'call', app: 'zoom.us' })
    expect(h.store.screenText(m.id)[0].atMs).toBe(90_000)
  })
  it('switched on during a resumed meeting: the clock still counts from the meeting\'s first part', () => {
    const h = hooked({ enabled: false }); const m = h.meeting()
    h.starts.forEach((f) => f({ ...m, resume: { part: 1, startMs: 600_000, startedAt: 5_000_000, capturedMs: 600_000 } })); h.recording.m = m
    h.enabled.on = true; h.refresh()
    h.readers[0].line({ t: 5_030_000, text: 'after the break', scope: 'call', app: 'zoom.us' })
    expect(h.store.screenText(m.id)[0].atMs).toBe(630_000)
  })
  it('changed with nothing recording: nothing starts, and the next meeting reads the setting', () => {
    const h = hooked({ enabled: false })
    h.enabled.on = true; h.refresh()
    expect(h.readers).toHaveLength(0)
    const m = h.meeting(); h.starts.forEach((f) => f(m))
    expect(h.readers).toHaveLength(1)
  })
  it('a meeting that began before the change is followed, one that already ended is not', () => {
    const h = hooked({ enabled: false }); const m = h.meeting(); h.starts.forEach((f) => f(m)); h.recording.m = m
    h.stops.forEach((f) => f(m)); h.enabled.on = true; h.refresh()
    expect(h.readers).toHaveLength(0)
  })
  it('scope widened to the whole display during a meeting: a new reader, with the old one stopped and the saved text kept', () => {
    const h = hooked(); const m = h.meeting(); h.starts.forEach((f) => f(m)); h.recording.m = m
    h.readers[0].line({ t: 1_010_000, text: 'call window text', scope: 'call', app: 'zoom.us' })
    h.reach.display = true; h.refresh()
    expect(h.readers[0].stopped).toBe(true)
    expect(h.readers).toHaveLength(2)
    expect(h.readers[1].opts.display).toBe(true)
    expect(h.logs.some((l) => /now reading the WHOLE DISPLAY/.test(l))).toBe(true)
    h.readers[1].line({ t: 1_020_000, text: 'the whole screen', scope: 'display' })
    expect(h.store.screenText(m.id).map((r) => r.app)).toEqual(['zoom.us', WHOLE_DISPLAY])
  })
  it('scope narrowed back to the call window: nothing more from the whole-display reader is saved, even a line already on its way', () => {
    const h = hooked(); h.reach.display = true
    const m = h.meeting(); h.starts.forEach((f) => f(m)); h.recording.m = m
    h.reach.display = false; h.refresh()
    expect(h.readers).toHaveLength(2)
    expect(h.readers[0].stopped).toBe(true)
    h.readers[0].line({ t: 1_010_000, text: 'a last line of everything on the display', scope: 'display' })
    h.readers[0].exit()
    expect(h.store.screenText(m.id)).toEqual([])
    expect(h.readers).toHaveLength(2)
    h.readers[1].line({ t: 1_020_000, text: 'the call window', scope: 'call', app: 'zoom.us' })
    expect(h.store.screenText(m.id).map((r) => r.text)).toEqual(['the call window'])
  })
  it('apps added during a meeting: the reader is replaced with one that reads them', () => {
    const h = hooked(); const m = h.meeting(); h.starts.forEach((f) => f(m)); h.recording.m = m
    h.reach.also = ['com.apple.iWork.Keynote']; h.refresh()
    expect(h.readers[1].opts.also).toEqual(['com.apple.iWork.Keynote'])
    expect(h.logs.some((l) => /now reading only the call window and the windows of 1 named app/.test(l))).toBe(true)
  })
  it('a change that does not alter what is read does nothing', () => {
    const h = hooked(); const m = h.meeting(); h.starts.forEach((f) => f(m)); h.recording.m = m
    h.refresh(); h.refresh()
    expect(h.readers).toHaveLength(1)
    expect(h.readers[0].stopped).toBe(false)
  })
  it('off then on again in one meeting: reads again, and the earlier text is still there', () => {
    const h = hooked(); const m = h.meeting(); h.starts.forEach((f) => f(m)); h.recording.m = m
    h.readers[0].line({ t: 1_010_000, text: 'first stretch', scope: 'call', app: 'zoom.us' })
    h.enabled.on = false; h.refresh()
    h.enabled.on = true; h.refresh()
    expect(h.readers).toHaveLength(2)
    h.readers[1].line({ t: 1_100_000, text: 'second stretch', scope: 'call', app: 'zoom.us' })
    expect(h.store.screenText(m.id).map((r) => r.text)).toEqual(['first stretch', 'second stretch'])
  })
  it('reads the setting when a meeting starts, not once for good', () => {
    const h = hooked({ enabled: false }); const a = h.meeting('A'), b = h.meeting('B')
    h.starts.forEach((f) => f(a))
    h.enabled.on = true
    h.starts.forEach((f) => f(b))
    expect(h.readers).toHaveLength(1)
  })
})

describe('the real process plumbing (a stand-in program, never a real screen)', () => {
  /** a program that says what it was given, prints a reading, then waits for stdin to close like the real helper */
  function standIn() {
    const root = mkdtempSync(join(tmpdir(), 'yogurt-screen-bin-')); dirs.push(root)
    const file = join(root, 'yogurt-mac')
    writeFileSync(file, [
      '#!/bin/sh',
      'printf \'{"t":1,"error":"args=%s"}\\n\' "$*"',
      'printf \'{"t":2,"text":"hello from the screen","app":"Zoom","lines":1}\\n\'',
      'printf \'not json at all\\n\'',
      'printf \'{"t":3,"text":"after a cut line","app":"Zoom","lines":1}\\n\'',
      'cat > /dev/null',   // ends when Yogurt closes stdin
      '',
    ].join('\n'))
    chmodSync(file, 0o755)
    return file
  }
  it('passes the arguments, reads the lines (skipping one that is cut), and ends the process when stopped', async () => {
    const lines: ScreenLine[] = []
    let exited = false
    const reader = helperScreenWatch(() => standIn())({ callApps: ['us.zoom.xos', 'com.microsoft.teams2'], also: ['com.apple.iWork.Keynote'], display: false, excluded: ['com.a.b', 'com.c.d'], fast: true }, (l) => lines.push(l), () => { exited = true })
    await vi.waitFor(() => expect(lines).toHaveLength(3), { timeout: 5000 })
    expect(lines[0].error).toBe('args=screen-watch 10000 --fast --call-app us.zoom.xos --call-app com.microsoft.teams2 --also com.apple.iWork.Keynote --exclude com.a.b --exclude com.c.d')
    expect(lines.slice(1).map((l) => l.text)).toEqual(['hello from the screen', 'after a cut line'])
    expect(exited).toBe(false)
    reader.stop()
    await vi.waitFor(() => expect(exited).toBe(true), { timeout: 5000 })
  })
})

describe('the helper call and the setting', () => {
  it('builds the screen-watch arguments: how often, what may be read, the quick reading when asked for, and one --exclude per app', () => {
    const none = { callApps: [], also: [], display: false, excluded: [] }
    expect(screenWatchArgs(10_000, { ...none, callApps: ['a.b'], also: ['k.l'], excluded: ['x.y', 'z.w'] })).toEqual(['screen-watch', '10000', '--call-app', 'a.b', '--also', 'k.l', '--exclude', 'x.y', '--exclude', 'z.w'])
    expect(screenWatchArgs(5_000, { ...none, fast: true })).toEqual(['screen-watch', '5000', '--fast'])
  })
  it('puts --display in the arguments only when the whole display is asked for', () => {
    const base = { callApps: ['a.b'], also: [], excluded: [] }
    expect(screenWatchArgs(10_000, { ...base, display: false })).not.toContain('--display')
    expect(screenWatchArgs(10_000, { ...base, display: true })).toContain('--display')
  })
  it('reads the whole display only when the scope is exactly "display": anything else is the call window only', () => {
    expect(screenTextWholeDisplay({})).toBe(false)
    for (const scope of ['call', 'Display', 'whole', 'all', '', 'display ', true, 1, null] as unknown[]) expect(screenTextWholeDisplay({ screenTextScope: scope as 'call' }), String(scope)).toBe(false)
    expect(screenTextWholeDisplay({ screenTextScope: 'display' })).toBe(true)
    // turning the whole display on does not turn screen text on
    expect(screenTextOn({ screenTextScope: 'display' })).toBe(false)
  })
  it('takes only things that look like app bundle ids as the apps to read, without repeats, at most 20', () => {
    expect(screenTextApps({})).toEqual([])
    expect(screenTextApps({ screenTextApps: 'com.apple.iWork.Keynote' as unknown as string[] })).toEqual([])
    expect(screenTextApps({ screenTextApps: ['com.apple.iWork.Keynote', 'com.apple.iWork.Keynote', '', ' bad id', 'x', '--display', '../etc', 7 as unknown as string, 'org.mozilla.firefox'] }))
      .toEqual(['com.apple.iWork.Keynote', 'org.mozilla.firefox'])
    expect(screenTextApps({ screenTextApps: Array.from({ length: 50 }, (_, i) => `com.example.app${i}`) })).toHaveLength(20)
  })
  it('is off unless "screenText": true', () => {
    expect(screenTextOn({})).toBe(false)
    expect(screenTextOn({ screenText: false })).toBe(false)
    expect(screenTextOn({ screenText: true })).toBe(true)
  })
})
