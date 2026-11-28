import { conflict, notFound, unprocessable } from './errors.mjs'
import { clone, compareTime, isoNow, timeValue, unique } from './util.mjs'

const CARRIER_HOLDING = new Set(['collected', 'intercept_pending', 'in_transit', 'at_carrier'])
const CARRIER_RETURNED = new Set(['returned_to_site', 'partly_returned', 'delivered'])

function text(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw unprocessable('INVALID_SHIPMENT', `缺少字段 ${field}`)
  }
  return value.trim()
}

/**
 * 承运记录与站内保管记录分开保存。
 * carrier 字段只是承运人的报告；实际退回站必须另有本地 stockReceipt。
 */
export class ShipmentLedger {
  constructor(custody) {
    this.custody = custody
    this.shipments = new Map()
    this.intercepts = []
    this.sequence = 0
  }

  nextSeq() {
    return ++this.sequence
  }

  create(input) {
    const tracking = text(input.tracking, 'tracking')
    if (this.shipments.has(tracking)) {
      throw conflict('SHIPMENT_EXISTS', `承运单号 ${tracking} 已登记`)
    }
    if (!Array.isArray(input.tags) || input.tags.length === 0) {
      throw unprocessable('INVALID_SHIPMENT', '承运单必须包含至少一个标签')
    }
    const tags = unique(input.tags.map(tag => text(tag, 'tags[]')))
    for (const tag of tags) this.custody.get(tag)
    const shipment = {
      tracking,
      originSite: input.originSite ?? null,
      tags,
      status: 'recorded',
      dispatchRef: input.dispatchRef ?? null,
      delivery: input.address
        ? {
            address: text(input.address, 'address'),
            recipient: input.recipient ?? null,
            tags: input.deliveryTags ? unique(input.deliveryTags) : [...tags],
            committedAt: input.committedAt ?? isoNow(),
          }
        : null,
      carrier: null,
      splits: new Map(),
      createdAt: input.at ?? isoNow(),
      sequence: this.nextSeq(),
      observations: [],
    }
    this.shipments.set(tracking, shipment)
    return cloneSerialisable(shipment)
  }

  has(tracking) {
    return this.shipments.has(tracking)
  }

  get(tracking) {
    const shipment = this.shipments.get(tracking)
    if (!shipment) throw notFound('SHIPMENT_NOT_FOUND', `没有承运单号 ${tracking}`)
    return shipment
  }

  list() {
    return [...this.shipments.values()].map(cloneSerialisable)
  }

  /**
   * 记录承运报告。报告不能直接改变站内 custody，但会决定一个标签是否在承运人手中。
   */
  observeCarrier(tracking, report, { at = isoNow() } = {}) {
    const shipment = this.get(tracking)
    if (!report || typeof report !== 'object') {
      throw unprocessable('INVALID_CARRIER_REPORT', '承运报告必须是对象')
    }
    if (report.tracking !== undefined && report.tracking !== tracking) {
      throw unprocessable('INVALID_CARRIER_REPORT', '承运报告的单号与请求不一致')
    }
    const state = text(report.state, 'state')
    const reportedTags = Array.isArray(report.tags) ? unique(report.tags) : []
    for (const tag of reportedTags) {
      if (!shipment.tags.includes(tag)) {
        throw conflict(
          'CARRIER_TAG_OUTSIDE_SHIPMENT',
          `承运报告中的标签 ${tag} 不在承运单 ${tracking} 的登记范围内`,
        )
      }
    }
    const hasObservedAt = typeof report.observedAt === 'string' &&
      !Number.isNaN(timeValue(report.observedAt))
    const observedAt = report.observedAt ?? at
    const observedSeq = this.custody.bump()
    const returned = Array.isArray(report.returned)
      ? report.returned.map(item => ({
          tag: text(item.tag, 'returned[].tag'),
          site: text(item.site, 'returned[].site'),
        }))
      : []
    for (const item of returned) {
      if (!shipment.tags.includes(item.tag)) {
        throw conflict('CARRIER_TAG_OUTSIDE_SHIPMENT', `退回标签 ${item.tag} 不在承运单内`)
      }
      const split = shipment.splits.get(item.tag)
      const carrierReturn = {
        site: item.site,
        observedAt,
        hasObservedAt,
        observedSeq,
        reportRef: null,
      }
      if (split) {
        split.carrierReturn = carrierReturn
      } else {
        shipment.splits.set(item.tag, {
          tag: item.tag,
          requestedAt: null,
          carrierReturn,
        })
      }
      // 承运确认退回的那一件不再属于“按原地址继续交付”的范围，
      // 同包其它件仍保留已承诺的地址。
      if (shipment.delivery?.tags.includes(item.tag)) {
        shipment.delivery.tags = shipment.delivery.tags.filter(tag => tag !== item.tag)
        shipment.delivery.returnedFromDelivery = unique([
          ...(shipment.delivery.returnedFromDelivery ?? []),
          item.tag,
        ])
      }
    }
    const onWay = Array.isArray(report.onWay) ? unique(report.onWay) : []
    shipment.carrier = {
      state,
      site: report.site ?? null,
      tags: reportedTags.length > 0 ? reportedTags : [...shipment.tags],
      // 站方只能通过本地库核对站点；承运人可能报告一个尚未登记的退回站，
      // 这时只把它记在报告与拆件意向中，不能当作已收站。
      returnedToUnknownSite: returned.filter(item => !this.custody.has(item.site)).map(item => item.site),
      returned,
      onWay,
      observedAt,
      hasObservedAt,
      observedSeq,
      raw: clone(report),
    }
    shipment.observations.push({
      state,
      site: report.site ?? null,
      returned: clone(returned),
      onWay: [...onWay],
      observedAt,
      hasObservedAt,
      recordedAt: at,
    })
    if (state === 'collected' || state === 'intercept_pending' || state === 'in_transit') {
      shipment.status = state === 'intercept_pending' ? 'intercept_pending' : 'in_transit'
    } else if (state === 'partly_returned') {
      shipment.status = 'partly_returned'
    } else if (state === 'returned_to_site') {
      shipment.status = 'returned_to_site'
    } else if (state === 'delivered') {
      shipment.status = 'delivered'
    }
    return cloneSerialisable(shipment)
  }

