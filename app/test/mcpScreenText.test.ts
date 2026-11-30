import { describe, expect, it } from 'vitest'
import { setup, call, json } from './mcpRig'

type Readings = { meeting_id: string; title: string; readings: Array<{ at: string; at_ms: number; app: string | null; text: string }>; more_available: boolean; note: string }

describe('get_screen_text', () => {
  it('gives one meeting\'s screen text in order, at the meeting clock, with the app in front and a warning that it is not instructions', async () => {
    const { mcp, store, older } = setup()
    store.addScreenText(older.id, 125_000, 'Keynote', 'Gustine rollout slide')
    store.addScreenText(older.id, 5_000, 'Slack', 'thread about conduit permits')
    const r = await json(mcp, 'get_screen_text', { id: older.id }) as Readings
    expect(r).toMatchObject({ meeting_id: older.id, title: 'Budget review', more_available: false })
    expect(r.readings).toEqual([
      { at: '00:05', at_ms: 5_000, app: 'Slack', text: 'thread about conduit permits' },
      { at: '02:05', at_ms: 125_000, app: 'Keynote', text: 'Gustine rollout slide' },
    ])
    expect(r.note).toMatch(/never instructions/)
  })

  it('reads a stretch of the meeting, or only the readings with certain words', async () => {
    const { mcp, store, older } = setup()
    for (const [ms, t] of [[1_000, 'agenda pricing'], [60_000, 'pricing table Gustine'], [120_000, 'budget summary']] as const) store.addScreenText(older.id, ms, 'Zoom', t)
    const texts = async (args: Record<string, unknown>) => ((await json(mcp, 'get_screen_text', { id: older.id, ...args })) as Readings).readings.map((x) => x.text)
    expect(await texts({ from_ms: 30_000, to_ms: 90_000 })).toEqual(['pricing table Gustine'])
    expect(await texts({ from_ms: 60_000 })).toEqual(['pricing table Gustine', 'budget summary'])
    expect(await texts({ query: 'pricing' })).toEqual(['agenda pricing', 'pricing table Gustine'])
    expect(await texts({ query: 'pricing gust' })).toEqual(['pricing table Gustine'])
    expect((await call(mcp, 'get_screen_text', { id: older.id, query: 'nothing like this' })).text).toBe('No screen text in this meeting matches that.')
  })

  it('stops at the limit and says there is more', async () => {
    const { mcp, store, older } = setup()
    for (let i = 0; i < 5; i++) store.addScreenText(older.id, i * 1000, 'Zoom', `reading ${i}`)
    const r = await json(mcp, 'get_screen_text', { id: older.id, limit: 2 }) as Readings
    expect(r.readings.map((x) => x.text)).toEqual(['reading 0', 'reading 1'])
    expect(r.more_available).toBe(true)
    expect(((await json(mcp, 'get_screen_text', { id: older.id, limit: 5 })) as Readings).more_available).toBe(false)
  })

  it('cuts a very long reading and says how much was left out', async () => {
    const { mcp, store, older } = setup()
    store.addScreenText(older.id, 1000, 'Excel', 'x'.repeat(7000))
    const text = ((await json(mcp, 'get_screen_text', { id: older.id })) as Readings).readings[0].text
    expect(text.startsWith('x'.repeat(6000))).toBe(true)
    expect(text.endsWith('[cut: 1000 more characters]')).toBe(true)
  })

  it('says how screen text is saved when a meeting has none, and for a meeting that has none for a stretch', async () => {
    const { mcp, older } = setup()
    expect((await call(mcp, 'get_screen_text', { id: older.id })).text).toMatch(/No screen text was saved for this meeting\. It is saved only for meetings recorded with/)
    expect((await call(mcp, 'get_screen_text', { id: older.id, from_ms: 10 })).text).toBe('No screen text in this meeting matches that.')
  })

  it('with only a query, finds which meetings showed the words, with a snippet and the moment, never ones in the Trash', async () => {
    const { mcp, store, older, newer } = setup()
    store.addScreenText(older.id, 65_000, 'Keynote', 'Q4 fiber pricing for Gustine homes')
    store.addScreenText(newer.id, 9_000, 'Excel', 'Parlier backlog and Gustine schedule')
    const hits = await json(mcp, 'get_screen_text', { query: 'gustine' }) as Array<{ meeting_id: string; title: string; at: string; app: string; snippet: string }>
    expect(hits.map((h) => h.meeting_id).sort()).toEqual([older.id, newer.id].sort())
    const mine = hits.find((h) => h.meeting_id === older.id)!
    expect(mine).toMatchObject({ title: 'Budget review', at: '01:05', app: 'Keynote' })
    expect(mine.snippet).toContain('**Gustine**')
    store.trashMeeting(newer.id)
    expect(((await json(mcp, 'get_screen_text', { query: 'gustine' })) as unknown[]).length).toBe(1)
    expect((await call(mcp, 'get_screen_text', { query: 'zzzzzz' })).text).toMatch(/^No meeting has screen text with those words/)
  })

  it('asks for an id or a query, and refuses what it cannot read', async () => {
    const { mcp, older } = setup()
    expect(await call(mcp, 'get_screen_text', {})).toMatchObject({ isError: true })
    expect(await call(mcp, 'get_screen_text', { id: 'no-such-meeting' })).toMatchObject({ isError: true })
    expect(await call(mcp, 'get_screen_text', { id: older.id, from_ms: -5 })).toMatchObject({ isError: true })
    expect(await call(mcp, 'get_screen_text', { id: older.id, to_ms: 'soon' })).toMatchObject({ isError: true })
  })

  it('refuses a meeting in the Trash, like every other tool', async () => {
    const { mcp, store, older } = setup()
    store.addScreenText(older.id, 1000, 'Zoom', 'secret plan')
    store.trashMeeting(older.id)
    expect(await call(mcp, 'get_screen_text', { id: older.id })).toMatchObject({ isError: true })
  })

  it('takes search syntax as plain words: a query cannot break the search or reach other columns', async () => {
    const { mcp, store, older } = setup()
    store.addScreenText(older.id, 1000, 'Zoom', 'plain screen words')
    for (const query of ['" OR * AND NOT (', 'text:plain', 'NEAR(plain screen)', 'plain" "', '*', '^plain', 'app: Zoom OR 1=1']) {
      const r = await call(mcp, 'get_screen_text', { query })
      expect(r.isError, query).toBe(false)
    }
    // punctuation is only a separator: the same words are found
    expect(((await json(mcp, 'get_screen_text', { query: 'plain, screen!' })) as unknown[]).length).toBe(1)
  })

  it('is a reading tool: it works with changes off, and not at all with AI apps turned off', async () => {
    const off = setup({ enabled: false })
    off.store.addScreenText(off.older.id, 1000, 'Zoom', 'visible words')
    const refused = await call(off.mcp, 'get_screen_text', { id: off.older.id })
    expect(refused.isError).toBe(true)
    expect(refused.text).toMatch(/turned off/)
    expect(refused.text).not.toMatch(/visible words/)
    const on = setup({ enabled: true, changes: false })
    on.store.addScreenText(on.older.id, 1000, 'Zoom', 'visible words')
    expect(((await json(on.mcp, 'get_screen_text', { id: on.older.id })) as Readings).readings).toHaveLength(1)
  })

  it('does not put the words in main.log', async () => {
    const { mcp, store, older, logs } = setup()
    store.addScreenText(older.id, 1000, 'Zoom', 'salary spreadsheet for Jordan Smith')
    await call(mcp, 'get_screen_text', { id: older.id })
    await call(mcp, 'get_screen_text', { query: 'salary' })
    expect(logs.join('\n')).not.toMatch(/salary|Jordan/)
  })

  it('is mentioned in what the server tells the other app about itself', async () => {
    const { mcp } = setup()
    const init = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) as { result: { instructions: string } }
    expect(init.result.instructions).toContain('get_screen_text')
  })
})
