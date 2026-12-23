import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { btn, frame, setup } from './desk-fixture.ts'
import { listing, sourceFiles } from '../web/codeSyntax.ts'

test('Reader • format without evaluating templates, preserve raw bytes and handle malformed source', async () => {
  const original =
    'root.innerHTML=\x60<style>.box{color:red}</style><b>\x24{danger()}</b>\x60;\r\nfunction danger(){throw Error("never run")}\n'
  const files = sourceFiles(original)
  assert.deepEqual(
    files.map((f) => f.name),
    ['app.js', 'index.html', 'styles.css'],
  )
  const pretty = await listing(files[0]!, false)
  assert.ok(!pretty.fallback)
  assert.match(pretty.text, /color: red/)
  assert.equal(pretty.symbols[0]?.label, 'danger')
  assert.equal((await listing(files[0]!, true)).text, original)
  const broken = await listing(sourceFiles('const =')[0]!, false)
  assert.ok(broken.fallback)
  assert.equal(broken.text, 'const =')
})
test('Reader • real T1 navigation, formatted and raw copy, keyboard search, mobile and preview retention', async (t) => {
  const { page, site, turns } = await setup(t, (c) => {
    delete c.mode
    c.interactive = true
  })
  const original = JSON.parse(readFileSync('validation/m1/t1-template.json', 'utf8')).item.code
  await page.goto(site.url + '#latest')
  await page.reload()
  const amount = frame(page).getByRole('textbox', { name: '账单总额（元）' })
  await amount.fill('139')
  await btn(page, '代码').click()
  const pretty = page.locator('.codeReader[data-view=pretty]')
  await pretty.waitFor()
  const text = page.locator('pre[aria-label="只读代码"]')
  if (process.env.ATOM_READER_SCREEN === '1')
    await page.screenshot({ path: 'validation/m1/reader.png' })
  await btn(page, '展开HTML 片段').click()
  assert.ok((await text.locator('.sourceRow').count()) > 100)
  assert.ok((await text.locator('.tok-className').count()) > 0)
  assert.match(await text.innerText(), /display: grid/)
  await btn(page, '折叠HTML 片段').click()
  await page.locator('.symbolTree button').filter({ hasText: 'update' }).click()
  assert.match(await text.locator('.currentLine').innerText(), /function update/)
  await page.keyboard.press('Control+f')
  const search = page.getByRole('textbox', { name: '查找代码或跳转行号' })
  await search.fill('return')
  await text.locator('.currentLine mark').first().waitFor()
  const first = await text.locator('.currentLine').getAttribute('data-line')
  await search.press('Enter')
  assert.notEqual(await text.locator('.currentLine').getAttribute('data-line'), first)
  await search.fill(':15')
  await text.locator('.currentLine[data-line="15"]').waitFor()
  await search.press('Escape')
  await btn(page, '原文').click()
  await page.locator('.codeReader[data-view=raw]').waitFor()
  assert.equal(await text.textContent(), original)
  await btn(page, '格式化').click()
  await pretty.waitFor()
  await page.locator('.sourceTree').getByText('styles.css', { exact: false }).click()
  await text.filter({ hasText: 'display: grid' }).waitFor()
  assert.doesNotMatch(await text.innerText(), /root.innerHTML/)
  await btn(page, '复制当前视图').click()
  await page.getByText('已复制视图', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await text.textContent())
  await btn(page, '复制代码').click()
  await page.getByText('已复制', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), original)
  await btn(page, '放大代码').click()
  await btn(page, '退出放大').click()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('.codeReader.compact').waitFor()
  await btn(page, '文件浏览器').click()
  await page.locator('.sourceTree button').filter({ hasText: 'index.html' }).click()
  await text.filter({ hasText: '<style>' }).waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (process.env.ATOM_READER_SCREEN === '1')
    await page.screenshot({ path: 'validation/m1/reader-mobile.png' })
  await btn(page, '预览').click()
  assert.equal(await amount.inputValue(), '139')
  assert.equal(turns(), 0)
})
