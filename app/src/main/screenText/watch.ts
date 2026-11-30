import { spawn, type ChildProcess } from 'node:child_process'
import os from 'node:os'
import { createInterface } from 'node:readline'
import { WATCH_EVERY_MS, type ScreenLine, type ScreenWatch } from './index'

/** Readers running now, so quitting can end them (they also end by themselves when Yogurt's end of stdin closes) */
const running = new Set<ChildProcess>()
export const killAllScreenWatches = () => { for (const c of running) c.kill('SIGKILL'); running.clear() }

/**
 * The helper's arguments: how often; what it may read (the live call window of these apps, the windows of the apps the
 * person named, and the whole display only when asked for: with none of them it reads nothing); the apps never read; and the
 * quicker, rougher reading when asked for
 */
export const screenWatchArgs = (every: number, o: { callApps: string[]; also: string[]; display: boolean; excluded: string[]; fast?: boolean }): string[] => [
  'screen-watch', String(every), ...(o.fast ? ['--fast'] : []),
  ...o.callApps.flatMap((id) => ['--call-app', id]), ...o.also.flatMap((id) => ['--also', id]), ...(o.display ? ['--display'] : []),
  ...o.excluded.flatMap((id) => ['--exclude', id]),
]

/** yogurt-mac screen-watch: one JSON line per change of the text of a window it may read, until its stdin is closed */
export const helperScreenWatch = (binary: () => string): ScreenWatch => (o, onLine, onExit) => {
  const child = spawn(binary(), screenWatchArgs(WATCH_EVERY_MS, o), { stdio: ['pipe', 'pipe', 'pipe'] })
  running.add(child)
  // recording and transcription come first: reading the screen runs at the lowest priority there is
  if (child.pid) { try { os.setPriority(child.pid, 19) } catch { /* it may have exited already */ } }
  createInterface({ input: child.stdout }).on('line', (l) => {
    try { onLine(JSON.parse(l) as ScreenLine) } catch { /* a cut line: the next reading comes soon */ }
  })
  child.stderr.on('data', () => {})
  child.on('error', (e) => console.error('screen text: the helper failed', e))
  child.on('exit', () => { running.delete(child); onExit() })
  return {
    stop() {
      child.stdin.end()
      setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL') }, 2000).unref()
    },
  }
}
