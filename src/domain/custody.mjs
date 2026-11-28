import { clone, compareTime, isoNow } from './util.mjs'
import { conflict, notFound, unprocessable } from './errors.mjs'

const LOCAL_EVENT_TYPES = new Set(['dispatch', 'stockReceipt', 'pickup', 'delivery'])

function eventOrder(event) {
  const time = Date.parse(event.at)
  return Number.isNaN(time) ? 0 : time
}

function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw unprocessable('INVALID_EVENT', `保管事件缺少 ${field}`)
  }
  return value.trim()
}

/**
 * 站内实物保管账。发出与收到是两条独立回报：
 * - dispatch 只说明物品离开发出站，处于在途，不能证明接收站已经收件。
 * - stockReceipt 才说明接收站实际收妥。
 * - 承运人退站同样要有本地 stockReceipt 才算上架。
 */
export class CustodyLedger {
  constructor(objects = []) {
    this.objects = new Map()
    this.events = []
    this.warnings = []
    this.sequence = 0
    for (const object of objects) {
      this.addObject(object)
    }
  }

  addObject(object) {
    if (!object || typeof object.tag !== 'string' || !object.tag) {
      throw unprocessable('INVALID_OBJECT', '实物必须有 tag')
    }
    if (this.objects.has(object.tag)) {
      throw conflict('TAG_EXISTS', `实物标签 ${object.tag} 已存在`)
    }
    this.objects.set(object.tag, {
      tag: object.tag,
      kind: object.kind ?? 'unknown',
      journey: object.journey ?? null,
      keyPrivate: object.keyPrivate ?? null,
      foundSite: object.site,
      foundLocation: object.foundLocation ?? null,
      foundBy: object.foundBy ?? null,
      foundAt: object.foundAt ?? object.at ?? null,
      site: object.site,
      status: 'at_site',
      fromSite: null,
      destination: null,
      tracking: null,
      transfer: null,
      senderReportRef: null,
      receiverReportRef: null,
      lastReceiptTracking: null,
      lastReceiptRef: null,
      lastReceiptAt: null,
      lastReceiptSeq: null,
      since: object.at ?? null,
      history: [],
    })
  }

  /** 全局单调序号：本地保管事件和承运报告共用，用来判断“谁更晚登记”。 */
  bump() {
    return ++this.sequence
  }

  has(tag) {
    return this.objects.has(tag)
  }

  get(tag) {
    const object = this.objects.get(tag)
    if (!object) throw notFound('TAG_NOT_FOUND', `没有标签为 ${tag} 的实物`)
    return object
  }

  list() {
    return [...this.objects.values()]
  }

  load(events = []) {
    const sorted = events
      .map((event, index) => ({ event, index }))
      .sort((a, b) => compareTime(a.event.at, b.event.at) || a.index - b.index)
    for (const { event } of sorted) {
      this.record(event, { strict: false })
    }
    return this
  }

  normalise(event) {
    if (!event || typeof event !== 'object') {
      throw unprocessable('INVALID_EVENT', '保管事件必须是对象')
    }
    const type = requireText(event.type, 'type')
    if (!LOCAL_EVENT_TYPES.has(type)) {
      throw unprocessable('INVALID_EVENT_TYPE', `未知的保管事件类型: ${type}`)
    }
    const ref = requireText(event.ref, 'ref')
    if (this.events.some(item => item.ref === ref)) {
      throw conflict('EVENT_EXISTS', `保管事件编号 ${ref} 已存在`)
    }
    const tags = Array.isArray(event.tags) ? [...new Set(event.tags)] : []
    if (tags.length === 0) throw unprocessable('INVALID_EVENT', '保管事件必须包含至少一个标签')
    for (const tag of tags) this.get(tag)
    const site = event.site === undefined ? undefined : requireText(event.site, 'site')
    const at = event.at ?? isoNow()
    const normalised = {
      ref,
      type,
      site,
      destination: event.destination ?? null,
      tracking: event.tracking ?? null,
      transfer: event.transfer ?? null,
      tags,
      at,
      by: event.by ?? null,
      note: event.note ?? null,
      seq: this.bump(),
    }
    if (type === 'dispatch') {
      if (!normalised.site) throw unprocessable('INVALID_EVENT', '发出事件必须有 site')
      if (!normalised.destination) {
        throw unprocessable('INVALID_EVENT', '发出事件必须有 destination')
      }
      if (normalised.destination === 'CARRIER' && !normalised.tracking) {
        throw unprocessable('INVALID_EVENT', '交承运人必须提供 tracking')
      }
      if (normalised.destination !== 'CARRIER' && !normalised.transfer) {
        throw unprocessable('INVALID_EVENT', '站间调拨必须提供 transfer')
      }
    }
    if (type === 'stockReceipt' && !normalised.site) {
      throw unprocessable('INVALID_EVENT', '收件事件必须有 site')
    }
    if (type === 'pickup' && !normalised.by) {
      throw unprocessable('INVALID_EVENT', '领取事件必须记录领取人')
    }
    return normalised
  }

