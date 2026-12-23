import { createGateway } from './gateway.ts'
import { hostedAgent } from './cloud.ts'

/** Serve the public workbench behind Northflank's HTTPS ingress without launching a browser. */
async function launch(): Promise<void> {
  const port = Number(process.env.PORT ?? 8080)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('PORT')
  const agent = hostedAgent(process.env)
  const app = await createGateway(port, undefined, [], agent, true)
  await app.listen({ host: '0.0.0.0', port })
  console.log('Atom ready', { port, generation: !!agent })
  process.once('SIGTERM', () => void app.close())
  process.once('SIGINT', () => void app.close())
}

launch().catch(() => {
  // Avoid leaking an invalid URL or another configuration value in the platform logs.
  console.error('Atom failed to start. Check PORT, API_URL, MODEL, CD_API_KEY and build output.')
  process.exitCode = 1
})
