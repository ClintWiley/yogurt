import { openFromCorner } from './cornerNavigation'
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const main = join(import.meta.dirname, '../out/main/index.js')
const zoom = { bundleId: 'us.zoom.xos', name: 'zoom.us' }

async function launch(o: { settings?: object; env?: Record<string, string> } = {}) {
  const userData = mkdtempSync(join(tmpdir(), 'yogurt-e2e-'))
  if (o.settings) writeFileSync(join(userData, 'settings.json'), JSON.stringify(o.settings))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData, ...o.env } })
  const page = await app.firstWindow()
  await expect(page.getByTestId('home')).toBeVisible()
  return { app, page, userData }
}
type Reading = { micApps: { bundleId: string; name: string }[]; events: unknown[]; runningApps?: string[] }
const fake = <T = unknown>(app: ElectronApplication, fn: string, arg?: unknown) =>
  app.evaluate((_e, [fn, arg]) => (globalThis as unknown as Record<string, Record<string, (a?: unknown) => unknown>>).__fake__[fn as string](arg), [fn, arg] as const) as Promise<T>
const signals = (app: ElectronApplication, r: Reading) => fake(app, 'signals', r)
const advance = (app: ElectronApplication, ms: number) => fake(app, 'advance', ms)
const notice = (app: ElectronApplication) => fake<{ title: string; body: string } | null>(app, 'notice')
const cards = (app: ElectronApplication) => app.windows().filter((w) => !w.isClosed() && w.url().includes('#prompt')).length
const widgetView = async (app: ElectronApplication) => (await fake<{ view: { kind: string } | null }>(app, 'widget')).view
const presented = async (app: ElectronApplication) => (await fake<{ presented: number }>(app, 'main')).presented
const event = () => {
  const start = Date.now() - 60_000
  return { id: 'ev1', title: 'Design review', start, end: start + 30 * 60_000, attendees: [], url: 'https://zoom.us/j/1' }
}

test('off by default; the Settings switch saves it', async () => {
  const { app, page, userData } = await launch()
  try {
    await openFromCorner(page, 'settings-open', 'recording')
    const toggle = page.getByTestId('autostart-toggle')
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
    await expect.poll(() => JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).startWhenCallStarts).toBe(true)
  } finally { await app.close() }
})

test('off: a call offers the card and starts nothing', async () => {
  const { app } = await launch()
  try {
    await signals(app, { micApps: [zoom], events: [event()] })
    await expect.poll(() => cards(app)).toBe(1)
    expect((await widgetView(app))?.kind).not.toBe('recording')
  } finally { await app.close() }
})

test('turned on: a call starts the recording with no card and without taking focus, and its end stops it', async () => {
  const { app, page, userData } = await launch({ settings: { startWhenCallStarts: true }, env: { YOGURT_BACKGROUND: '1' } })
  try {
    const before = await presented(app)
    await signals(app, { micApps: [zoom], events: [event()] })
    await expect.poll(() => widgetView(app)).toMatchObject({ kind: 'recording' })
    // no "Take notes?" card and no "Take notes?" notification: the recording started on its own
    expect(cards(app)).toBe(0)
    expect(await notice(app)).toBeNull()
    expect(await presented(app)).toBe(before)
    // the call ends: Already quiet for a minute, so the app grace (4 s) is all that is left
    await fake(app, 'silence', 60_000)
    await signals(app, { micApps: [], events: [event()] })
    await advance(app, 4_500)
    await expect.poll(() => notice(app)).toEqual({ title: 'Recording stopped when the call ended.', body: 'Design review' })
    const logs = readFileSync(join(userData, 'logs/main.log'), 'utf8')
    expect(logs).toContain('CALL auto-start app=Zoom')
    expect(logs).not.toContain('CALL offer')
    expect(logs).toMatch(/CALL gone meeting=\S+ app=Zoom/)
    // the same call never starts a second recording
    await expect(page.getByTestId('home')).toBeVisible()
  } finally { await app.close() }
})

test('rejoining a call whose recording ended: the card offers Resume, and goes away with the call', async () => {
  const { app } = await launch({ settings: { startWhenCallStarts: true }, env: { YOGURT_BACKGROUND: '1' } })
  try {
    await signals(app, { micApps: [zoom], events: [event()] })
    await expect.poll(() => widgetView(app)).toMatchObject({ kind: 'recording' })
    await fake(app, 'silence', 60_000)
    await signals(app, { micApps: [], events: [event()] })
    await advance(app, 4_500)
    await expect.poll(() => notice(app)).toMatchObject({ title: 'Recording stopped when the call ended.' })
    // a look with no call between the stop and the rejoin
    await signals(app, { micApps: [], events: [event()] })
    // the finished note keeps its guarded Resume: nothing records by itself, the card asks
    await signals(app, { micApps: [zoom], events: [event()] })
    await expect.poll(() => cards(app)).toBe(1)
    expect((await widgetView(app))?.kind).not.toBe('recording')
    // the card goes once the call has been over for the grace
    await signals(app, { micApps: [], events: [event()] })
    await advance(app, 2 * 60_000)
    await signals(app, { micApps: [], events: [event()] })
    await expect.poll(() => cards(app)).toBe(0)
  } finally { await app.close() }
})
