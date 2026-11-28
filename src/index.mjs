import { pathToFileURL } from 'node:url'
import { createApp } from './http/app.mjs'
import { ClaimsService } from './service.mjs'
import { loadFixtures } from './fixtures.mjs'
import { createPartnerClientFromEnv } from './partner/client.mjs'

export { ClaimsService } from './service.mjs'
export { createApp } from './http/app.mjs'
export { loadFixtures } from './fixtures.mjs'
export { CustodyLedger } from './domain/custody.mjs'
export { ClaimRegistry } from './domain/claims.mjs'
export { PairRegistry } from './domain/pairs.mjs'
export { ShipmentLedger } from './domain/shipments.mjs'
export { PartnerClient, createPartnerClientFromEnv } from './partner/client.mjs'
export { DomainError } from './domain/errors.mjs'

export async function startServer({
  port = Number(process.env.PORT ?? 4200),
  host = process.env.HOST ?? '127.0.0.1',
  intake,
  claims,
  staffToken = process.env.STAFF_TOKEN ?? null,
  partner = createPartnerClientFromEnv(),
} = {}) {
  const fixtures = await loadFixtures({ intake, claims })
  const service = new ClaimsService({
    intake: fixtures.intake,
    claims: fixtures.claims,
    partner,
    staffToken,
  })
  const server = createApp(service, { staffToken })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  return { server, service, address: server.address() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const started = await startServer()
  const host = started.address.address === '0.0.0.0' ? '127.0.0.1' : started.address.address
  console.log(`失物认领服务监听 http://${host}:${started.address.port}`)
}
