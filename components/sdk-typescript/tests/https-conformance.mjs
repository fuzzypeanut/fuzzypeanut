import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {checkAuthorization, checkDiagnosisGroupAccess, checkSettingsPermission} from '../dist/authorization.js'
import {ApiError, request} from '../dist/index.js'

const fixture = JSON.parse(readFileSync('/work/contracts/shell/sdk-fixtures.json'))
const origin = process.env.FP_SDK_TEST_ORIGIN
const transport = globalThis.fetch
globalThis.fetch = (path, options) => {
  assert.equal(options.headers.has('Authorization'), false)
  assert.equal(options.credentials, 'same-origin')
  return transport(new URL(path,origin), options)
}
const page = await request('/api/v1/fixture/page?cursor=opaque%2Bpage%3D%2F')
assert.deepEqual(page,{items:[fixture.resource],nextCursor:'successor'})
assert.deepEqual(await request('/api/v1/fixture/mutation',{method:'POST',
  headers:{'Idempotency-Key':'sdk-fixture'},body:JSON.stringify(fixture.request)}),{decision:'allow'})
await assert.rejects(request('/api/v1/fixture/deny'),error =>
  error instanceof ApiError && error.status === 403 && error.code === 'ACCESS_DENIED' && error.requestId === 'fixture-request')
await assert.rejects(request('/api/v1/fixture/redirect'),TypeError)
console.log('PASS TypeScript HTTPS cursor, mutation, idempotency, error envelope and redirect denial')

const workload = proof => async (path, options) => {
  const result = await transport(new URL(path, origin), {
    ...options, redirect:'error',
    headers:{'Authorization':`Bearer ${proof}`, 'Content-Type':'application/json'}
  })
  const body = await result.json()
  if (!result.ok) throw new ApiError(result.status,body.code,body.requestId)
  return body
}
const settings = {check: fixture.request, permission: 'server'}
assert.equal((await checkSettingsPermission(workload('fixture-proof'), settings)).decision, 'deny')
await assert.rejects(checkSettingsPermission(workload('fixture-proof'), {...settings, permission: 'organization'}), TypeError)
const diagnosis = {...settings, permission: 'diagnose', memberId: 'ad15e5ce-660e-46d2-904b-2cc520acbde3'}
assert.equal((await checkSettingsPermission(workload('fixture-proof'), diagnosis)).decision, 'allow')
const groupGrant = {check: diagnosis.check, memberId: diagnosis.memberId, groupIds: ['family', 'guests']}
const access = await checkDiagnosisGroupAccess(workload('fixture-proof'), groupGrant)
assert.deepEqual([access.decision, access.policyRevision], ['allow', 8])
console.log('PASS TypeScript settings permissions, diagnostic target and invalid revision')
const decision = await checkAuthorization(workload('fixture-proof'), fixture.request)
assert.equal(decision.decision, 'allow')
assert.equal(decision.policyRevision, 7)
assert.equal((await checkAuthorization(workload('fixture-proof'),
  {...fixture.request,action:'org.fuzzypeanut.contacts.denied'})).decision, 'deny')
await assert.rejects(checkAuthorization(workload('fixture-proof'),
  {...fixture.request,action:'org.fuzzypeanut.contacts.malformed'}), TypeError)
await assert.rejects(checkAuthorization(workload('invalid-proof'), fixture.request), error =>
  error instanceof ApiError && error.status === 403 && error.requestId === 'fixture-request')
console.log('PASS generated TypeScript workload authorization, malformed decision and denied proof')

const {pages, shell} = await import('../dist/index.js')
globalThis.fetch = (path, options) => transport(new URL(path, origin), options)
for (const item of fixture.errorCases) {
  await assert.rejects(request(`/api/v1/fixture/error/${item.name}`, {method: item.method,
    body: item.method === 'GET' ? undefined : '{}'}), error =>
    error instanceof ApiError && error.status === item.expected.status && (error.code ?? null) === item.expected.code &&
    (error.requestId ?? null) === item.expected.requestId, item.name)
}
console.log(`PASS TypeScript HTTPS error envelope parity (${fixture.errorCases.length} cases)`)
const ids = []
for await (const item of pages(cursor => request('/api/v1/plugins/org.fuzzypeanut.documents/resources?' +
  new URLSearchParams({...(cursor === undefined ? {} : {after: cursor}), limit: '2'})))) ids.push(item.reference.id)
assert.deepEqual(ids, fixture.cursorCases[0].ids)
const {key, replayConflict} = fixture.idempotencyCases
const account = {accountId: '00000000-0000-4000-8000-000000000002'}
assert.deepEqual(await shell.createManagedAccount({idempotencyKey: key, body: {displayName: 'Fixture'}}), account)
assert.deepEqual(await shell.createManagedAccount({idempotencyKey: key, body: {displayName: 'Fixture'}}), account)
await assert.rejects(shell.createManagedAccount({idempotencyKey: key, body: {displayName: 'Other'}}), error =>
  error instanceof ApiError && error.status === replayConflict.expected.status &&
  error.code === replayConflict.expected.code && error.requestId === replayConflict.expected.requestId)
console.log('PASS TypeScript HTTPS cursor pages and generated idempotent operation replay')
