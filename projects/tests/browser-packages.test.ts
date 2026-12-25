import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { Header } from 'tar'
import { build } from 'esbuild'
import { BrowserPackages } from '../browser-packages.ts'
import { ArchiveCache, readLock, makeLock, type Pin } from '../npm-lock.ts'
import { declaredPackages } from '../../server/agent/browser-dependencies.ts'
import { checkImports } from '../../server/execution/candidate.ts'

type Sample = {
  version?: string
  manifest?: Record<string, unknown>
  files?: Record<string, string>
  corrupt?: boolean
  redirect?: boolean
}

/** Create registry-shaped tarballs entirely in memory. No fixture lifecycle script is executed. */
function sample(name: string, options: Sample) {
  const version = options.version ?? '1.0.0'
  const manifest = { name, version, main: 'index.js', ...options.manifest }
  const files = {
    'package.json': JSON.stringify(manifest),
    'index.js': 'export default 42',
    ...options.files,
  }
  const blocks: Buffer[] = []
  for (const [path, text] of Object.entries(files)) {
    const body = Buffer.from(text)
    const header = Buffer.alloc(512)
    new Header({ path: 'package/' + path, type: 'File', size: body.length, mode: 420 }).encode(
      header,
    )
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512))
  }
  const bytes = gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
  const tarball =
    'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz'
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  const dist = {
    tarball: options.redirect ? 'https://example.invalid/private' : tarball,
    integrity: options.corrupt
      ? 'sha512-' + createHash('sha512').update('other').digest('base64')
      : integrity,
  }
  return { tarball, bytes, meta: { name, version, dist } }
}

/** Exercise the actual esbuild plugin with a deterministic registry and a virtual client. */
function harness(
  samples: Record<string, Sample>,
  source = "import answer from 'demo';console.log(answer)",
  dependencies?: Record<string, string>,
  previous: readonly Pin[] = [],
  cache = new ArchiveCache(),
) {
  const requests: string[] = []
  const routes = new Map<string, () => Response>()
  for (const [name, options] of Object.entries(samples)) {
    const { tarball, bytes, meta } = sample(name, options)
    const base = 'https://registry.npmjs.org/' + name.replace('/', '%2f')
    routes.set(base + '/latest', () => Response.json(meta))
    routes.set(base + '/1.0.0', () => Response.json(meta))
    routes.set(base + '/1.0.1', () => Response.json(meta))
    routes.set(base + '/' + meta.version, () => Response.json(meta))
    routes.set(base, () => Response.json({ versions: { [meta.version]: meta } }))
    routes.set(tarball, () => new Response(bytes))
  }
  const packages = new BrowserPackages(
    false,
    async (url, init) => {
      requests.push(String(url))
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.credentials, 'omit')
      assert.ok(init?.signal)
      const route = routes.get(String(url))
      assert.ok(route, String(url))
      return route()
    },
    undefined,
    dependencies && JSON.stringify({ dependencies }),
    previous,
    cache.pick(previous),
  )
  const run = async () =>
    (
      await build({
        entryPoints: ['entry'],
        write: false,
        platform: 'browser',
        bundle: true,
        logLevel: 'silent',
        plugins: [
          packages.plugin(),
          {
            name: 'fixture',
            setup(ctx) {
              ctx.onResolve({ filter: /^entry$/ }, () => ({
                namespace: 'draft',
                path: 'client/main.js',
              }))
              ctx.onLoad({ namespace: 'draft', filter: /.*/ }, () => ({ contents: source }))
            },
          },
        ],
      })
    ).outputFiles[0]!.text
  return { requests, run, packages }
}

test('M3-06 • explicit and inferred dependencies coexist and unused declarations do not fetch', async () => {
  const h = harness({ demo: {}, other: {} }, "import 'demo';import 'other'", {
    demo: '1.0.0',
    unused: '^1.2.3',
  })
  await h.run()
  assert.deepEqual(await h.packages.versions(), { demo: '1.0.0', other: '1.0.0' })
  assert.ok(h.requests.includes('https://registry.npmjs.org/demo/1.0.0'))
  assert.ok(h.requests.includes('https://registry.npmjs.org/other/latest'))
  assert.equal(h.requests.length, 4)
  for (const version of ['^1.0.0', '~1.0.0']) {
    const range = harness({ demo: {} }, undefined, { demo: version })
    await range.run()
    assert.deepEqual(await range.packages.versions(), { demo: '1.0.0' })
  }
})

