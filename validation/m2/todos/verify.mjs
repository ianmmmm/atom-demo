import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
const base = new URL(process.argv[2])
assert.equal(base.protocol, 'https:')
assert.match(base.hostname, /^atom-a0p-todos(-[a-z0-9]+)?\.onrender\.com$/)
const stage = process.argv[3] ?? 'full'
/** Isolate credentials in memory. Print only synthetic operation IDs and outcomes. */
function visitor() {
  let cookie = ''
  return async (path, body, expected = 200) => {
    const r = await fetch(new URL('/api/' + path, base), {
      method: 'POST',
      redirect: 'error',
      headers: {
        origin: base.origin,
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    })
    const value = await r.json()
    if (r.headers.has('set-cookie')) {
      const raw = r.headers.get('set-cookie')
      for (const flag of ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/'])
        assert(raw.includes(flag))
      cookie = raw.split(';')[0]
    }
    if (expected)
      assert.equal(
        r.status,
        expected,
        path + ' ' + r.status + ' ' + (value.error ?? ''),
      )
    return { status: r.status, value }
  }
}
const call = visitor(),
  other = visitor()
const health = async () => {
  const r = await fetch(new URL('/healthz', base), {
    redirect: 'error',
    signal: AbortSignal.timeout(90000),
  })
  assert.equal(r.status, 200)
  return r.json()
}
const h = await health()
assert.equal(h.sample, 'todos-v1')
assert.equal(h.poolCheck, 'passed')
console.log('P6', h)
const first = (await call('open', { mode: 'current' })).value
const project = first.project
const read = async (mode = 'current') =>
  (await call('open', { project, mode })).value
const write = (p, w, expected = 200, who = call) =>
  who('write', { project, preview: p.preview, write: w }, expected)
const add = (revision, title = '午后散步') => ({
  revision,
  id: randomUUID(),
  action: { kind: 'add', title },
})
const op = (revision, kind, id) => ({
  revision,
  id: randomUUID(),
  action: { kind, id },
})
const a = add(0),
  b = add(1)
await write(first, a)
await write(first, b)
await write(first, op(2, 'toggle', a.id))
await write(first, op(3, 'delete', b.id))
const saved = await read()
assert.deepEqual(saved.state, {
  revision: 4,
  items: [{ id: a.id, title: a.action.title, claimed: false, done: true }],
})
console.log('P1', a.id, '200 x4', '0 -> 4', saved.state)
if (stage === 'restart') {
  console.log('Awaiting the same service with a new boot ID')
  const until = Date.now() + 210000
  let restarted = false
  while (Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 6000))
    let current
    try {
      current = await health()
    } catch {
      continue
    }
    if (current.boot === h.boot) continue
    const opened = await read()
    assert.equal(opened.project, project)
    assert.deepEqual(opened.state, saved.state)
    console.log('P2', h.boot, current.boot, '200', opened.state)
    restarted = true
    break
  }
  assert(restarted, 'No observed process replacement')
} else {
  const tab2 = await read(),
    c = op(4, 'claim', a.id),
    d = op(4, 'claim', a.id)
  const results = await Promise.all([write(saved, c, 0), write(tab2, d, 0)])
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409])
  const claimed = await read()
  assert.equal(claimed.state.revision, 5)
  assert(claimed.state.items[0].claimed)
  console.log(
    'P3',
    c.id,
    d.id,
    results.map((r) => r.status),
    '4 -> 5',
  )
  const lost = add(5, '确认行程')
  await write(claimed, lost)
  const replay = await write(claimed, lost)
  assert.deepEqual(replay.value, { id: lost.id, revision: 6 })
  assert.equal(
    (
      await write(
        claimed,
        { ...lost, action: { kind: 'add', title: '另一件任务' } },
        409,
      )
    ).value.error,
    'REUSED',
  )
  const after = await read()
  assert.equal(after.state.revision, 6)
  assert.equal(after.state.items.length, 2)
  console.log('P4', lost.id, '200 200 409', '5 -> 6', after.state)
  const outsider = (await other('open', {})).value
  await other('open', { project }, 403)
  const del = op(6, 'delete', lost.id)
  await write(after, del, 403, other)
  await write(outsider, del, 403, other)
  for (const mode of ['trial', 'history'])
    await write(await read(mode), del, 403)
  await call('close', { preview: after.preview })
  await write(after, del, 410)
  assert.deepEqual((await read()).state, after.state)
  console.log('P5', del.id, '403 x5, 410', '6 -> 6')
}