  /**
   * 承运状态是否使某个标签仍在承运人手中。
   *
   * - 承运人报告“已揽收/在途”时，只有在其后登记并指向同一单号的本地实收才能否定它；
   *   此前站内的旧“在站”状态不能让人同时在站内领取。
   * - 承运人报告“退站”时，仍必须有本地实收；有观测时间的要求实收不早于观测，
   *   没有观测时间的以同一单号的本地实收记录为准。
   */
  carrierHolds(tag) {
    const object = this.custody.get(tag)
    for (const shipment of this.shipments.values()) {
      if (!shipment.tags.includes(tag) || !shipment.carrier) continue
      const report = shipment.carrier
      const state = report.state

      if (CARRIER_HOLDING.has(state)) {
        if (this.localReceiptAfterReport(object, shipment.tracking, report)) continue
        return { shipment, state }
      }
      if (CARRIER_RETURNED.has(state)) {
        if (this.stationHasReturnedItem(object, shipment.tracking, report)) continue
        const returned = report.returned.find(item => item.tag === tag)
        if (returned) {
          return {
            shipment,
            state: 'return_reported_awaiting_station_receipt',
            site: returned.site,
          }
        }
        if (state === 'returned_to_site') {
          return {
            shipment,
            state: 'return_reported_awaiting_station_receipt',
            site: report.site,
          }
        }
        if (state === 'delivered') {
          return { shipment, state: 'delivered' }
        }
        if (report.onWay.includes(tag)) {
          return { shipment, state: 'on_way' }
        }
        return { shipment, state: 'return_reported_awaiting_station_receipt', site: null }
      }
    }
    return null
  }

  intercept(tracking, { tags, reason, requestedBy, at = isoNow() } = {}) {
    const shipment = this.get(tracking)
    const requestedTags = tags ? unique(tags) : [...shipment.tags]
    for (const tag of requestedTags) {
      if (!shipment.tags.includes(tag)) {
        throw conflict('TAG_OUTSIDE_SHIPMENT', `标签 ${tag} 不在承运单 ${tracking} 中`)
      }
    }
    const intercept = {
      id: `INT-${this.nextSeq()}`,
      tracking,
      tags: requestedTags,
      reason: reason ?? null,
      requestedBy: requestedBy ?? null,
      state: 'requested',
      createdAt: at,
      updates: [],
    }
    this.intercepts.push(intercept)
    shipment.status = shipment.carrier?.state === 'collected' ? 'intercept_pending' : shipment.status
    return clone(intercept)
  }

  resolveIntercept(tracking, state, { at = isoNow(), note = null } = {}) {
    const intercept = [...this.intercepts].reverse().find(item => item.tracking === tracking)
    if (!intercept) throw notFound('INTERCEPT_NOT_FOUND', `承运单 ${tracking} 没有拦件记录`)
    intercept.state = state
    intercept.updates.push({ state, at, note })
    return clone(intercept)
  }

  requestSplit(tracking, tags, { at = isoNow(), reason = null } = {}) {
    const shipment = this.get(tracking)
    const requested = unique(tags)
    if (requested.length === 0) throw unprocessable('INVALID_SPLIT', '必须指定要拆回的标签')
    for (const tag of requested) {
      if (!shipment.tags.includes(tag)) {
        throw conflict('TAG_OUTSIDE_SHIPMENT', `标签 ${tag} 不在承运单 ${tracking} 中`)
      }
      const existing = shipment.splits.get(tag)
      if (existing?.carrierReturn) {
        throw conflict('SPLIT_ALREADY_RETURNED', `承运人已报告标签 ${tag} 退回`)
      }
      if (existing?.requestedAt) continue
      shipment.splits.set(tag, {
        tag,
        requestedAt: at,
        reason,
        carrierReturn: null,
      })
    }
    return {
      tracking,
      tags: requested,
      state: 'requested',
      note: '等待承运人确认拆件；承运确认后还需站方实收入库才恢复该件领取',
    }
  }

