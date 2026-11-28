import { createServer } from 'node:http'
import { DomainError, badRequest, forbidden, notFound } from '../domain/errors.mjs'

const JSON_LIMIT = 256 * 1024

export function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

export function sendError(res, error) {
  if (error instanceof DomainError) {
    return sendJson(res, error.status, {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    })
  }
  console.error(error)
  return sendJson(res, 500, {
    error: { code: 'INTERNAL_ERROR', message: '服务内部错误' },
  })
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > JSON_LIMIT) throw badRequest('BODY_TOO_LARGE', '请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('not an object')
    }
    return value
  } catch {
    throw badRequest('INVALID_JSON', '请求体必须是 JSON 对象')
  }
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    throw badRequest('INVALID_PATH', '路径编码无效')
  }
}

function splitPath(pathname) {
  return pathname.split('/').filter(Boolean).map(decodeSegment)
}

function requireFields(body, fields) {
  for (const field of fields) {
    if (body[field] === undefined || body[field] === null || body[field] === '') {
      throw badRequest('MISSING_FIELD', `缺少字段 ${field}`, { field })
    }
  }
}

export function createApp(service, { staffToken = service.staffToken, clock = () => new Date().toISOString() } = {}) {
  const now = clock

  function isStaff(req) {
    if (!staffToken) return true
    const token = req.headers['x-staff-token']
    return token === staffToken
  }

  function assertStaff(req) {
    if (!isStaff(req)) throw forbidden('STAFF_ONLY', '需要失物台工作人员权限')
  }

  function claimant(req, body = {}) {
    const header = req.headers['x-claimant']
    const value = (typeof header === 'string' && header.trim()) ||
      (typeof body.claimant === 'string' && body.claimant.trim())
    if (!value) throw forbidden('CLAIMANT_REQUIRED', '需要乘客身份标识')
    return value.trim()
  }

  function actorAllowed(req, actor) {
    if (isStaff(req)) return
    const claimantHeader = req.headers['x-claimant']
    const delegateHeader = req.headers['x-delegate']
    if ((typeof claimantHeader === 'string' && claimantHeader.trim() === actor) ||
      (typeof delegateHeader === 'string' && delegateHeader.trim() === actor)) {
      return
    }
    throw forbidden('ACTOR_MISMATCH', '请求身份与领取人不符')
  }

  function unknown() {
    return notFound('UNKNOWN_ROUTE', '未知的接口')
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      const path = splitPath(url.pathname)
      const method = req.method

      if (method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: 'rail-property-claims' })
      }
      if (method === 'GET' && url.pathname === '/api/status') {
        assertStaff(req)
        return sendJson(res, 200, service.status())
      }

      // 乘客：自己的主张
      if (method === 'POST' && url.pathname === '/api/claims') {
        const body = await readBody(req)
        requireFields(body, ['journey', 'tags'])
        const who = claimant(req, body)
        const result = service.submitClaim({ ...body, claimant: who }, { claimant: who })
        return sendJson(res, 201, result)
      }
      if (method === 'GET' && url.pathname === '/api/claims') {
        const who = claimant(req)
        const claims = service.registry.listClaims({ claimant: who }).map(claim => ({
          key: claim.key,
          claimant: claim.claimant,
          journey: claim.journey,
          tags: claim.tags,
          state: claim.state,
          createdAt: claim.createdAt,
        }))
        return sendJson(res, 200, { claims })
      }
      if (path[0] === 'api' && path[1] === 'claims' && path[2]) {
        const key = path[2]
        if (method === 'GET' && path.length === 3) {
          const who = claimant(req)
          return sendJson(res, 200, service.claimView(key, who))
        }
        if (method === 'GET' && path[3] === 'delegate-view' && path.length === 4) {
          const delegate = req.headers['x-delegate']
          if (typeof delegate !== 'string' || !delegate.trim()) {
            throw forbidden('DELEGATE_REQUIRED', '需要代理人身份标识')
          }
          return sendJson(res, 200, service.delegateView(key, delegate.trim()))
        }
        if (method === 'POST' && path[3] === 'withdraw' && path.length === 4) {
          const who = claimant(req)
          return sendJson(res, 200, service.withdrawClaim(key, who))
        }
        if (method === 'POST' && path[3] === 'pickup-site-change' && path.length === 4) {
          const body = await readBody(req)
          requireFields(body, ['tag', 'toSite'])
          const who = claimant(req, body)
          const change = service.requestPickupSiteChange(body.tag, {
            claim: key,
            claimant: who,
            toSite: body.toSite,
            at: body.at ?? now(),
          })
          return sendJson(res, 201, change)
        }
        throw unknown()
      }

      // 失物台：案件
      if (method === 'GET' && url.pathname === '/api/cases') {
        assertStaff(req)
        return sendJson(res, 200, { cases: service.caseView({}) })
      }
      if (method === 'POST' && url.pathname === '/api/objects') {
        assertStaff(req)
        const body = await readBody(req)
        requireFields(body, ['tag', 'site'])
        return sendJson(res, 201, service.addObject(body))
      }
      if (method === 'GET' && path[0] === 'api' && path[1] === 'cases' && path[2]) {
        assertStaff(req)
        return sendJson(res, 200, service.caseView({ tag: path[2] }))
      }

      // 失物台：决定与委托
      if (method === 'POST' && url.pathname === '/api/decisions') {
        assertStaff(req)
        const body = await readBody(req)
        requireFields(body, ['claim', 'tag', 'state'])
        return sendJson(res, 201, service.decide({ ...body, at: body.at ?? now() }, { staff: req.headers['x-staff-token'] }))
      }
      if (method === 'POST' && url.pathname === '/api/delegations') {
        assertStaff(req)
        const body = await readBody(req)
        requireFields(body, ['claim', 'delegate'])
        return sendJson(res, 201, service.delegate(
          { ...body, at: body.at ?? now() },
          { staff: req.headers['x-staff-token'] },
        ))
      }

      // 失物台：配套
      if (method === 'POST' && url.pathname === '/api/pairs') {
        assertStaff(req)
        const body = await readBody(req)
        return sendJson(res, 201, service.pairs.add(body))
      }
      if (path[0] === 'api' && path[1] === 'pairs' && path[2]) {
        if (method === 'POST' && path[3] === 'verify' && path.length === 4) {
          assertStaff(req)
          const body = await readBody(req)
          requireFields(body, ['evidence'])
          return sendJson(res, 200, service.pairs.verify(path[2], {
            evidence: body.evidence,
            by: body.by ?? null,
            at: body.at ?? now(),
          }))
        }
        if (method === 'POST' && path[3] === 'release' && path.length === 4) {
          const body = await readBody(req)
          requireFields(body, ['by'])
          actorAllowed(req, body.by)
          return sendJson(res, 200, service.releaseGroup(path[2], {
            ...body,
            at: body.at ?? now(),
          }))
        }
        if (method === 'GET' && path.length === 3) {
          assertStaff(req)
          return sendJson(res, 200, service.pairs.get(path[2]))
        }
        throw unknown()
      }

      // 实物：领取、调拨、收件
      if (path[0] === 'api' && path[1] === 'objects' && path[2]) {
        const tag = path[2]
        if (method === 'GET' && path.length === 3) {
          assertStaff(req)
          return sendJson(res, 200, service.staffObjectView(tag))
        }
        if (method === 'POST' && path[3] === 'release' && path.length === 4) {
          const body = await readBody(req)
          requireFields(body, ['by'])
          actorAllowed(req, body.by)
          return sendJson(res, 200, service.release(tag, {
            ...body,
            at: body.at ?? now(),
          }))
        }
        if (method === 'POST' && path[3] === 'dispatch' && path.length === 4) {
          assertStaff(req)
          const body = await readBody(req)
          requireFields(body, ['destination'])
          return sendJson(res, 201, service.dispatch(tag, {
            ...body,
            at: body.at ?? now(),
          }))
        }
        if (method === 'POST' && path[3] === 'receive' && path.length === 4) {
          assertStaff(req)
          const body = await readBody(req)
          requireFields(body, ['site'])
          return sendJson(res, 201, service.receive(tag, {
            ...body,
            at: body.at ?? now(),
          }))
        }
        throw unknown()
      }

      // 承运
      if (method === 'POST' && url.pathname === '/api/shipments') {
        assertStaff(req)
        const body = await readBody(req)
        requireFields(body, ['tracking', 'tags'])
        return sendJson(res, 201, service.createShipment(body))
      }
      if (path[0] === 'api' && path[1] === 'shipments' && path[2]) {
        const tracking = path[2]
        if (method === 'GET' && path.length === 3) {
          assertStaff(req)
          const shipment = service.shipments.list().find(item => item.tracking === tracking)
          if (!shipment) throw notFound('SHIPMENT_NOT_FOUND', `没有承运单号 ${tracking}`)
          return sendJson(res, 200, {
            shipment,
            tags: shipment.tags.map(tag => ({
              tag,
              custody: service.custody.snapshot(tag),
              carrierHolds: service.shipments.carrierHolds(tag),
              where: service.whereIsItNow(tag),
              next: service.nextAction(tag),
            })),
          })
        }
        if (method === 'POST' && path[3] === 'carrier-report' && path.length === 4) {
          assertStaff(req)
          const body = await readBody(req)
          return sendJson(res, 200, service.recordCarrierReport(tracking, body, {
            at: body.observedAt ?? now(),
          }))
        }
        if (method === 'POST' && path[3] === 'sync' && path.length === 4) {
          assertStaff(req)
          return sendJson(res, 200, await service.syncCarrier(tracking, { at: now() }))
        }
        if (method === 'POST' && path[3] === 'intercept' && path.length === 4) {
          assertStaff(req)
          const body = await readBody(req)
          return sendJson(res, 201, service.intercept(tracking, {
            ...body,
            at: body.at ?? now(),
          }))
        }
        if (method === 'POST' && path[3] === 'split' && path.length === 4) {
          assertStaff(req)
          const body = await readBody(req)
          requireFields(body, ['tags'])
          return sendJson(res, 201, service.requestSplit(tracking, body.tags, {
            at: body.at ?? now(),
            reason: body.reason ?? null,
          }))
        }
        if (method === 'POST' && path[3] === 'delivery' && path.length === 4) {
          assertStaff(req)
          const body = await readBody(req)
          requireFields(body, ['address'])
          return sendJson(res, 200, service.shipments.setDelivery(tracking, body))
        }
        if (method === 'POST' && path[3] === 'site-release' && path.length === 4) {
          assertStaff(req)
          const body = await readBody(req)
          requireFields(body, ['tag', 'site'])
          return sendJson(res, 200, service.confirmSiteRelease(tracking, body.tag, {
            site: body.site,
            by: body.by ?? null,
            at: body.at ?? now(),
          }))
        }
        if (method === 'GET' && path[3] === 'shipping-readiness' && path[4] && path.length === 5) {
          assertStaff(req)
          return sendJson(res, 200, service.shippingReadiness(tracking, path[4]))
        }
        throw unknown()
      }

      // 地点变更的接收确认
      if (method === 'POST' && path[0] === 'api' && path[1] === 'pickup-changes' && path[2]) {
        assertStaff(req)
        const body = await readBody(req)
        if (path[3] === 'accept' && path.length === 4) {
          requireFields(body, ['site'])
          return sendJson(res, 200, service.acceptPickupSiteChange(path[2], {
            by: body.by ?? null,
            site: body.site,
            at: body.at ?? now(),
          }))
        }
        if (path[3] === 'reject' && path.length === 4) {
          return sendJson(res, 200, service.rejectPickupSiteChange(path[2], {
            by: body.by ?? null,
            reason: body.reason ?? null,
            at: body.at ?? now(),
          }))
        }
        throw unknown()
      }

      // 代理人只查看指定件的许可
      if (method === 'GET' && url.pathname === '/api/permits') {
        const delegate = req.headers['x-delegate']
        if (typeof delegate !== 'string' || !delegate.trim()) {
          throw forbidden('DELEGATE_REQUIRED', '需要代理人身份标识')
        }
        return sendJson(res, 200, service.permitView(delegate.trim()))
      }

      throw unknown()
    } catch (error) {
      return sendError(res, error)
    }
  })
}
