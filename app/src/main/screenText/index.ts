import type { RecordingStart } from '../meeting'
import { t } from '../../shared/i18n'
import type { Meeting, Store } from '../store'

/**
 * Screen text (a prototype, Mac only, off unless "screenText": true is in settings.json): while a meeting records, the text
 * in the call's own window is read every few seconds, and when its picture changed and its words differ, that text is saved
 * with the meeting at the meeting's own clock. Only text is kept: never a picture. It runs only while a meeting records,
 * so nothing is read between meetings. yogurt-mac screen-watch does the looking (Screen.swift).
 *
 * What it may read is narrow on purpose, because a call is when other things are open (mail, banking, messages):
 *  - the call's window: found the way Yogurt finds it to name who is talking (Zoom's meeting window, a Teams window with a
 *    Leave or Mute button, a browser window whose front tab is a Meet call). Each window is captured on its own, so nothing
 *    beside or above it can come into the picture. No call window found, or no Accessibility to find it: nothing is read.
 *  - the windows of apps the person names ("screenTextApps"), to read what they share from.
 *  - the whole display, only when the person sets "screenTextScope": "display". Its readings say "Whole display (any app)".
 * Nothing leaves the computer, and main.log gets counts, never the text (it is pasted into public issues).
 */

/** what yogurt-mac screen-watch prints: a reading, or why it could not read. scope: which kind of thing it was read from */
export type ScreenLine = { t: number; text?: string; scope?: 'call' | 'also' | 'display'; app?: string; bundleId?: string; lines?: number; changed?: number; error?: string }
/** What may be read: callApps: the apps whose live call window is read; also: apps named by the person, all their normal
 * windows; display: the whole display (the person's own choice); excluded: apps never read, by any of these */
export type ScreenReach = { callApps: string[]; also: string[]; display: boolean }
/** onExit: the reader ended (any reason) */
export type ScreenWatch = (o: ScreenReach & { excluded: string[]; fast?: boolean }, onLine: (l: ScreenLine) => void, onExit: () => void) => { stop(): void }

/** how often the screen is looked at (the helper never goes faster than every 2 s) */
export const WATCH_EVERY_MS = 10_000
/** the label of a reading of the whole display: it names no app, because its words can come from any of them */
export const WHOLE_DISPLAY = 'Whole display (any app)'
/**
 * Apps whose windows are never read, by any of the ways above: password managers and the Mac's own key stores. A starting
 * list, not a promise: the bundle ids are from memory, and the person should be able to add apps (a Settings list) before
 * this is more than a prototype.
 */
export const NEVER_READ = [
  'com.1password.1password', 'com.agilebits.onepassword7', 'com.bitwarden.desktop', 'org.keepassxc.keepassxc',
  'com.lastpass.LastPass', 'com.apple.keychainaccess', 'com.apple.Passwords',
]
/** a reader that ends on its own is started again this many times per meeting, a few seconds apart */
export const MAX_RESTARTS = 5
export const RESTART_MS = 5_000
/** no more rows than this per meeting (10 s apart that is over eight hours), so a bug can never fill the disk */
export const MAX_ROWS = 3000

type Session = { id: string; zero: number; reach: ScreenReach; watch?: { stop(): void }; /** the reader whose words count: a replaced or stopped one is ignored, so a narrower choice never gets a last line of the wider one */ reader?: object; rows: number; reads: number; restarts: number; denied: boolean; stopped: boolean; errors: Set<string> }

/** what to tell the log about a reader's trouble, in words that say what is (not) being read now */
const TROUBLE: Record<string, string> = {
  'no-accessibility': 'no Accessibility permission, so the call window cannot be found and nothing is read (allow Accessibility for Yogurt, or choose the whole display in settings.json)',
  'no-call-window': 'no call window on screen yet: nothing is read until there is one',
  'nothing-to-read': 'nothing to read: no call app, no named app and no whole display',
}