test('M3-06 • registry version mismatch and conflicting transitive ranges never downgrade a pin', async () => {
  for (const version of ['1.0.1', '^2.0.0']) {
    const mismatch = harness({ demo: {} }, undefined, { demo: version })
    await assert.rejects(mismatch.run(), /NPM_VERSION/)
    assert.equal(mismatch.requests.length, 1)
  }
  const conflict = harness(
    {
      demo: {
        manifest: { dependencies: { leaf: '^2.0.0' } },
        files: { 'index.js': "import 'leaf';export default 1" },
      },
      leaf: {},
    },
    undefined,
    { leaf: '1.0.0' },
  )
  await assert.rejects(conflict.run(), /NPM_CONFLICT/)
  assert.equal(conflict.packages.failedPackage, 'leaf')
})

test('M3-06 • manifest accepts only bounded, unambiguous registry constraints', () => {
  for (const invalid of [
    '{"dependencies":{"foo":"1.0.0","foo":"2.0.0"}}',
    '{"dependencies":{},"scripts":{"install":"denied"}}',
    '{"name":"demo"}',
    '{"dependencies":{"node:fs":"1.0.0"}}',
    '{"dependencies":{"react":"19.0.0"}}',
    '{"dependencies":{"@atom/private":"1.0.0"}}',
    '{"dependencies":{}}' + ' '.repeat(4096),
    JSON.stringify({
      dependencies: Object.fromEntries(
        Array.from({ length: 9 }, (_, i) => ['sample' + i, '1.0.0']),
      ),
    }),
    ...[
      'file:../private',
      'npm:other',
      'git+ssh://example.invalid/foo',
      'https://example.invalid/foo',
      'latest',
      '*',
      'v1.2.3',
      '^1.0',
      '1.0.0-beta.1',
    ].map((version) => JSON.stringify({ dependencies: { foo: version } })),
  ])
    assert.throws(() => declaredPackages(invalid), /IMPORT_DENIED/)
})

test('M3-05 • static imports stay in the client of frontend-only projects', () => {
  for (const mode of ['react', 'js', 'full'] as const) {
    const check = (spec: string, path = 'client/main.js') =>
      checkImports({ path, source: 'import ' + JSON.stringify(spec) }, new Set(), mode)
    for (const name of [
      'node:fs',
      'fs',
      'https://example.invalid/pkg',
      'demo/file',
      'file:demo',
      '@atom/private',
      'pkg@1',
      'git+ssh://example.invalid/demo',
    ])
      assert.throws(() => check(name), /IMPORT_DENIED/)
    assert.throws(() => check('demo', 'shared/types.ts'), /IMPORT_DENIED/)
    if (mode === 'full') assert.throws(() => check('demo'), /IMPORT_DENIED/)
    else check('demo')
  }
})

test('M3-05 • resolve relative modules and scoped transitive dependencies once without running them', async () => {
  const h = harness({
    demo: {
      manifest: { dependencies: { '@demo/leaf': '^1.0.0' }, scripts: { postinstall: 'exit 1' } },
      files: {
        'index.js': "export {default} from './nested'; import '@demo/leaf'",
        'nested.js':
          "import value from '@demo/leaf'; throw Error('browser only'); export default value",
      },
    },
    '@demo/leaf': {},
  })
  const js = await h.run()
  assert.match(js, /browser only/)
  assert.match(js, /42/)
  assert.equal(h.requests.length, 4)
})

test('M3-05 • fail closed on invalid origin, integrity, archive, import and version', async () => {
  for (const [options, code] of [
    [{ redirect: true }, 'NPM_SOURCE'],
    [{ corrupt: true }, 'NPM_INTEGRITY'],
    [{ files: { '../private.js': 'ignored' } }, 'NPM_ARCHIVE'],
    [{ manifest: { name: 'wrong' } }, 'NPM_INTEGRITY'],
    [{ manifest: { main: '../../private.js' } }, 'NPM_ENTRY'],
    [{ files: { 'index.js': "import 'node:fs'" } }, 'NPM_IMPORT'],
    [{ files: { 'index.js': "import 'missing'" } }, 'NPM_IMPORT'],
    [{ files: { 'index.js': "import('./module.js')" } }, 'NPM_IMPORT'],
    [
      { manifest: { dependencies: { leaf: 'file:../x' } }, files: { 'index.js': "import 'leaf'" } },
      'NPM_VERSION',
    ],
    [{ files: { 'index.js': 'x'.repeat(4 * 1024 * 1024 + 1) } }, 'NPM_LIMIT'],
  ] as const) {
    const h = harness({ demo: options })
    await assert.rejects(h.run())
    assert.equal(h.packages.failure, code, JSON.stringify(Object.keys(options)))
    assert.equal(h.requests.length, 'redirect' in options ? 1 : 2)
  }
})

