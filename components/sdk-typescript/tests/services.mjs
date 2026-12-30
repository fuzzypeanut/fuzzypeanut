// The server side of the TypeScript SDK (PRD 0100).
import assert from 'node:assert/strict'
import {createHash, generateKeyPairSync, sign, verify} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

const {Services, ServiceError, commandDigest, contentDigest, retryPause} = await import('../dist/services.js')
const GRANT = '6f1c2b9e-0c55-4e0e-9a5e-2f0b8d6c4a11', CALL = '0b9f5a52-7a0e-4a53-8d0c-3e1f4f6a9c21', MEMBER = '33333333-3333-4333-8333-333333333333'
const TOKEN = 'a'.repeat(43), SERVICES = 'https://gateway-services:8445', AUTHORIZATION = 'https://authorization:8443'
const {privateKey, publicKey} = generateKeyPairSync('ed25519')
const bytes = value => new TextEncoder().encode(value)
const digest = value => createHash('sha256').update(value).digest('base64url')
const claims = proof => JSON.parse(Buffer.from(proof.split('.')[1], 'base64url'))

/** A client whose platform is `answer`, and the requests that it sent. */
function client(answer, servicesOrigin = SERVICES) {
  const sent = []
  const services = new Services({workloadIdentity: 'fp.workload.x', authorizationOrigin: AUTHORIZATION, servicesOrigin,
    sign: message => sign(null, message, privateKey),
    fetch: async (url, init) => { sent.push({url, ...init}); return answer(sent.at(-1)) }})
  return {services, sent}
}
const platform = (status, value) => Response.json(value, {status, headers: {'X-FP-Service-Result': 'platform'}})
const provider = (status, body, headers = {}) => new Response(body, {status, headers: {'X-FP-Service-Result': 'provider', ...headers}})
const fails = (promise, kind, code) => assert.rejects(promise, error => {
  assert.ok(error instanceof ServiceError, String(error))
  assert.deepEqual([error.kind, error.code], [kind, code])
  return true
})
const verification = (fields = {}) => ({callId: CALL, depth: 1, organizationId: 'one', callerPluginId: 'org.example.mail', interface: 'fp.mail.receiver',
  major: 1, grant: {grantId: GRANT, revision: 2, destinationId: 'queue-1', direction: 'call'}, ...fields})

test('the digest of a call matches the shared vectors', async () => {
  const {cases} = JSON.parse(readFileSync(new URL('../../../contracts/fixtures/service-call-vectors.json', import.meta.url)))
  for (const item of cases) {
    const body = await contentDigest(bytes(item.body))
    assert.equal(await commandDigest(item.method, item.target, body, item.delegation ?? undefined, item.parentCall ?? undefined), item.commandDigest, item.id)
  }
})

test('a call is signed over exactly what is sent, and names the call that is being handled', async () => {
  const {services, sent} = client(() => provider(201, '{"id":1}', {'Content-Type': 'application/json', 'Retry-After': '7'}))
  const answer = await services.call(GRANT, {method: 'POST', operation: '/deliveries?x=1', body: bytes('{}'), contentType: 'application/json', idempotencyKey: 'k'})
  assert.deepEqual([answer.status, answer.contentType, answer.retryAfter, new TextDecoder().decode(answer.body)], [201, 'application/json', '7', '{"id":1}'])
  const [request] = sent, target = `/internal/v1/services/grants/${GRANT}/deliveries?x=1`
  assert.equal(request.url, SERVICES + target)
  assert.deepEqual([request.redirect, request.headers['X-FP-Content-Digest'], request.headers['X-FP-Parent-Call']], ['error', digest('{}'), undefined])
  const proof = request.headers.Authorization.slice(7), [head, body, signature] = proof.split('.')
  assert.ok(verify(null, bytes(head + '.' + body), publicKey, Buffer.from(signature, 'base64url')))
  const {iat, nbf, exp, jti, ...rest} = claims(proof)
  assert.deepEqual(rest, {iss: 'fp.workload.x', sub: 'fp.workload.x', aud: 'fp.authorization', scope: 'authorization:service-call',
    command_digest: await commandDigest('POST', target, digest('{}'))})
  assert.deepEqual([nbf, exp - iat, jti.length], [iat, 5, 36])

  await services.handling({callId: CALL}).callForMember('a.b.c', 'org.example.tracker', 'fp.mail.receiver', 1, {method: 'GET', operation: '/destinations'})
  const member = sent[1]
  assert.equal(member.url, SERVICES + '/internal/v1/services/member/org.example.tracker/fp.mail.receiver/v1/destinations')
  assert.deepEqual([member.headers['X-FP-Delegation'], member.headers['X-FP-Parent-Call'], member.body], ['a.b.c', CALL, undefined])
  assert.equal(claims(member.headers.Authorization.slice(7)).command_digest,
    await commandDigest('GET', new URL(member.url).pathname, digest(''), 'a.b.c', CALL))
  assert.notEqual(claims(member.headers.Authorization.slice(7)).jti, jti)
  await services.call(GRANT, {method: 'GET', operation: '/x'})
  assert.equal(sent[2].headers['X-FP-Parent-Call'], undefined, 'the parent belongs to the client that handles the call')
})

