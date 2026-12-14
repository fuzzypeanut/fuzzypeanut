import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readDestination, validApplicationPath, workspaceAddress} from '../src/workspace-route.ts'

test('workspace addresses preserve the application namespace and query', () => {
  const destination = {organization:'org:household', plugin:'org.fuzzypeanut.calendar', path:'/agenda?day=today'}
  const url = new URL(workspaceAddress(destination), 'https://workspace.example')
  assert.equal(url.pathname, '/apps/org%3Ahousehold/org.fuzzypeanut.calendar/agenda')
  assert.deepEqual(readDestination(url), destination)
  const rootQuery = {...destination,path:'/?filter=today'}
  assert.deepEqual(readDestination(new URL(workspaceAddress(rootQuery), url.origin)), rootQuery)
  assert.deepEqual(readDestination({pathname:'/apps/org-home/org.fuzzypeanut.calendar', search:''}), {
    organization:'org-home', plugin:'org.fuzzypeanut.calendar', path:'/'
  })
})

test('application routes reject escaped separators, traversal and other origins', () => {
  for (const path of ['//example.org','https://example.org','/one/../two','/%2e%2e/two',
    '/one%2ftwo','/one#two','/one\\two','/one?x=a\nb']) {
    assert.equal(validApplicationPath(path), false, path)
  }
  assert.equal(validApplicationPath('/?filter=two%20words'),true)
  assert.equal(readDestination({pathname:'/apps/org%2Felse/org.fuzzypeanut.calendar', search:''}),undefined)
  assert.equal(readDestination({pathname:'/api/v1/plugins/org.fuzzypeanut.calendar', search:''}),undefined)
})
