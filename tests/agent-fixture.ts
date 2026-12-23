import type { AgentConfig } from '../server/agent/service.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createGateway } from '../server/gateway.ts'

export type Step = (state: Record<string, unknown>, turn: number) => unknown
export const write =
  (code = 'root.textContent="ok"'): Step =>
  (s) => ['write_candidate', { base: s.ref, code }]
export const check =
  (mode = 'startup'): Step =>
  (s) => ['check_candidate', { ref: s.ref, mode }]
export const read =
  (section = 'runtime'): Step =>
  () => ['read_context', { section, startLine: null, endLine: null }]
export const finish =
  (outcome = 'ready', reason: string | null = null, message: string | null = null): Step =>
  (s) => ['finish', { outcome, ref: outcome === 'ready' ? s.ref : null, reason, message }]
export const stop = finish('stopped', 'other')
export function response(name: string, args: unknown, turn: number) {
  return {
    id: 'resp_' + turn,
    model: 'offline',
    status: 'completed',
    usage: { input_tokens: 500, output_tokens: 40, total_tokens: 540 },
    output: [
      {
        type: 'function_call',
        status: 'completed',
        call_id: 'call_' + turn,
        name,
        arguments: JSON.stringify(args),
      },
    ],
  }
}

/** All responses are synthetic. No fetch or model credentials in this harness. */
export async function fixture(steps: Step[], limit = 50, options: Partial<AgentConfig> = {}) {
  const requests: string[] = []
  const port = 4509
  const model = {
    model: 'offline',
    async send(body: string, signal: AbortSignal) {
      assert.ok(!signal.aborted)
      const turn = requests.push(body)
      const step = steps[turn - 1]!
      const value = await step(JSON.parse(JSON.parse(body).input[0].content), turn)
      return typeof value === 'string'
        ? value
        : JSON.stringify(Array.isArray(value) ? response(value[0], value[1], turn) : value)
    },
  }
  const app = await createGateway(port, undefined, undefined, {
    model,
    limits: { total: limit, day: limit, tokens: 1000000 },
    ...options,
  })
  const host = 'desk.localhost:' + port,
    origin = 'https://' + host
  async function session() {
    const grant = await app.inject({
      method: 'POST',
      url: '/api/session',
      headers: { host, origin },
      payload: {},
    })
    const cookie = String(grant.headers['set-cookie']).split(';')[0]!
    const csrf = grant.json().csrf
    const get = (path: string) =>
      app.inject({ method: 'GET', url: '/api/' + path, headers: { host, cookie } })
    const post = (path: string, payload: object = {}, token = csrf) =>
      app.inject({
        method: 'POST',
        url: '/api/' + path,
        headers: { host, origin, cookie, 'x-atom-csrf': token },
        payload,
      })
    const create = async (data: object = {}) => {
      const requestId = randomUUID()
      const res = await post('runs', { requestId, goal: '做个清单', ...data })
      assert.equal(res.statusCode, 202, res.body)
      return res.json().runId as string
    }
    const wait = async (id: string, phase = 'ended') => {
      for (let i = 0; i < 100; i++) {
        const res = await get('runs/' + id)
        assert.equal(res.statusCode, 200)
        const status = res.json()
        if (status.phase === phase) return status
        if (status.phase === 'ended') assert.fail(JSON.stringify(status))
        await new Promise((resolve) => setTimeout(resolve, 3))
      }
      throw Error('timeout: ' + phase)
    }
    const claim = async (id: string) => {
      const { probeId } = await wait(id, 'probing')
      const claimKey = randomUUID()
      const path = 'runs/' + id + '/probes/' + probeId + '/claim'
      const res = await post(path, { claimKey })
      assert.equal(res.statusCode, 200, res.body)
      const { code, instanceId, hash, ref } = res.json()
      const report = { probeId, claimKey, instanceId, hash, ref, result: 'ok' }
      return {
        path,
        code,
        report,
        observe: (result = 'ok') => post('runs/' + id + '/observation', { ...report, result }),
      }
    }
    return { get, post, create, wait, claim }
  }
  return { app, session, requests, ...(await session()) }
}
