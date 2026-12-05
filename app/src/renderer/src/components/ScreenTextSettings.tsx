import { useCallback, useEffect, useState } from 'react'
import { t } from '../../../shared/i18n'
import { LoadingContent } from './LoadingContent'
import { SettingsToggle } from './SettingsToggle'
import { ChevronDown, X } from './Icons'

type Scope = 'call' | 'display'
type RunningApp = { id: string; name: string }

/**
 * Settings → Recording → Screen text (Mac): while a meeting records, Yogurt reads the words in the call's own window and saves
 * them with the meeting. Off until switched on. What it may read is the person's choice, and the narrowest is the default:
 * the call window only; apps they name beside it; or, only if they pick it here, the whole display.
 * A change applies to the meeting recording now at once: switching it off stops the reading right away.
 */
export function ScreenTextSettings() {
  const [loaded, setLoaded] = useState(false)
  const [on, setOn] = useState(false)
  const [scope, setScope] = useState<Scope>('call')
  const [apps, setApps] = useState<string[]>([])
  /** the apps running when the list was last opened: their names for the chips, and what can be added */
  const [running, setRunning] = useState<RunningApp[]>([])
  /** the Mac's answer when it was turned on: false means Screen Recording is not allowed for Yogurt (yet) */
  const [granted, setGranted] = useState<boolean | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    void window.yogurt.settings.get().then((p) => {
      setOn(p.screenText); setScope(p.screenTextScope); setApps(p.screenTextApps); setLoaded(true)
    })
  }, [])
  const refreshRunning = useCallback(() => { void window.yogurt.settings.screenTextRunningApps().then(setRunning).catch(() => {}) }, [])
  useEffect(() => { if (on) refreshRunning() }, [on, refreshRunning])

  const save = async (change: () => Promise<void>) => {
    setFailed(false)
    try { await change() } catch { setFailed(true) }
  }
  const toggle = () => save(async () => {
    const next = !on
    const r = await window.yogurt.settings.setScreenText(next)
    setOn(next)
    // only a "no" is news: it says where to allow it. A first prompt answers "no" until it is answered; the note stays until turned off.
    setGranted(next ? r?.granted ?? null : null)
  })
  const chooseScope = (v: Scope) => save(async () => { await window.yogurt.settings.setScreenTextScope(v); setScope(v) })
  const saveApps = (next: string[]) => save(async () => { setApps(await window.yogurt.settings.setScreenTextApps(next)) })
  const nameOf = (id: string) => running.find((a) => a.id === id)?.name ?? id
  const addable = running.filter((a) => !apps.includes(a.id))

  return (
    <LoadingContent pending={!loaded} testId="settings-loading"><div data-testid="settings-screen-text" className="settings-group">
      <div className="settings-row">
        <div className="settings-row-copy">
          <label htmlFor="screen-text-toggle" className="settings-label">{t('Read the call window')}</label>
          <p id="screen-text-description" className="settings-description">{t('While you record, save the words in the call window with the meeting. Only text is kept, never pictures.')}</p>
          {on && granted === false && <p data-testid="screen-text-permission" className="settings-description">{t('In System Settings, turn on Yogurt in {pane}, then restart Yogurt.', { pane: t('Screen & System Audio Recording') })}</p>}
          {failed && <p role="alert" className="settings-description">{t('Couldn\'t save your changes')}</p>}
        </div>
        <SettingsToggle id="screen-text-toggle" data-testid="screen-text-toggle" role="switch" aria-checked={on} aria-describedby="screen-text-description"
          className="settings-toggle" onClick={toggle}><span className="settings-toggle-knob" /></SettingsToggle>
      </div>
      {on && <div className="settings-row">
        <div className="settings-row-copy">
          <label htmlFor="screen-text-scope" className="settings-label">{t('What to read')}</label>
          {scope === 'display' && <p id="screen-text-scope-description" data-testid="screen-text-display-warning" className="settings-description">{t('Reads everything on the display, including mail and other windows. Only choose this if that is what you want.')}</p>}
        </div>
        <span className="settings-select-wrap">
          <select id="screen-text-scope" data-testid="screen-text-scope" value={scope} aria-describedby={scope === 'display' ? 'screen-text-scope-description' : undefined}
            onChange={(e) => void chooseScope(e.target.value as Scope)} className="settings-select">
            <option value="call">{t('The call window only')}</option>
            <option value="display">{t('The whole display')}</option>
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </span>
      </div>}
      {on && scope === 'call' && <div className="settings-row">
        <div className="settings-row-copy">
          <label htmlFor="screen-text-add-app" className="settings-label">{t('Also read these apps')}</label>
          <p className="settings-description">{t('Their windows are read too, for what you share from them.')}</p>
          {apps.length > 0 && <div data-testid="screen-text-apps" className="settings-jargon-field">
            {apps.map((id) => (
              <span key={id} data-testid="screen-text-app" className="settings-jargon-chip">
                <span dir="auto">{nameOf(id)}</span>
                <button type="button" aria-label={t('Remove {name}', { name: nameOf(id) })} onClick={() => void saveApps(apps.filter((x) => x !== id))} className="settings-jargon-remove">
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>}
        </div>
        <span className="settings-select-wrap">
          <select id="screen-text-add-app" data-testid="screen-text-add-app" value="" onFocus={refreshRunning} onMouseDown={refreshRunning}
            onChange={(e) => { if (e.target.value) void saveApps([...apps, e.target.value]) }} className="settings-select">
            <option value="">{t('Add an app…')}</option>
            {addable.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </span>
      </div>}
    </div></LoadingContent>
  )
}
