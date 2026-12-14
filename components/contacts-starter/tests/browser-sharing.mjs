// PRD 0017 release-gate browser workflow for named address-book sharing. Run it in the pinned Shell browser
// container against a signed Contacts 1.0.0-dev.22 workspace (owner-dev or signed Compose). Not a CI test.
//
// /fixture/owner, /fixture/recipient, /fixture/unrelated and /fixture/foreign each hold one temporary synthetic
// account's `login`, `password` and `recovery` files. owner, recipient and unrelated are in the same organization
// with the Contacts route; the recipient is directory-visible under the display name in /fixture/recipient-name.
// foreign belongs to another organization. The run creates and deletes its own book and contact.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = process.env.FP_ORIGIN ?? 'https://fp-app.localhost:18443'
const organization = process.env.FP_ORGANIZATION ?? 'owner-contacts'
const app = `${origin}/apps/${organization}/org.fuzzypeanut.contacts`
const read = (who, kind) => readFile(`/fixture/${who}/${kind}`, 'utf8')
const browser = await chromium.launch({args:['--no-sandbox','--host-resolver-rules=MAP fp-app.localhost 127.0.0.1']})

async function signIn(who, path = app) {
  const context = await browser.newContext({ignoreHTTPSErrors:true})
  const response = await context.request.post(origin + '/api/v1/auth/local/recover', {headers:{Origin:origin}, data:{
    login:(await read(who, 'login')).trim(), password:(await read(who, 'password')).trim(),
    code:(await read(who, 'recovery')).split('\n')[0]}})
  assert.equal(response.status(), 200, `${who} could not sign in`)
  const page = await context.newPage()
  const failures = []
  page.on('pageerror', error => failures.push(error.message))
  await page.goto(path)
  await page.getByRole('heading', {name:'Contacts', exact:true}).waitFor()
  return {context, page, failures}
}

const management = page => page.getByText('Manage Contacts', {exact:true})
async function manage(page) {
  if (!await management(page).evaluate(summary => summary.parentElement.open)) await management(page).click()
}
const bookSelect = page => page.getByLabel('Address book', {exact:true})
async function choose(page, name) {
  const value = await bookSelect(page).locator('option', {hasText:name}).getAttribute('value')
  await bookSelect(page).selectOption(value)
}
const options = page => bookSelect(page).locator('option').allTextContents()

