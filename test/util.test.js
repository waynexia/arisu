import test from 'node:test'
import assert from 'node:assert/strict'
import { deepMerge, splitText, clampInt } from '../lib/util.js'
import { parseProxyUrl } from '../lib/telegram.js'

test('splitText keeps short text intact and splits long text under limit', () => {
  assert.deepEqual(splitText('hello', 100), ['hello'])
  const text = `${'a'.repeat(900)}\n\n${'b'.repeat(900)}`
  const chunks = splitText(text, 1000)
  assert.ok(chunks.length >= 2)
  for (const chunk of chunks) assert.ok(chunk.length <= 1000)
  assert.equal(chunks.join('').replace(/\n+/g, ''), text.replace(/\n+/g, ''))
})

test('deepMerge merges nested objects and replaces arrays', () => {
  const base = { a: 1, nested: { x: 1, y: 2 }, list: [1, 2] }
  const merged = deepMerge(base, { nested: { y: 3 }, list: [9] })
  assert.deepEqual(merged, { a: 1, nested: { x: 1, y: 3 }, list: [9] })
  assert.deepEqual(base, { a: 1, nested: { x: 1, y: 2 }, list: [1, 2] })
})

test('parseProxyUrl and clampInt', () => {
  assert.deepEqual(parseProxyUrl('http://127.0.0.1:7890'), { hostname: '127.0.0.1', port: 7890 })
  assert.deepEqual(parseProxyUrl('127.0.0.1:7890'), { hostname: '127.0.0.1', port: 7890 })
  assert.equal(parseProxyUrl(''), undefined)
  assert.equal(clampInt('10', 5, 1, 20), 5)
  assert.equal(clampInt(30, 5, 1, 20), 20)
})