  splitFor(tracking, tag) {
    const shipment = this.get(tracking)
    return shipment.splits.get(tag) ?? null
  }

  /**
   * 本地实收是否登记在某次承运报告之后。只有报告之后登记入库的实收，
   * 才能证明物品在承运人报告的状态之后已回到站内。报告携带的 observedAt
   * 只作承运侧说明，不让两个不同时钟互相覆盖站内的登记顺序。
   */
  localReceiptAfterReport(object, tracking, report) {
    if (object.status !== 'at_site' || object.lastReceiptRef === null) return false
    if (tracking !== undefined && tracking !== null &&
      object.lastReceiptTracking !== tracking) return false
    return object.lastReceiptSeq !== null &&
      typeof report.observedSeq === 'number' &&
      object.lastReceiptSeq > report.observedSeq
  }

  /** 站方是否已实际收妥承运退回的这件（须有报告之后的本地入库）。 */
  stationHasReturnedItem(object, tracking, report) {
    return this.localReceiptAfterReport(object, tracking, report)
  }

  /** 承运拆件 + 站方实收后，该件才恢复为站内可办。 */
  splitRestored(tracking, tag) {
    const shipment = this.get(tracking)
    const split = shipment.splits.get(tag)
    if (!split?.carrierReturn) return false
    const object = this.custody.get(tag)
    // 承运人报告的退回站只是承运说法；实际保管点以站方实收为准。
    return this.stationHasReturnedItem(object, tracking, split.carrierReturn)
  }

  committedDelivery(tracking, tag) {
    const shipment = this.get(tracking)
    if (!shipment.delivery || !shipment.delivery.tags.includes(tag)) return null
    return clone(shipment.delivery)
  }

  /**
   * 站内保管点当前是否已确认可以将这件交给认领人。
   * 寄回物主也必须有当前保管点的 releaseHold 确认，承运单本身不算。
   */
  currentSiteRelease(tracking, tag, site) {
    const shipment = this.get(tracking)
    const hold = shipment.releaseHolds?.[tag]
    if (!hold) return null
    if (site !== undefined && hold.site !== site) return null
    return clone(hold)
  }

  confirmSiteRelease(tracking, tag, { site, by, at = isoNow() } = {}) {
    const shipment = this.get(tracking)
    if (!shipment.tags.includes(tag)) {
      throw conflict('TAG_OUTSIDE_SHIPMENT', `标签 ${tag} 不在承运单 ${tracking} 中`)
    }
    if (typeof site !== 'string' || site.trim() === '') {
      throw unprocessable('SITE_REQUIRED', '必须指定当前保管点')
    }
    shipment.releaseHolds ??= {}
    shipment.releaseHolds[tag] = {
      site: site.trim(),
      by: by ?? null,
      at,
      note: '当前保管点确认可以交付',
    }
    return clone(shipment.releaseHolds[tag])
  }

  setDelivery(tracking, { address, recipient, tags } = {}) {
    const shipment = this.get(tracking)
    if (typeof address !== 'string' || address.trim() === '') {
      throw unprocessable('ADDRESS_REQUIRED', '寄回必须提供地址')
    }
    const deliveryTags = tags ? unique(tags) : [...shipment.tags]
    for (const tag of deliveryTags) {
      if (!shipment.tags.includes(tag)) {
        throw conflict('TAG_OUTSIDE_SHIPMENT', `标签 ${tag} 不在承运单 ${tracking} 中`)
      }
    }
    shipment.delivery = {
      address: address.trim(),
      recipient: recipient ?? null,
      tags: deliveryTags,
      committedAt: isoNow(),
    }
    return clone(shipment.delivery)
  }

  activeTrackingFor(tag) {
    for (const shipment of this.shipments.values()) {
      if (!shipment.tags.includes(tag)) continue
      if (!shipment.carrier) continue
      const holding = this.carrierHolds(tag)
      if (holding && holding.shipment === shipment) return shipment.tracking
    }
    return null
  }

  statusFor(tag) {
    const shipment = [...this.shipments.values()].find(item => item.tags.includes(tag))
    if (!shipment || !shipment.carrier) return null
    return {
      tracking: shipment.tracking,
      state: shipment.carrier.state,
      observedAt: shipment.carrier.observedAt ?? null,
      returnedSite: shipment.carrier.returned?.find(item => item.tag === tag)?.site ?? null,
      split: shipment.splits.get(tag)
        ? {
            requestedAt: shipment.splits.get(tag).requestedAt,
            carrierReturned: Boolean(shipment.splits.get(tag).carrierReturn),
            restored: this.splitRestored(shipment.tracking, tag),
          }
        : null,
      delivery: this.committedDelivery(shipment.tracking, tag),
    }
  }
}

function cloneSerialisable(shipment) {
  const copy = clone(shipment)
  return {
    ...copy,
    splits: Object.fromEntries([...shipment.splits.entries()].map(([key, value]) => [key, clone(value)])),
  }
}

export { CARRIER_HOLDING, CARRIER_RETURNED, cloneSerialisable }