  record(event, { strict = true, allowReceiptAtSite = false } = {}) {
    const normalised = this.normalise(event)
    if (strict) this.assertTransition(normalised, { allowReceiptAtSite })
    const appliedWarnings = this.apply(normalised, { strict })
    this.events.push(normalised)
    this.warnings.push(...appliedWarnings)
    return { event: clone(normalised), warnings: clone(appliedWarnings) }
  }

  assertTransition(event, { allowReceiptAtSite = false } = {}) {
    for (const tag of event.tags) {
      const object = this.get(tag)
      if (event.type === 'dispatch') {
        if (object.status !== 'at_site' || object.site !== event.site) {
          throw conflict(
            'TAG_NOT_AT_SITE',
            `标签 ${tag} 当前不在发出站 ${event.site}，不能登记发出`,
            { tag, currentSite: object.site, status: object.status },
          )
        }
      }
      if (event.type === 'stockReceipt' && ['released', 'delivered'].includes(object.status)) {
        throw conflict('TAG_ALREADY_RELEASED', `标签 ${tag} 已交付，不能再登记入库`)
      }
      // 承运人退回的实物会保留旧的“在站”状态；这时需要允许以本地实收覆盖承运报告。
      if (event.type === 'stockReceipt' && object.status === 'at_site' && !allowReceiptAtSite) {
        throw conflict('TAG_ALREADY_AT_SITE', `标签 ${tag} 已在站内，需先登记发出再登记收件`)
      }
      if (event.type === 'pickup' && object.status !== 'at_site') {
        throw conflict(
          'TAG_NOT_AT_STATION',
          `标签 ${tag} 不在站内，不能由站台交付`,
          { tag, status: object.status, tracking: object.tracking },
        )
      }
    }
  }

  apply(event, { strict }) {
    const warnings = []
    for (const tag of event.tags) {
      const object = this.get(tag)
      if (event.type === 'dispatch') {
        if (object.status !== 'at_site') {
          if (strict) {
            throw conflict('TAG_NOT_AT_SITE', `标签 ${tag} 不在站内，不能发出`)
          }
          warnings.push({
            code: 'DISPATCH_WITHOUT_STATION_CUSTODY',
            tag,
            ref: event.ref,
            message: `发出登记时标签 ${tag} 不在站内，按登记顺序覆盖为在途`,
          })
        } else if (object.site !== event.site) {
          warnings.push({
            code: 'DISPATCH_FROM_UNEXPECTED_SITE',
            tag,
            ref: event.ref,
            message: `标签 ${tag} 实际保管站是 ${object.site}，发出登记为 ${event.site}`,
          })
        }
        object.status = 'in_transit'
        object.site = null
        object.fromSite = event.site
        object.destination = event.destination
        object.tracking = event.tracking
        object.transfer = event.transfer
        object.senderReportRef = event.ref
        object.receiverReportRef = null
        object.since = event.at
      } else if (event.type === 'stockReceipt') {
        if (object.status !== 'in_transit') {
          warnings.push({
            code: 'RECEIPT_WITHOUT_DISPATCH',
            tag,
            ref: event.ref,
            message: `收到标签 ${tag} 时没有对应的在途发出记录，以接收站实收为准`,
          })
        } else if (object.destination && object.destination !== event.site &&
          object.destination !== 'CARRIER') {
          warnings.push({
            code: 'RECEIPT_AT_OTHER_SITE',
            tag,
            ref: event.ref,
            message: `标签 ${tag} 原定发往 ${object.destination}，实际由 ${event.site} 收件`,
          })
        }
        object.status = 'at_site'
        object.site = event.site
        object.destination = null
        object.lastReceiptTracking = event.tracking ?? object.tracking
        object.lastReceiptRef = event.ref
        object.lastReceiptAt = event.at
        object.lastReceiptSeq = event.seq
        object.receiverReportRef = event.ref
        object.since = event.at
      } else if (event.type === 'pickup') {
        object.status = 'released'
        object.site = null
        object.destination = null
        object.since = event.at
        object.releasedTo = event.by
      } else if (event.type === 'delivery') {
        object.status = 'delivered'
        object.site = null
        object.destination = null
        object.since = event.at
      }
      object.history.push(event.ref)
    }
    return warnings
  }

  lastEvent(tag) {
    const object = this.get(tag)
    const ref = object.history.at(-1)
    return this.events.find(event => event.ref === ref) ?? null
  }

  snapshot(tag) {
    const object = this.get(tag)
    const { keyPrivate, ...safe } = object
    return clone({ ...safe, keyOnFile: typeof keyPrivate === 'string' })
  }
}