try {
  const book = `Shared fixture ${randomUUID().slice(0, 8)}`
  const recipientName = (await readFile('/fixture/recipient-name', 'utf8')).trim()
  const owner = await signIn('owner')
  // Owner creates the book and grants edit access by keyboard selection in the recipient picker.
  await manage(owner.page)
  await owner.page.getByRole('button', {name:'New address book'}).click()
  await owner.page.getByLabel('Book name').fill(book)
  await owner.page.getByRole('button', {name:'Save address book'}).click()
  await owner.page.getByText('Address book saved.').waitFor()
  await manage(owner.page)
  await owner.page.getByRole('button', {name:'Share address book'}).click()
  const dialog = owner.page.getByRole('dialog', {name:'Share ' + book})
  await dialog.getByText('No people or groups have been given access yet.').waitFor()
  const picker = dialog.getByLabel('Find a person or group')
  await picker.fill(recipientName)
  await dialog.getByRole('list', {name:'Matching recipients'}).waitFor()
  await picker.press('Tab')
  await owner.page.keyboard.press('Enter')
  await dialog.getByRole('button', {name:'Change recipient'}).waitFor()
  await dialog.getByLabel('Permission').selectOption('edit')
  await dialog.getByRole('button', {name:'Save access'}).click()
  await dialog.getByText(`${recipientName}`, {exact:false}).first().waitFor()
  await dialog.getByText('Can edit contacts', {exact:false}).waitFor()
  console.log('PASS owner discovered the recipient by label and granted edit access by keyboard')

  // Editor: writes contacts, has no sharing or deletion controls.
  const recipient = await signIn('recipient')
  assert.ok((await options(recipient.page)).some(text => text.includes(book) && text.includes('can edit')))
  await choose(recipient.page, book)
  await manage(recipient.page)
  assert.equal(await recipient.page.getByRole('button', {name:'Share address book'}).count(), 0)
  assert.equal(await recipient.page.getByRole('button', {name:'Delete address book'}).count(), 0)
  await recipient.page.getByRole('button', {name:'New contact', exact:true}).click()
  await recipient.page.getByLabel('Display name', {exact:true}).fill('Shared Browser Card')
  await recipient.page.getByRole('button', {name:'Save contact', exact:true}).click()
  await recipient.page.getByRole('heading', {name:'Shared Browser Card', exact:true}).waitFor()
  console.log('PASS editor created a contact and saw no owner controls')

  // Viewer: the owner lowers the grant; after reload the recipient reads only.
  await dialog.getByRole('button', {name:'Change access'}).click()
  await dialog.getByLabel('Permission').selectOption('view')
  await dialog.getByRole('button', {name:'Save access'}).click()
  await dialog.getByText('Can view contacts', {exact:false}).waitFor()
  await recipient.page.reload()
  await choose(recipient.page, book)
  await recipient.page.getByText('View-only shared book').waitFor()
  assert.equal(await recipient.page.getByRole('button', {name:'New contact', exact:true}).count(), 0)
  await recipient.page.getByRole('button', {name:'Shared Browser Card', exact:true}).click()
  assert.equal(await recipient.page.getByRole('button', {name:'Edit contact', exact:true}).count(), 0)
  console.log('PASS viewer reads without write controls')

  // Unrelated and foreign accounts never see the book.
  for (const who of ['unrelated', 'foreign']) {
    const other = await signIn(who)
    assert.ok(!(await options(other.page)).some(text => text.includes(book)), `${who} sees the shared book`)
    assert.deepEqual(other.failures, [])
    await other.context.close()
  }
  console.log('PASS unrelated and cross-organization accounts do not see the book')

  // Stale selection: the owner removes access while the recipient has the book open.
  await dialog.getByRole('button', {name:'Remove access'}).click()
  await dialog.getByText('No people or groups have been given access yet.').waitFor()
  await recipient.page.getByRole('searchbox', {name:'Search contacts'}).fill('Shared Browser')
  await recipient.page.getByText('That address book is no longer available to you. Showing your personal address book.').waitFor()
  assert.equal(await bookSelect(recipient.page).inputValue(), '')
  assert.ok(!(await options(recipient.page)).some(text => text.includes(book)))
  console.log('PASS revoked selection falls back to the personal book with a notice')

  // Deletion: refused while the book holds a contact, then allowed once it is empty.
  await dialog.getByRole('button', {name:'Close'}).click()
  await manage(owner.page)
  await owner.page.getByRole('button', {name:'Delete address book'}).click()
  const confirm = owner.page.getByRole('dialog', {name:'Delete address book'})
  await confirm.getByRole('button', {name:'Confirm deletion'}).click()
  await confirm.getByText('Move or delete the contacts in this address book before deleting it.').waitFor()
  await confirm.getByRole('button', {name:'Cancel'}).click()
  await owner.page.getByRole('button', {name:'Shared Browser Card', exact:true}).click()
  await owner.page.getByRole('button', {name:'Delete contact', exact:true}).click()
  await owner.page.getByRole('dialog', {name:'Delete contact'}).getByRole('button', {name:'Confirm deletion'}).click()
  await owner.page.getByText('Contact deleted.').waitFor()
  await manage(owner.page)
  await owner.page.getByRole('button', {name:'Delete address book'}).click()
  await confirm.getByRole('button', {name:'Confirm deletion'}).click()
  await owner.page.getByText('Address book deleted.').waitFor()
  assert.ok(!(await options(owner.page)).some(text => text.includes(book)))
  assert.deepEqual(owner.failures, [])
  assert.deepEqual(recipient.failures, [])
  console.log('PASS owner-only deletion refused a non-empty book and deleted the empty book')
} finally {
  await browser.close()
}
