import { openFromCorner } from './cornerNavigation'
import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const main = join(import.meta.dirname, '../out/main/index.js')

async function launch(again?: string) {
  const userData = again ?? mkdtempSync(join(tmpdir(), 'yogurt-e2e-'))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData } })
  const page = await app.firstWindow()
  await expect(page.getByTestId('home')).toBeVisible()
  const saved = () => (existsSync(join(userData, 'settings.json')) ? JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')) : {})
  return { app, page, saved, userData }
}

/** opens one of the screen-text dropdowns and picks an option by its words */
async function choose(page: Page, testId: string, option: string) {
  await page.getByTestId(testId).click()
  await page.getByRole('option', { name: option, exact: true }).click()
}

test.describe('Settings → Recording → Screen text', () => {
  test('is off by default, and shows nothing about what is read until it is switched on', async () => {
    const { app, page, saved } = await launch()
    try {
      await openFromCorner(page, 'settings-open', 'recording')
      await expect(page.getByTestId('screen-text-toggle')).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByTestId('screen-text-scope')).toHaveCount(0)
      await expect(page.getByTestId('screen-text-add-app')).toHaveCount(0)
      expect(saved().screenText).toBeUndefined()
    } finally { await app.close() }
  })

  test('switching it on is saved, and offers the call window only, as the default', async () => {
    const { app, page, saved } = await launch()
    try {
      await openFromCorner(page, 'settings-open', 'recording')
      await page.getByTestId('screen-text-toggle').click()
      await expect(page.getByTestId('screen-text-toggle')).toHaveAttribute('aria-checked', 'true')
      await expect.poll(() => saved().screenText).toBe(true)
      await expect(page.getByTestId('screen-text-scope')).toHaveText('The call window only')
      await expect(page.getByTestId('screen-text-display-warning')).toHaveCount(0)
      // the whole display is never written unless chosen
      expect(saved().screenTextScope).toBeUndefined()
    } finally { await app.close() }
  })

  test('the whole display is a choice that shows a warning, hides the apps list, and goes back to the call window on a second choice', async () => {
    const { app, page, saved } = await launch()
    try {
      await openFromCorner(page, 'settings-open', 'recording')
      await page.getByTestId('screen-text-toggle').click()
      await expect(page.getByTestId('screen-text-add-app')).toBeVisible()
      await choose(page, 'screen-text-scope', 'The whole display')
      await expect.poll(() => saved().screenTextScope).toBe('display')
      await expect(page.getByTestId('screen-text-display-warning')).toBeVisible()
      await expect(page.getByTestId('screen-text-display-warning')).toContainText('including mail and other windows')
      await expect(page.getByTestId('screen-text-add-app')).toHaveCount(0)
      await choose(page, 'screen-text-scope', 'The call window only')
      await expect.poll(() => saved().screenTextScope).toBeUndefined()
      await expect(page.getByTestId('screen-text-display-warning')).toHaveCount(0)
      await expect(page.getByTestId('screen-text-add-app')).toBeVisible()
    } finally { await app.close() }
  })

  test('apps are added from the running ones, shown by name, saved by id, and removed again; a password manager is never offered', async () => {
    const { app, page, saved } = await launch()
    try {
      await openFromCorner(page, 'settings-open', 'recording')
      await page.getByTestId('screen-text-toggle').click()
      const add = page.getByTestId('screen-text-add-app')
      await expect(add).toHaveText('Add an app…')
      await add.click()
      await expect(page.getByRole('option')).toHaveText(['Keynote', 'PowerPoint'])
      await page.getByRole('option', { name: 'Keynote', exact: true }).click()
      await expect.poll(() => saved().screenTextApps).toEqual(['com.apple.iWork.Keynote'])
      await expect(page.getByTestId('screen-text-app')).toHaveText(['Keynote'])
      // what is added is not offered again
      await add.click()
      await expect(page.getByRole('option')).toHaveText(['PowerPoint'])
      await page.getByRole('option', { name: 'PowerPoint', exact: true }).click()
      await expect.poll(() => saved().screenTextApps).toEqual(['com.apple.iWork.Keynote', 'com.microsoft.Powerpoint'])
      await page.getByRole('button', { name: 'Remove Keynote' }).click()
      await expect.poll(() => saved().screenTextApps).toEqual(['com.microsoft.Powerpoint'])
      await page.getByRole('button', { name: 'Remove PowerPoint' }).click()
      // the last one removed leaves no empty list behind
      await expect.poll(() => saved().screenTextApps).toBeUndefined()
      await expect(page.getByTestId('screen-text-apps')).toHaveCount(0)
    } finally { await app.close() }
  })

  test('what was chosen is still there after Yogurt is closed and opened again, and switching it off removes the rest of the choices from view', async () => {
    const first = await launch()
    let userData = ''
    try {
      userData = first.userData
      await openFromCorner(first.page, 'settings-open', 'recording')
      await first.page.getByTestId('screen-text-toggle').click()
      await choose(first.page, 'screen-text-add-app', 'Keynote')
      await expect.poll(() => first.saved().screenTextApps).toEqual(['com.apple.iWork.Keynote'])
    } finally { await first.app.close() }
    const { app, page, saved } = await launch(userData)
    try {
      await openFromCorner(page, 'settings-open', 'recording')
      await expect(page.getByTestId('screen-text-toggle')).toHaveAttribute('aria-checked', 'true')
      await expect(page.getByTestId('screen-text-app')).toHaveText(['Keynote'])
      await page.getByTestId('screen-text-toggle').click()
      await expect(page.getByTestId('screen-text-toggle')).toHaveAttribute('aria-checked', 'false')
      await expect.poll(() => saved().screenText).toBeUndefined()
      await expect(page.getByTestId('screen-text-scope')).toHaveCount(0)
      await expect(page.getByTestId('screen-text-add-app')).toHaveCount(0)
    } finally { await app.close() }
  })
})
