import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {checkAuthorization} from '../src/authorization.ts'
import {ApiError, request} from '../src/index.ts'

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
const decision = await checkAuthorization(workload('fixture-proof'), fixture.request)
assert.equal(decision.decision, 'allow')
assert.equal(decision.policyRevision, 7)
assert.equal((await checkAuthorization(workload('fixture-proof'),
  {...fixture.request,action:'org.example.contacts.denied'})).decision, 'deny')
await assert.rejects(checkAuthorization(workload('fixture-proof'),
  {...fixture.request,action:'org.example.contacts.malformed'}), TypeError)
await assert.rejects(checkAuthorization(workload('invalid-proof'), fixture.request), error =>
  error instanceof ApiError && error.status === 403 && error.requestId === 'fixture-request')
console.log('PASS generated TypeScript workload authorization, malformed decision and denied proof')