export function hookScreenText(p: {
  store: Pick<Store, 'addScreenText'>
  watch: ScreenWatch
  /** the "screenText" setting: read when a meeting starts, and again at refresh() (a change in Settings) */
  enabled: () => boolean
  /** the meeting recording now, if any */
  active: () => Meeting | null
  paused?: (id: string) => boolean
  /** time the recording has been paused so far: the meeting's clock (and its audio) leaves it out, so a reading's time must too */
  pausedMs?: (id: string) => number
  warn?: (message: string) => void
  /** what may be read for this meeting: the call apps its call is in, and what the person chose in settings */
  reach: (m: Meeting) => ScreenReach
  /** asks for Screen Recording once (the system's own prompt); runs at most once while Yogurt runs */
  askPermission: () => Promise<unknown>
  onStart: (fn: (m: RecordingStart) => void) => unknown
  onStop: (fn: (m: Meeting) => void) => unknown
  log?: (msg: string) => void
  /** how a restart is waited for (tests call it at once) */
  later?: (fn: () => void, ms: number) => unknown
}) {
  const log = p.log ?? ((s: string) => console.info(s))
  const later = p.later ?? ((fn, ms) => setTimeout(fn, ms).unref())
  const sessions = new Map<string, Session>()
  /** each recording's time zero, kept while it records whether or not screen text was on: switching it on in Settings during the meeting starts at the right clock */
  const zeros = new Map<string, number>()
  let asked = false

  const onLine = (s: Session, l: ScreenLine) => {
    if (s.stopped) return
    if (l.error) {
      if (l.error === 'no-permission') {
        s.denied = true
        log('screen text: no Screen Recording permission, so the screen is not read in this meeting')
        // the system's prompt, once; the next meeting reads the screen if it was allowed
        p.warn?.(t('Screen text is unavailable. Allow Screen Recording in System Settings and restart Yogurt if required.'))
        if (!asked) {
          asked = true
          void p.askPermission().then((result) => {
            if (!(result as { granted?: boolean } | null)?.granted || s.stopped || sessions.get(s.id) !== s || p.paused?.(s.id)) return
            s.reader = undefined; s.watch?.stop(); s.watch = undefined; s.denied = false
            begin(s)
          }).catch(() => {})
        }
      } else if (!s.errors.has(l.error)) {
        s.errors.add(l.error); log(`screen text: ${TROUBLE[l.error] ?? l.error}`)
        p.warn?.(l.error === 'no-accessibility' ? t('Screen text cannot find the call window. Allow Accessibility for Yogurt.')
          : l.error === 'no-call-window' ? t('Screen text cannot find the call window yet. Check the call window and Accessibility permission.')
          : t('Screen text could not read a window. Check Yogurt settings and permissions.'))
      }
      return
    }
    if (typeof l.text !== 'string') return
    s.reads++
    if (s.rows >= MAX_ROWS) return
    // Which app the words came from is the window they were read in. A whole-display reading names no app (its words can be
    // from any), whatever the reader called it: this side decides the label, so the record never points at the wrong app.
    const app = l.scope === 'display' ? WHOLE_DISPLAY : l.app?.trim() || null
    // the meeting's clock: the reading's wall time less the meeting's time zero
    if (p.store.addScreenText(s.id, Math.max(0, l.t - s.zero - (p.pausedMs?.(s.id) ?? 0)), app, l.text)) {
      s.rows++
      // counts only: what the screen showed belongs to the people in the meeting
      if (s.rows === 1 || s.rows % 25 === 0) log(`screen text: ${s.rows} readings saved (${l.text.length} characters, ${l.lines ?? 0} lines in the latest, from a ${l.scope ?? 'call'} window)`)
    }
  }

  const begin = (s: Session) => {
    const reader = {}
    s.reader = reader
    try {
      s.watch = p.watch({ ...s.reach, excluded: NEVER_READ }, (l) => { if (s.reader === reader) onLine(s, l) }, () => {
        // a reader that was replaced or stopped ending is no news; one that ends on its own: no permission is final, anything
        // else is tried again a few times
        if (s.reader !== reader || s.stopped || sessions.get(s.id) !== s || s.denied) return
        s.watch = undefined
        if (s.restarts >= MAX_RESTARTS) { log('screen text: the reader keeps ending, so the screen is not read for the rest of this meeting'); p.warn?.(t('Screen text stopped after repeated errors. Restart Yogurt or check its settings.')); return }
        s.restarts++
        later(() => { if (!s.stopped && sessions.get(s.id) === s && s.reader === reader) begin(s) }, RESTART_MS)
      })
    } catch (e) { console.error('screen text: the reader did not start', e); p.warn?.(t('Screen text could not start. Check Yogurt settings and permissions.')) }
  }

  /** Starts reading for a meeting if the setting is on and there is something it may read. Returns whether it did. */
  const open = (m: Meeting, zero: number): boolean => {
    if (!p.enabled() || p.paused?.(m.id) || sessions.has(m.id)) return false
    const reach = p.reach(m)
    if (!reach.display && !reach.callApps.length && !reach.also.length) { log('screen text: nothing to read for this meeting (no call app known)'); return false }
    const s: Session = { id: m.id, zero, reach, rows: 0, reads: 0, restarts: 0, denied: false, stopped: false, errors: new Set() }
    sessions.set(m.id, s)
    log(reach.display ? 'screen text: reading the WHOLE DISPLAY for this meeting (the person chose this in settings)'
      : `screen text: reading only the call window${reach.also.length ? ` and the windows of ${reach.also.length} named app${reach.also.length === 1 ? '' : 's'}` : ''} for this meeting`)
    begin(s)
    return true
  }
  /** Stops reading for a meeting, at once: the reader is told to end and anything it still says is ignored. */
  const close = (id: string, why: string) => {
    const s = sessions.get(id)
    if (!s) return
    s.stopped = true; s.reader = undefined
    s.watch?.stop(); s.watch = undefined
    sessions.delete(id)
    log(`screen text: ${why}, ${s.rows} readings saved of ${s.reads} read`)
  }

  p.onStart((m) => {
    zeros.set(m.id, m.resume ? m.resume.startedAt - m.resume.startMs : m.startedAt)
    open(m, zeros.get(m.id)!)
  })

  p.onStop((m) => {
    zeros.delete(m.id)
    close(m.id, 'stopped')
  })

  return {
    /**
     * Settings changed (the switch, the scope or the apps): the meeting recording now follows it at once, not at the next one.
     * Switched off: reading stops now. Switched on: reading starts now, with the meeting's own clock. What may be read changed:
     * the reader is replaced by one with the new reach. Nothing recording: nothing to do (the next meeting reads the settings).
     */
    refresh() {
      const m = p.active()
      const zero = m ? zeros.get(m.id) : undefined
      if (!m || zero === undefined) return
      const s = sessions.get(m.id)
      if (!p.enabled() || p.paused?.(m.id)) { close(m.id, p.enabled() ? 'paused' : 'turned off'); return }
      if (!s) { open(m, zero); return }
      const reach = p.reach(m)
      if (JSON.stringify(reach) === JSON.stringify(s.reach) && !s.denied) return
      // keep what was saved, read from now on with the new reach
      s.watch?.stop(); s.watch = undefined; s.reader = undefined
      s.reach = reach; s.restarts = 0; s.denied = false; s.errors.clear()
      log(reach.display ? 'screen text: now reading the WHOLE DISPLAY (the person chose this in settings)'
        : `screen text: now reading only the call window${reach.also.length ? ` and the windows of ${reach.also.length} named app${reach.also.length === 1 ? '' : 's'}` : ''}`)
      begin(s)
    },
  }
}