test('M3-07 • compatible locks reuse direct and transitive packages with no metadata lookup', async () => {
  const samples = {
    demo: {
      manifest: { dependencies: { leaf: '^1.0.0' } },
      files: { 'index.js': "export {default} from 'leaf'" },
    },
    leaf: {},
  }
  const first = harness(samples, undefined, { demo: '^1.0.0' })
  const js = await first.run()
  const pins = await first.packages.pins()
  assert.deepEqual(
    pins.map((p) => [p.name, p.requested]),
    [
      ['demo', '^1.0.0'],
      ['leaf', null],
    ],
  )
  const cache = new ArchiveCache()
  cache.remember(pins, first.packages.fresh)
  const hot = harness({}, undefined, { demo: '^1.0.0' }, pins, cache)
  assert.equal(await hot.run(), js)
  assert.deepEqual(hot.requests, [])
  const cold = harness(samples, undefined, { demo: '^1.0.0' }, pins)
  assert.equal(await cold.run(), js)
  assert.deepEqual(cold.requests, [
    'https://registry.npmjs.org/demo/-/demo-1.0.0.tgz',
    'https://registry.npmjs.org/leaf/-/leaf-1.0.0.tgz',
  ])
  const removed = harness({}, 'console.log(1)', undefined, pins, cache)
  await removed.run()
  assert.deepEqual(await removed.packages.pins(), [])
  assert.deepEqual(removed.requests, [])
})

test('M3-07 • latest drift, deliberate upgrade, and same-version substitution', async () => {
  const first = harness({ demo: {} })
  await first.run()
  const pins = await first.packages.pins()
  const cache = new ArchiveCache()
  cache.remember(pins, first.packages.fresh)
  const changed = { demo: { version: '1.1.0', files: { 'index.js': 'export default 43' } } }
  const stable = harness(changed, undefined, undefined, pins, cache)
  assert.match(await stable.run(), /42/)
  assert.deepEqual(stable.requests, [])
  const upgrade = harness(changed, undefined, { demo: '^1.0.0' }, pins, cache)
  assert.match(await upgrade.run(), /43/)
  assert.deepEqual(await upgrade.packages.versions(), { demo: '1.1.0' })
  const unavailable = harness(changed, undefined, undefined, pins)
  await assert.rejects(unavailable.run(), /NPM_SOURCE/)
  assert.deepEqual(unavailable.requests, ['https://registry.npmjs.org/demo/-/demo-1.0.0.tgz'])
  const replaced = { demo: { files: { 'index.js': 'export default 99' } } }
  for (const declaration of [undefined, { demo: '1.0.0' }]) {
    const h = harness(replaced, undefined, declaration, pins)
    await assert.rejects(h.run(), /NPM_INTEGRITY/)
  }
})

test('M3-07 • discard damaged archives, bound cache size and retain recently used entries', async () => {
  const a = harness({ demo: {}, two: {}, three: {} }, "import 'demo';import 'two';import 'three'")
  await a.run()
  const pins = await a.packages.pins()
  const cache = new ArchiveCache(1024 * 1024, 2)
  cache.remember(pins.slice(0, 2), a.packages.fresh)
  cache.pick([pins[0]!])
  cache.remember([pins[2]!], a.packages.fresh)
  assert.deepEqual([...cache.pick(pins).keys()], [pins[0]!.integrity, pins[2]!.integrity])
  const small = new ArchiveCache(1)
  small.remember(pins, a.packages.fresh)
  assert.equal(small.pick(pins).size, 0)
  const damaged = cache.pick([pins[0]!]).get(pins[0]!.integrity)!
  damaged.fill(0)
  assert.notDeepEqual(damaged, a.packages.fresh.get(pins[0]!.integrity))
  const h = harness({ demo: {} }, undefined, undefined, pins, cache)
  assert.match(await h.run(), /42/)
  assert.equal(cache.pick([pins[0]!]).size, 0)
  assert.deepEqual(h.requests, ['https://registry.npmjs.org/demo/-/demo-1.0.0.tgz'])
})

test('M3-07 • canonical build identities isolate equal sources with different package graphs', async () => {
  const h = harness({ demo: {}, other: {} }, "import 'demo';import 'other'")
  await h.run()
  const pins = await h.packages.pins()
  const hash = 'a'.repeat(64)
  const lock = makeLock(hash, pins)
  assert.deepEqual(readLock(hash, { ...lock, entries: pins.slice().reverse() }), lock)
  assert.equal(readLock(hash, undefined), undefined)
  assert.notEqual(lock.buildHash, makeLock(hash, pins.slice(1)).buildHash)
  assert.throws(() => readLock('b'.repeat(64), lock), /NPM_LOCK/)
  for (const entries of [
    [],
    [pins[0], pins[0]],
    [{ ...pins[0], name: 'node:fs' }],
    [{ ...pins[0], version: '2.0.0' }],
    [{ ...pins[0], integrity: 'bad' }],
  ]) {
    assert.throws(() => readLock(hash, { ...lock, entries }), /NPM_LOCK/)
  }
})