test('nothing is sent for a request that the platform would not accept', async () => {
  const {services, sent} = client(() => provider(200, ''))
  for (const operation of ['deliveries', '/a/../b', '/a//b', '/a/', '/a%2fb', '/a#b', '/a b', '/a\\b', '/ä', '/a?', '//host/a', '/a?b=\n']) {
    await assert.rejects(services.call(GRANT, {method: 'GET', operation}), TypeError, operation)
  }
  for (const wrong of [{method: 'HEAD'}, {method: 'GET', body: bytes('x')}, {method: 'POST', body: new Uint8Array(4 * 1024 * 1024 + 1)}, {method: 'GET', accept: 'a\r\nb: c'}]) {
    await assert.rejects(services.call(GRANT, {operation: '/a', ...wrong}), TypeError)
  }
  await assert.rejects(services.call('x', {method: 'GET', operation: '/a'}), TypeError)
  await assert.rejects(services.callForMember('', 'a', 'b', 1, {method: 'GET', operation: '/a'}), TypeError)
  assert.throws(() => client(() => {}, 'http://gateway'), TypeError)
  await fails(new Services({workloadIdentity: 'x', authorizationOrigin: AUTHORIZATION, sign: () => bytes(''), fetch: () => assert.fail()})
    .call(GRANT, {method: 'GET', operation: '/a'}), 'unavailable', 'PROVIDER_UNAVAILABLE')
  assert.equal(sent.length, 0)
})

test('only an answer of the platform in its own form says that nothing happened', async () => {
  const call = answer => client(answer).services.call(GRANT, {method: 'POST', operation: '/a'})
  await assert.rejects(call(() => platform(503, {class: 'retry', code: 'CALL_LIMIT', retryAfterSeconds: 9})),
    {kind: 'retry', code: 'CALL_LIMIT', retryAfter: 9})
  await fails(call(() => platform(403, {class: 'refused', code: 'GRANT_WITHDRAWN'})), 'refused', 'GRANT_WITHDRAWN')
  for (const value of [{class: 'other', code: 'X'}, {class: 'retry', code: 'no code'}, {class: 'retry', code: 'X', retryAfterSeconds: 0}, null, []]) {
    await fails(call(() => platform(503, value)), 'unknown', 'OUTCOME_UNKNOWN')
  }
  await fails(call(() => new Response('<html>', {status: 502})), 'unknown', 'OUTCOME_UNKNOWN')
  await fails(call(() => { throw Object.assign(new TypeError('fetch failed'), {cause: {code: 'ECONNREFUSED'}}) }), 'retry', 'PLATFORM_UNAVAILABLE')
  await fails(call(() => { throw Object.assign(new Error('closed'), {code: 'ECONNRESET'}) }), 'unknown', 'OUTCOME_UNKNOWN')
  await fails(call(() => provider(200, new Uint8Array(4 * 1024 * 1024 + 1))), 'unknown', 'OUTCOME_UNKNOWN')
  assert.equal((await call(() => provider(500, 'x'))).status, 500, 'the provider may answer with any status')
})

