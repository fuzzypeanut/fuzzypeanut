// Shell unit tests for contextual actions (PRD 0042 CA-5, CA-8): node --test, no browser.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {actionsFor, prepareDispatch, providersFor} from '../src/contextual-actions.ts'

const point = 'org.fuzzypeanut.contacts.contact-actions'
const host = 'org.fuzzypeanut.contacts'
const action = (provider, id, order, context = ['email', 'displayName']) =>
  ({id: `${provider}/${id}`, host, point, pointVersion: '1.0.0', provider, label: id, order, handler: id, context})
const catalog = {
  actions: [
    action('org.fuzzypeanut.mail', 'compose-email', 100, ['email']),
    action('org.fuzzypeanut.calendar', 'create-meeting', 100),
    action('org.fuzzypeanut.files', 'share', -5, []),
    {...action('org.fuzzypeanut.calendar', 'other-point', 1), point: 'org.fuzzypeanut.contacts.group-actions'},
    {...action('org.fuzzypeanut.contacts', 'self', 1)},
  ],
  points: {[point]: {fields: {id: {maxLength: 36, format: 'uuid'}, email: {maxLength: 254, format: 'email'},
    displayName: {maxLength: 200}}}},
}
const contact = {id: '6f1c2b9e-0c55-4e0e-9a5e-2f0b8d6c4a11', email: 'ada@example.test', displayName: 'Ada Lovelace'}

test('provider snapshots include each authorized contributor once and only for the host and point', () => {
  const repeated = {...catalog, actions: [...catalog.actions, action('org.fuzzypeanut.mail', 'reply', 500)]}
  const ids = providersFor(repeated, host, point)
  assert.deepEqual(ids, ['org.fuzzypeanut.files', 'org.fuzzypeanut.calendar', 'org.fuzzypeanut.mail'])
  assert.ok(Object.isFrozen(ids))
  assert.deepEqual(providersFor(catalog, 'org.fuzzypeanut.calendar', point), [])
  assert.deepEqual(providersFor({...catalog, points: {}}, host, point), [])
  assert.deepEqual(providersFor({...catalog, actions: []}, host, point), [])
})

test('a host sees only its own point, ordered by order and then by ID, and never its own contributions', () => {
  assert.deepEqual(actionsFor(catalog, host, point).map(item => item.id),
    ['org.fuzzypeanut.files/share', 'org.fuzzypeanut.calendar/create-meeting', 'org.fuzzypeanut.mail/compose-email'])
  assert.deepEqual(actionsFor(catalog, 'org.fuzzypeanut.calendar', point), [])
  // A point whose constraints were not served shows nothing.
  assert.deepEqual(actionsFor({...catalog, points: {}}, host, point), [])
  assert.deepEqual(actionsFor({actions: [], points: catalog.points}, host, point), [])
})

test('the provider receives exactly its declared fields (CA-5)', () => {
  const extra = {...contact, telephone: '+1 555 0100', notes: 'private'}
  assert.deepEqual(prepareDispatch(catalog, host, point, 'org.fuzzypeanut.calendar/create-meeting', extra),
    {provider: 'org.fuzzypeanut.calendar', handler: 'create-meeting', values: {email: 'ada@example.test', displayName: 'Ada Lovelace'}})
  assert.deepEqual(prepareDispatch(catalog, host, point, 'org.fuzzypeanut.mail/compose-email', extra).values,
    {email: 'ada@example.test'})
  // A contribution without context receives no values; a field the host leaves out is not invented.
  assert.deepEqual(prepareDispatch(catalog, host, point, 'org.fuzzypeanut.files/share', extra).values, {})
  assert.deepEqual(prepareDispatch(catalog, host, point, 'org.fuzzypeanut.calendar/create-meeting',
    {displayName: 'No address'}).values, {displayName: 'No address'})
  assert.ok(Object.isFrozen(prepareDispatch(catalog, host, point, 'org.fuzzypeanut.mail/compose-email', contact).values))
})

test('an oversized or malformed value refuses the whole action (CA-5)', () => {
  const dispatch = values => prepareDispatch(catalog, host, point, 'org.fuzzypeanut.calendar/create-meeting', values)
  for (const values of [
    {...contact, displayName: 'x'.repeat(201)},
    {...contact, email: 'not an address'},
    {...contact, email: 'a'.repeat(250) + '@b.cd'},
    {...contact, email: 42},
    {...contact, displayName: 'line\nbreak'},
    {...contact, displayName: {toString: () => 'object'}},
    null, 'ada@example.test', [contact.email],
  ]) assert.equal(dispatch(values), 'invalid', JSON.stringify(values))
  const uuidPoint = {...catalog, actions: [action('org.fuzzypeanut.files', 'open', 1, ['id'])]}
  assert.equal(prepareDispatch(uuidPoint, host, point, 'org.fuzzypeanut.files/open', {id: 'not-a-uuid'}), 'invalid')
  assert.equal(prepareDispatch(uuidPoint, host, point, 'org.fuzzypeanut.files/open', contact).values.id, contact.id)
  // A context field the point contract does not declare refuses the action.
  const unknown = {...catalog, actions: [action('org.fuzzypeanut.files', 'open', 1, ['telephone'])]}
  assert.equal(prepareDispatch(unknown, host, point, 'org.fuzzypeanut.files/open', {telephone: '1'}), 'invalid')
})

test('hosts cannot name a destination (CA-8)', () => {
  const dispatch = (id, from = host, at = point) => prepareDispatch(catalog, from, at, id, contact)
  for (const id of ['org.fuzzypeanut.files', '/apps/household/org.fuzzypeanut.files/', 'https://example.invalid/',
    'org.fuzzypeanut.calendar/other-point', 'org.fuzzypeanut.contacts/self', 'org.unknown.app/create-meeting',
    '../org.fuzzypeanut.calendar/create-meeting', '']) assert.equal(dispatch(id), 'unavailable', id)
  // Another host or another point cannot use this point's actions, and a withdrawn action is gone.
  assert.equal(dispatch('org.fuzzypeanut.calendar/create-meeting', 'org.fuzzypeanut.mail'), 'unavailable')
  assert.equal(dispatch('org.fuzzypeanut.calendar/create-meeting', host, 'org.fuzzypeanut.contacts.group-actions'), 'unavailable')
  assert.equal(prepareDispatch({...catalog, actions: []}, host, point, 'org.fuzzypeanut.calendar/create-meeting', contact),
    'unavailable')
  // A served action whose provider or handler is not a plugin ID or a key is never dispatched.
  const odd = {...catalog, actions: [{...action('org.fuzzypeanut.calendar', 'create-meeting', 1), provider: '../x'},
    {...action('org.fuzzypeanut.mail', 'compose-email', 1), handler: 'https://example.invalid'}]}
  assert.equal(prepareDispatch(odd, host, point, 'org.fuzzypeanut.calendar/create-meeting', contact), 'unavailable')
  assert.equal(prepareDispatch(odd, host, point, 'org.fuzzypeanut.mail/compose-email', contact), 'unavailable')
})
