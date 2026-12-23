import type { AgentConfig } from './agent/service.ts'
import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey } from 'node:crypto'
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGateway } from './gateway.ts'
import type { Sample } from '../shared/contracts.ts'

/** Mint process-only TLS credentials. Never install a root certificate or persist the key. */
async function identity() {
  const dir = await mkdtemp(join(tmpdir(), 'atom-tls-'))
  const file = join(dir, 'key.pem')
  try {
    const cert = execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=desk.localhost',
        '-addext',
        'subjectAltName=DNS:desk.localhost,DNS:*.preview.localhost,DNS:sink.localhost',
        '-keyout',
        file,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const key = await readFile(file)
    const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' })
    return { cert, key, pin: createHash('sha256').update(publicKey).digest('base64') }
  } finally {
    await unlink(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    await rmdir(dir)
  }
}

/** Scope temporary trust and loopback DNS to the isolated Chromium child process. */
export function browserArgs(pin: string): string[] {
  return [
    '--no-proxy-server',
    '--disable-background-networking',
    '--ignore-certificate-errors-spki-list=' + pin,
    '--host-resolver-rules=MAP desk.localhost 127.0.0.1, MAP *.preview.localhost 127.0.0.1, MAP sink.localhost 127.0.0.1, MAP * ~NOTFOUND',
  ]
}

/** Start the local-only HTTPS gateway. Fixtures can only be supplied by the test process. */
export async function start(
  port: number,
  fixtures?: Sample[],
  agent?: AgentConfig,
  hosted = false,
) {
  const { cert, key, pin } = await identity()
  const app = await createGateway(port, { cert, key }, fixtures, agent, hosted)
  await app.listen({ port, host: '127.0.0.1' })
  const addr = app.server.address()
  if (!addr || typeof addr === 'string') {
    await app.close()
    throw new Error('No local address')
  }
  return { url: 'https://desk.localhost:' + addr.port + '/', pin, app, close: () => app.close() }
}