test('a call that is received is what Authorization says about it', async () => {
  const verified = (answer, authorization) => {
    const made = client(typeof answer === 'function' ? answer : () => Response.json(answer))
    return {sent: made.sent, call: made.services.verify(TOKEN, 'POST', '/deliveries', bytes('{}'), authorization)}
  }
  const {sent, call} = verified(verification())
  const found = await call
  assert.deepEqual([found.grant.destinationId, found.memberId, found.current], ['queue-1', undefined, true])
  assert.equal(sent[0].url, AUTHORIZATION + '/api/v1/authorization/service-calls/verify')
  assert.deepEqual(JSON.parse(new TextDecoder().decode(sent[0].body)), {token: TOKEN, method: 'POST', operation: '/deliveries', contentDigest: digest('{}')})
  const proof = claims(sent[0].headers.Authorization.slice(7))
  assert.deepEqual([proof.scope, proof.command_digest], ['authorization:service-check', digest(sent[0].body)])

  const delegation = sub => 'Bearer x.' + Buffer.from(JSON.stringify({sub, name: 'ÿ?'})).toString('base64url') + '.y'
  const forMember = verification({grant: undefined, memberId: MEMBER})
  assert.equal((await verified(forMember, delegation(MEMBER)).call).memberId, MEMBER)
  for (const [answer, authorization] of [[forMember, delegation(CALL)], [forMember, null], [verification(), delegation(MEMBER)], [forMember, 'Bearer x'],
    [() => platform(403, {}), null], [() => platform(400, {}), null]]) {
    await fails(verified(answer, authorization).call, 'refused', 'CALL_DENIED')
  }
  for (const answer of [verification({memberId: MEMBER}), verification({grant: undefined}), verification({depth: 4}), verification({major: '1'}),
    verification({callId: 'x'}), [], () => platform(503, {}), () => new Response('x'), () => { throw new Error('closed') }]) {
    await fails(verified(answer, null).call, 'retry', 'PLATFORM_UNAVAILABLE')
  }
  const unused = client(() => assert.fail())
  for (const token of [null, '', 'a'.repeat(42), 'a'.repeat(43) + ', ' + 'a'.repeat(43)]) await fails(unused.services.verify(token, 'POST', '/x', bytes('')), 'refused', 'CALL_DENIED')
  assert.equal(unused.sent.length, 0)
})

test('the state of a grant counts for four seconds from the question', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const state = {grantId: GRANT, state: 'valid', revision: 2, consumer: 'org.example.mail', provider: 'org.example.tracker', interface: 'fp.mail.receiver',
    major: 1, destinationId: 'queue-1', directions: ['call', 'return']}
  const ask = value => client(() => { now += 1000; return Response.json(value) }).services.grantStates([GRANT])
  const states = await ask({applicationActive: true, grants: [state]})
  assert.deepEqual([states.grants[0].target.directions, states.allows(GRANT), states.allows(CALL)], [['call', 'return'], true, false])
  now = 3999
  assert.equal(states.allows(GRANT), true)
  now = 4000
  assert.equal(states.allows(GRANT), false)
  assert.equal((await ask({applicationActive: false, grants: [state]})).allows(GRANT), false)
  assert.equal((await ask({applicationActive: true, grants: [{...state, state: 'paused', reason: 'SET_ASIDE'}]})).allows(GRANT), false)
  assert.equal((await ask({applicationActive: true, grants: [{grantId: GRANT, state: 'unknown', reason: 'GRANT_UNKNOWN'}]})).grants[0].target, undefined)
  for (const value of [{applicationActive: true, grants: []}, {applicationActive: true, grants: [{...state, grantId: CALL}]}, {grants: [state]},
    {applicationActive: true, grants: [{...state, state: 'other'}]}, {applicationActive: true, grants: [{...state, directions: ['return']}]}]) {
    await fails(ask(value), 'retry', 'PLATFORM_UNAVAILABLE')
  }
  // A question changes nothing, so a lost answer can be asked for again.
  await fails(client(() => { throw new Error('closed') }).services.grantStates([GRANT]), 'retry', 'PLATFORM_UNAVAILABLE')
})

test('the pause grows, stays below its limit and respects the platform', () => {
  for (const [attempt, least, most] of [[0, .75, 1.25], [1, .75, 1.25], [4, 6, 10], [50, 225, 375]]) {
    const pause = retryPause(attempt)
    assert.ok(pause >= least && pause <= most, `${attempt}: ${pause}`)
  }
  assert.ok(retryPause(1, new ServiceError('retry', 'CALL_LIMIT', 40)) >= 40)
})
