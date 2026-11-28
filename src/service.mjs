import { CustodyLedger } from './domain/custody.mjs'
import { ClaimRegistry } from './domain/claims.mjs'
import { PairRegistry } from './domain/pairs.mjs'
import { ShipmentLedger } from './domain/shipments.mjs'
import { conflict, forbidden, notFound, unprocessable } from './domain/errors.mjs'
import { clone, isoNow, unique } from './domain/util.mjs'

export { ClaimRegistry }

const OBJECT_STATUS_TEXT = {
  at_site: '在站保管',
  in_transit: '在途',
  released: '已交付领取人',
  delivered: '已按地址交付',
}

function asSite(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw unprocessable('SITE_REQUIRED', '必须指定保管站')
  }
  return value.trim()
}

function asActor(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw unprocessable('ACTOR_REQUIRED', '必须指定领取人或经办人')
  }
  return value.trim()
}

export class ClaimsService {
  constructor({ intake, claims = [], partner = null, staffToken = null } = {}) {
    if (!intake) throw new TypeError('需要站点实物资料')
    this.staffToken = staffToken
    this.partner = partner
    this.custody = new CustodyLedger(intake.objects)
    this.sites = new Set(intake.sites)
    this.pairs = new PairRegistry(intake.pairs)
    this.shipments = new ShipmentLedger(this.custody)
    this.pickupChanges = new Map()
    this.releases = []
    this.sequence = 0

    const decisions = []
    const delegations = []
    const plainClaims = []
    for (const entry of claims) {
      if (entry && typeof entry === 'object' && entry.claim && entry.delegate) {
        delegations.push(entry)
      } else if (entry && typeof entry === 'object' && entry.claim && entry.tag) {
        decisions.push(entry)
      } else {
        plainClaims.push(entry)
      }
    }
    this.registry = new ClaimRegistry({ claims: plainClaims, decisions, delegations })
    this.pendingClaims = []
    this.custody.load(intake.custodyEvents ?? [])
    for (const event of this.custody.events) {
      if (event.type === 'dispatch' && event.tracking) {
        this.ensureShipment(event.tracking, {
          tags: event.tags,
          originSite: event.site,
          dispatchRef: event.ref,
          at: event.at,
        })
      }
      if (event.type === 'stockReceipt' && event.tracking) {
        this.ensureShipment(event.tracking, {
          tags: event.tags,
          originSite: event.site,
          at: event.at,
        })
      }
    }
  }

  /** -------- 新增实物入库 -------- */

  addObject(input) {
    const tag = input?.tag
    if (typeof tag !== 'string' || tag.trim() === '') {
      throw unprocessable('TAG_REQUIRED', '登记实物必须提供保管标签')
    }
    const site = asSite(input.site)
    if (!this.sites.has(site)) throw unprocessable('UNKNOWN_SITE', `未知的保管站 ${site}`)
    this.custody.addObject({
      tag: tag.trim(),
      site,
      kind: input.kind ?? 'unknown',
      journey: input.journey ?? null,
      keyPrivate: input.keyPrivate ?? null,
      foundLocation: input.foundLocation ?? null,
      foundBy: input.foundBy ?? null,
      foundAt: input.foundAt ?? null,
    })
    return this.staffObjectView(tag.trim())
  }

  /** -------- 查询与主张 -------- */

  listObjects() {
    return this.custody.list().map(object => this.staffObjectSummary(object.tag))
  }

  staffObjectSummary(tag) {
    const object = this.custody.get(tag)
    const analysis = this.registry.analyseTag(object)
    return {
      tag,
      kind: object.kind,
      journey: object.journey,
      status: object.status,
      site: object.site,
      statusText: OBJECT_STATUS_TEXT[object.status] ?? object.status,
      found: {
        site: object.foundSite,
        location: object.foundLocation,
        by: object.foundBy,
        at: object.foundAt,
      },
      claimStatus: analysis.status,
      holders: analysis.holders,
      carrier: this.shipments.statusFor(tag),
      pickupChange: this.pickupChangeFor(tag),
    }
  }

  staffObjectView(tag) {
    const object = this.custody.get(tag)
    const analysis = this.registry.analyseTag(object)
    const pairGroups = this.pairs.groupsFor(tag).map(group => ({
      ...group,
      members: group.tags.map(member => {
        const memberObject = this.custody.get(member)
        return {
          tag: member,
          status: memberObject.status,
          site: memberObject.site,
          claimStatus: this.registry.analyseTag(memberObject).status,
        }
      }),
    }))
    return {
      object: this.staffObjectSummary(tag),
      custody: {
        ...this.custody.snapshot(tag),
        lastEvent: this.custody.lastEvent(tag),
        history: object.history.map(ref => this.custody.events.find(item => item.ref === ref)),
      },
      claims: analysis.evidence.map(row => this.staffEvidenceRow(row)),      claimStatus: analysis.status,
      conflict: analysis.conflict,
      winnerClaim: analysis.winnerClaim ? {
        key: analysis.winnerClaim.key,
        claimant: analysis.winnerClaim.claimant,
      } : null,
      holders: analysis.holders,
      verifiedGroups: pairGroups,
      unverifiedPairs: this.pairs.list().filter(pair => !pair.verified && pair.tags.includes(tag)),
      carrier: this.shipments.statusFor(tag),
      deliverable: this.deliverableNow(tag),
    }
  }

  staffEvidenceRow(row) {
    const claim = row.claim
    return {
      claimKey: row.claimKey,
      claimant: row.claimant,
      journey: claim.journey,
      journeyMatch: row.journeyMatch,
      proofMatch: row.proofMatch,
      matches: row.matches,
      decision: row.decisionKey ? {
        key: row.decisionKey,
        state: row.decisionState,
        at: row.decisionAt,
      } : null,
      contact: claim.contact,
      purpose: claim.purpose,
      proofs: claim.proofs,
      state: claim.state,
    }
  }

  deliverableNow(tag) {
    const object = this.custody.get(tag)
    const analysis = this.registry.analyseTag(object)
    if (object.status !== 'at_site') {
      const carrier = this.shipments.carrierHolds(tag)
      return {
        canRelease: false,
        reason: 'NOT_AT_STATION',
        where: carrier
          ? { party: 'carrier', tracking: carrier.shipment.tracking, state: carrier.state }
          : { party: 'in_transit', tracking: object.tracking, destination: object.destination },
      }
    }
    const carrier = this.shipments.carrierHolds(tag)
    if (carrier) {
      return {
        canRelease: false,
        reason: 'CARRIER_CUSTODY',
        where: { party: 'carrier', tracking: carrier.shipment.tracking, state: carrier.state },
      }
    }
    if (analysis.status === 'confirmed') {
      return {
        canRelease: true,
        reason: 'CONFIRMED',
        site: object.site,
        holders: analysis.holders,
      }
    }
    return {
      canRelease: false,
      reason: analysis.status === 'suspended_conflict'
        ? 'CONFLICT_HOLD'
        : 'NOT_CONFIRMED',
      site: object.site,
      where: { party: 'station', site: object.site },
    }
  }

  submitClaim(input, { claimant } = {}) {
    const payload = { ...input }
    if (claimant !== undefined) payload.claimant = claimant
    if (payload.pickupSite !== undefined) {
      if (!this.sites.has(payload.pickupSite)) {
        throw unprocessable('UNKNOWN_SITE', `未知的保管站 ${payload.pickupSite}`)
      }
    }
    const claim = this.registry.addClaim(payload, { source: 'passenger' })
    const matches = []
    for (const tag of claim.tags) {
      if (!this.custody.has(tag)) {
        matches.push({
          tag,
          result: 'no_such_tag',
          message: '没有找到这个保管标签对应的实物',
        })
        continue
      }
      const object = this.custody.get(tag)
      const evidence = this.registry.evidenceFor(claim, tag, object)
      if (evidence.matches) {
        matches.push({
          tag,
          result: 'possible_match',
          message: '你提供的详情与在管实物相符，仍需失物台核验后确认',
        })
      } else if (!evidence.journeyMatch) {
        matches.push({
          tag,
          result: 'not_matched',
          message: '联程乘车标识与该件在管记录不相符',
        })
      } else {
        matches.push({
          tag,
          result: 'not_matched',
          message: '提供的详情与该件在管记录不相符',
        })
      }
    }
    return {
      claim: { ...claim, proofs: clone(claim.proofs) },
      matches,
      note: '命中只表示可能匹配，不代表已确认领取权',
    }
  }

  requireClaimant(key, claimant) {
    const claim = this.registry.getClaim(key)
    if (claim.claimant !== claimant) {
      throw notFound('CLAIM_NOT_FOUND', `没有主张编号 ${key}`)
    }
    return claim
  }

  /** 物品是否对认领人自身可领取（包括被指定为代理人的情形）。 */
  claimantMayTake(claim, tag, object) {
    const permit = this.registry.permitFor(claim.key, tag, object)
    if (!permit.allowed) return { allowed: false, reason: permit.reason }
    if (object.status !== 'at_site') return { allowed: false, reason: object.status }
    const carrier = this.shipments.carrierHolds(tag)
    if (carrier) {
      return { allowed: false, reason: 'carrier_custody', tracking: carrier.shipment.tracking }
    }
    const change = this.pickupChangeFor(tag)
    if (change && change.state === 'requested') {
      return { allowed: false, reason: 'pickup_change_pending', change }
    }
    if (change && change.state === 'accepted' && change.toSite !== object.site) {
      return {
        allowed: false,
        reason: 'pickup_change_not_transferred',
        targetSite: change.toSite,
        currentSite: object.site,
      }
    }
    return { allowed: true, site: object.site, permit }
  }

  claimView(key, claimant) {
    return this.claimViewInternal(key, claimant, { includeDelegates: false })
  }

  delegateView(key, delegate) {
    const claim = this.registry.getClaim(key)
    const tags = this.registry.delegatedTags(claim.key, delegate)
    if (tags.length === 0) throw notFound('CLAIM_NOT_FOUND', `没有主张编号 ${key}`)
    return this.claimViewInternal(key, delegate, { includeDelegates: true, delegate, tags })
  }

  claimViewInternal(key, viewer, { includeDelegates = false, delegate = null, tags: onlyTags = null } = {}) {
    const claim = this.registry.getClaim(key)
    if (!includeDelegates && claim.claimant !== viewer) {
      throw notFound('CLAIM_NOT_FOUND', `没有主张编号 ${key}`)
    }
    const visibleTags = onlyTags ?? claim.tags
    const tags = visibleTags.map(tag => {
      if (!this.custody.has(tag)) {
        return { tag, result: 'no_such_tag', message: '没有找到这个保管标签对应的实物' }
      }
      const object = this.custody.get(tag)
      const evidence = this.registry.evidenceFor(claim, tag, object)
      const analysis = this.registry.analyseTag(object)
      const decision = evidence.decision
      let result = 'no_match'
      let message = '尚未匹配到在管实物'
      if (evidence.matches) {
        result = 'possible_match'
        message = '你提供的详情相符，失物台仍在核验'
      }
      if (decision?.state === 'rejected' || decision?.state === 'revoked') {
        result = 'not_approved'
        message = '该件的认领未获确认'
      } else if (object.status === 'released' &&
        this.releases.some(item => item.tag === tag && item.claim === claim.key)) {
        result = 'released'
        message = '该件已交付，可查看交接凭据'
      } else if (decision?.state === 'confirmed' && evidence.matches &&
        analysis.holderClaimKey === claim.key) {
        result = 'confirmed'
        message = '该件已确认给你，可凭交接凭据领取'
      } else if (analysis.status === 'suspended_conflict' &&
        analysis.pendingClaimKeys.includes(claim.key)) {
        result = 'held'
        message = '该件暂缓交付，等待失物台完成核验'
      }
      const permit = this.claimantMayTake(claim, tag, object)
      const delegatedToViewer = delegate !== null &&
        this.registry.hasActiveDelegation(claim.key, delegate, tag)
      const allowed = permit.allowed &&
        (delegate === null || delegatedToViewer)
      return {
        tag,
        result: allowed ? result : (delegatedToViewer ? 'not_available' : result),
        message,
        custody: this.claimantCustodyView(tag, claim, object),
        permit: allowed ? {
          allowed: true,
          site: object.site,
          holders: permit.permit.holders.filter(holder =>
            includeDelegates
              ? holder.type === 'delegate' && holder.id === delegate
              : holder.type === 'claimant' || holder.claim === claim.key),
        } : {
          allowed: false,
          reason: delegatedToViewer
            ? (permit.reason ?? 'not_confirmed')
            : 'not_designated',
        },
      }
    })
    const delegations = includeDelegates
      ? this.registry.effectiveDelegations(claim.key)
          .filter(item => item.delegate === delegate)
          .map(item => ({
            key: item.key,
            tags: item.tags,
            state: item.state,
            at: item.at,
          }))
      : []
    return {
      claim: includeDelegates
        ? {
            key: claim.key,
            tags: visibleTags,
            state: claim.state,
          }
        : {
            key: claim.key,
            claimant: claim.claimant,
            journey: claim.journey,
            tags: claim.tags,
            proofs: claim.proofs,
            pickupSite: claim.pickupSite,
            state: claim.state,
            createdAt: claim.createdAt,
          },
      tags,
      delegations,
      pickupChanges: includeDelegates
        ? []
        : [...this.pickupChanges.values()]
            .filter(change => change.claim === claim.key)
            .map(clone),
      releases: this.releases
        .filter(item => item.claim === claim.key ||
          (item.pair && this.pairs.get(item.pair).tags.some(tag => claim.tags.includes(tag))))
        .filter(item => includeDelegates
          ? item.delegate === delegate
          : item.claimant === viewer)
        .map(clone),
      note: includeDelegates
        ? '这里只显示指定给你的领取权与交接凭据'
        : '这里只显示你自己的认领、许可与交接凭据',
    }
  }

  claimantCustodyView(tag, claim = null, object = this.custody.get(tag)) {
    const receipt = object.lastReceiptRef
      ? this.custody.events.find(event => event.ref === object.lastReceiptRef)
      : null
    const carrier = this.shipments.statusFor(tag)
    // 已承诺的寄送地址只向该件的确认权利人显示，避免同包其他主张者看到。
    const analysis = claim ? this.registry.analyseTag(object) : null
    const confirmedToClaim = analysis && analysis.status === 'confirmed' &&
      analysis.holderClaimKey === claim.key
    const delivery = confirmedToClaim ? (carrier?.delivery ?? null) : null
    return {
      status: object.status,
      statusText: OBJECT_STATUS_TEXT[object.status] ?? object.status,
      site: object.status === 'at_site' ? object.site : null,
      carrier: carrier
        ? {
            tracking: carrier.tracking,
            state: carrier.state,
            observedAt: carrier.observedAt,
            returnedSite: carrier.returnedSite,
          }
        : null,
      delivery: delivery
        ? { address: delivery.address, recipient: delivery.recipient, tags: delivery.tags }
        : null,
      receipt: receipt
        ? { ref: receipt.ref, site: receipt.site, at: receipt.at, tracking: receipt.tracking ?? null }
        : null,
    }
  }

  withdrawClaim(key, claimant) {
    this.requireClaimant(key, claimant)
    return this.registry.withdrawClaim(key, claimant)
  }

  /**
   * 代理人只能看到指定件的领取权，不显示主张人的联系方式、用途或其它申请人的记号。
   */
  permitView(delegate) {
    const permits = []
    for (const claim of this.registry.listClaims()) {
      const delegationTags = this.registry.delegatedTags(claim.key, delegate)
      for (const tag of delegationTags) {
        if (!this.custody.has(tag)) continue
        const object = this.custody.get(tag)
        const analysis = this.registry.analyseTag(object)
        const allowed = claim.state === 'active' &&
          analysis.status === 'confirmed' &&
          analysis.holderClaimKey === claim.key &&
          object.status === 'at_site' &&
          !this.shipments.carrierHolds(tag)
        permits.push({
          tag,
          claim: claim.key,
          delegation: this.registry.effectiveDelegations(claim.key)
            .filter(item => item.delegate === delegate && item.tags.includes(tag))
            .at(-1)?.key ?? null,
          allowed,
          site: allowed ? object.site : null,
          status: analysis.status,
          note: allowed
            ? '你被指定为该件的领取人'
            : '该件当前不可领取，请向失物台查询',
        })
      }
    }
    return { delegate, permits }
  }

  /** -------- 失物台决定与委托 -------- */

  decide(input, { staff } = {}) {
    this.assertStaff(staff)
    return this.registry.addDecision(input)
  }

  delegate(input, { staff } = {}) {
    this.assertStaff(staff)
    const delegation = this.registry.addDelegation(input)
    return delegation
  }

  assertStaff(token) {
    if (this.staffToken && token !== this.staffToken) {
      throw forbidden('STAFF_ONLY', '需要失物台工作人员权限')
    }
  }

  /** -------- 领取 -------- */

  release(tag, { by, claim, delegate, site, at = isoNow(), note = null } = {}) {
    const object = this.custody.get(tag)
    const actor = asActor(by)
    if (object.status !== 'at_site') {
      throw conflict('NOT_AT_STATION', `标签 ${tag} 当前不在站内，不能办理领取`, {
        status: object.status,
        site: object.site,
        tracking: object.tracking,
      })
    }
    const carrier = this.shipments.carrierHolds(tag)
    if (carrier) {
      throw conflict('CARRIER_CUSTODY', `标签 ${tag} 仍在承运人保管中，不能站内领取`, {
        tracking: carrier.shipment.tracking,
        state: carrier.state,
      })
    }
    const analysis = this.registry.analyseTag(object)
    if (analysis.status === 'suspended_conflict') {
      throw conflict('CONFLICT_HOLD', `标签 ${tag} 存在冲突证据，暂停交付`, {
        conflict: analysis.conflict,
      })
    }
    if (analysis.status !== 'confirmed') {
      throw conflict('NOT_CONFIRMED', `标签 ${tag} 尚无有效认领许可`, {
        status: analysis.status,
      })
    }
    const holderClaim = this.registry.getClaim(analysis.holderClaimKey)
    if (claim !== undefined && claim !== holderClaim.key) {
      throw forbidden('NOT_PERMIT_HOLDER', `许可属于主张 ${holderClaim.key}，不是 ${claim}`)
    }
    let kind = 'claimant'
    if (delegate !== undefined) {
      if (!this.registry.hasActiveDelegation(holderClaim.key, actor, tag) ||
        delegate !== actor) {
        throw forbidden('NOT_PERMIT_HOLDER', `代理人 ${actor} 没有标签 ${tag} 的有效领取委托`)
      }
      kind = 'delegate'
    } else if (actor !== holderClaim.claimant) {
      throw forbidden('NOT_PERMIT_HOLDER', `标签 ${tag} 的领取权不属于 ${actor}`)
    }
    const expectedSite = holderClaim.pickupSite
    const targetSite = asSite(site ?? object.site)
    if (!this.sites.has(targetSite)) {
      throw unprocessable('UNKNOWN_SITE', `未知的保管站 ${targetSite}`)
    }
    const change = this.pickupChangeFor(tag)
    if (change && change.state === 'requested') {
      throw conflict('PICKUP_CHANGE_PENDING', `标签 ${tag} 的自取地点变更尚未获得接收站确认`, {
        change,
      })
    }
    if (change && change.state === 'accepted' && change.toSite !== object.site) {
      throw conflict(
        'PICKUP_CHANGE_NOT_TRANSFERRED',
        `标签 ${tag} 的目标自取站是 ${change.toSite}，物品尚未转达到该站`,
        { currentSite: object.site, targetSite: change.toSite, change },
      )
    }
    if (targetSite !== object.site) {
      throw conflict('WRONG_SITE', `标签 ${tag} 当前在 ${object.site}，不能在 ${targetSite} 领取`)
    }
    if (change && change.state === 'accepted') {
      this.pickupChanges.set(change.id, { ...change, state: 'completed', completedAt: at })
    }
    const event = this.custody.record({
      ref: `PICKUP-${tag}-${Date.now()}-${++this.sequence}`,
      type: 'pickup',
      site: object.site,
      tags: [tag],
      by: actor,
      at,
      note,
    })
    const receipt = {
      ref: event.event.ref,
      at: event.event.at,
      site: event.event.site,
      note: event.event.note,
      suggestedPickupSite: expectedSite,
    }
    this.releases.push({
      tag,
      claim: holderClaim.key,
      claimant: holderClaim.claimant,
      to: actor,
      kind,
      delegate: delegate ?? null,
      site: targetSite,
      receipt,
      at,
    })
    return {
      tag,
      released: true,
      to: actor,
      kind,
      claim: holderClaim.key,
      delegate: delegate ?? null,
      site: targetSite,
      receipt,
    }
  }

  releaseGroup(pairKey, { by, claim, delegate, site, at = isoNow(), note = null } = {}) {
    const pair = this.pairs.get(pairKey)
    if (!pair.verified) {
      throw conflict('PAIR_NOT_VERIFIED', `配套记录 ${pairKey} 没有凭据，不能作为一组交付`)
    }
    const permit = this.pairs.groupPermit(pairKey, claim, this.custody, this.registry)
    if (!permit.allowed) {
      if (permit.reason === 'GROUP_NOT_SAME_CLAIM') {
        throw forbidden('GROUP_NOT_SAME_CLAIM', '配套物件不属于同一份已确认主张')
      }
      if (permit.reason === 'GROUP_NOT_AT_SAME_SITE') {
        throw conflict('GROUP_NOT_AT_SAME_SITE', '配套物件不在同一保管站，不能整组领取', {
          sites: permit.sites,
        })
      }
      if (permit.reason === 'CONFLICT_HOLD') {
        throw conflict('CONFLICT_HOLD', '组内存在冲突证据，暂停该件交付', {
          blocked: permit.blocked,
          note: '同组其它已核件可先单独办理',
        })
      }
      throw conflict('GROUP_NOT_CONFIRMED', '组内并非每件都有有效许可', {
        blocked: permit.blocked,
        note: '组内其它已核件可先单独办理',
      })
    }
    const targetSite = asSite(site ?? permit.site)
    if (!this.sites.has(targetSite)) throw unprocessable('UNKNOWN_SITE', `未知的保管站 ${targetSite}`)
    if (targetSite !== permit.site) {
      throw conflict('WRONG_SITE', `配套物件当前在 ${permit.site}，不能在 ${targetSite} 领取`)
    }
    const holds = permit.members.filter(item => this.shipments.carrierHolds(item.tag))
    if (holds.length > 0) {
      throw conflict('CARRIER_CUSTODY', '组内仍有物件在承运人保管中，不能整组领取', {
        tags: holds.map(item => item.tag),
      })
    }
    for (const item of permit.members) {
      const change = this.pickupChangeFor(item.tag)
      if (change && change.state === 'requested') {
        throw conflict('PICKUP_CHANGE_PENDING', `标签 ${item.tag} 的自取地点变更尚未确认`, {
          tag: item.tag,
          change,
        })
      }
      if (change && change.state === 'accepted' && change.toSite !== permit.site) {
        throw conflict('WRONG_SITE', `标签 ${item.tag} 的目标自取站是 ${change.toSite}`)
      }
    }
    const actor = asActor(by)
    if (delegate !== undefined) {
      for (const item of permit.members) {
        if (!this.registry.hasActiveDelegation(permit.claim, actor, item.tag)) {
          throw forbidden('NOT_PERMIT_HOLDER', `代理人 ${actor} 没有标签 ${item.tag} 的委托`)
        }
      }
    } else {
      const holderClaim = this.registry.getClaim(permit.claim)
      if (actor !== holderClaim.claimant) {
        throw forbidden('NOT_PERMIT_HOLDER', `整组领取权不属于 ${actor}`)
      }
    }
    const receipts = []
    for (const item of permit.members) {
      const event = this.custody.record({
        ref: `PICKUP-${item.tag}-${Date.now()}-${++this.sequence}`,
        type: 'pickup',
        site: permit.site,
        tags: [item.tag],
        by: actor,
        at,
        note,
      })
      receipts.push({ tag: item.tag, ref: event.event.ref, at: event.event.at })
    }
    this.releases.push({
      pair: pairKey,
      tags: [...pair.tags],
      claim: permit.claim,
      claimant: this.registry.getClaim(permit.claim).claimant,
      to: actor,
      kind: delegate !== undefined ? 'delegate' : 'claimant',
      delegate: delegate ?? null,
      site: permit.site,
      receipts,
      at,
    })
    return {
      pair: pairKey,
      released: true,
      tags: pair.tags,
      to: actor,
      claim: permit.claim,
      site: permit.site,
      receipts,
    }
  }

  /** -------- 站内调拨与承运交接 -------- */

  dispatch(tag, { site, destination, tracking, transfer, at = isoNow(), by, note } = {}) {
    const object = this.custody.get(tag)
    let shipment = null
    const from = asSite(site ?? object.site)
    if (object.status !== 'at_site' || object.site !== from) {
      throw conflict('TAG_NOT_AT_SITE', `标签 ${tag} 当前不在发出站 ${from}，不能登记发出`, {
        tag,
        currentSite: object.site,
        status: object.status,
      })
    }
    if (!this.sites.has(from)) throw unprocessable('UNKNOWN_SITE', `未知的保管站 ${from}`)
    if (destination !== 'CARRIER' && !this.sites.has(destination)) {
      throw unprocessable('UNKNOWN_SITE', `未知的目的地 ${destination}`)
    }
    if (destination === 'CARRIER') {
      if (typeof tracking !== 'string' || tracking.trim() === '') {
        throw unprocessable('TRACKING_REQUIRED', '交承运人必须提供承运单号')
      }
      if (!this.shipments.has(tracking)) {
        throw conflict(
          'SHIPMENT_NOT_REGISTERED',
          `承运单 ${tracking} 尚未登记，需先登记收件地址和件号`,
        )
      }
      shipment = this.shipments.get(tracking)
      if (!shipment.tags.includes(tag)) {
        throw conflict('TAG_OUTSIDE_SHIPMENT', `标签 ${tag} 不在承运单 ${tracking} 中`)
      }
      if (!this.shipments.currentSiteRelease(shipment.tracking, tag, from)) {
        throw conflict(
          'SITE_RELEASE_NOT_CONFIRMED',
          `当前保管点 ${from} 尚未确认标签 ${tag} 可以交出寄送`,
          { site: from, tracking: shipment.tracking },
        )
      }
    } else if (typeof transfer !== 'string' || transfer.trim() === '') {
      throw unprocessable('TRANSFER_REQUIRED', '站间调拨必须提供交接编号')
    }
    const change = this.pickupChangeFor(tag)
    if (change && change.state === 'requested') {
      throw conflict('PICKUP_CHANGE_PENDING', '自取地点变更尚未获得接收站确认，不能按新地点发出')
    }
    // 已确认的改点只能发往新保管站，不能借调拨把物品送往别处。
    if (change && change.state === 'accepted' && destination !== change.toSite) {
      throw conflict(
        'PICKUP_CHANGE_TARGET_MISMATCH',
        `标签 ${tag} 已确认改往 ${change.toSite}，不能发往 ${destination}`,
        { change },
      )
    }
    const event = this.custody.record({
      ref: `SEND-${tag}-${Date.now()}-${++this.sequence}`,
      type: 'dispatch',
      site: from,
      destination,
      tracking: tracking ?? null,
      transfer: transfer ?? null,
      tags: [tag],
      at,
      by: by ?? null,
      note: note ?? null,
    })
    return {
      ...event,
      note: '发出方只回报离站；接到方必须另行确认收件，期间不能按站内可领处理',
    }
  }

  receive(tag, { site, tracking, transfer, at = isoNow(), by, note } = {}) {
    const target = asSite(site)
    if (!this.sites.has(target)) throw unprocessable('UNKNOWN_SITE', `未知的保管站 ${target}`)
    const change = this.pickupChangeFor(tag)
    if (change && change.state === 'accepted' && target !== change.toSite) {
      throw conflict(
        'PICKUP_CHANGE_TARGET_MISMATCH',
        `标签 ${tag} 已确认改往 ${change.toSite}，不能由 ${target} 作为新保管站收件`,
        { change },
      )
    }
    // 承运人报告的退回站不是认领凭据可以推断的。接收站与承运报告不一致时，
    // 必须有该退回站发出的实际交接记录，否则不能凭“新保管站已同意”改写保管事实。
    const carrierReturn = this.carrierReturnFor(tag)
    if (carrierReturn && carrierReturn.site && carrierReturn.site !== target) {
      const handedOver = this.custody.events.some(event =>
        event.type === 'dispatch' &&
        event.tags.includes(tag) &&
        event.site === carrierReturn.site &&
        event.destination === target &&
        (event.seq > carrierReturn.observedSeq ||
          (carrierReturn.hasObservedAt &&
            Date.parse(event.at) >= Date.parse(carrierReturn.observedAt))))
      if (!handedOver) {
        throw conflict(
          'CARRIER_RETURN_SITE_MISMATCH',
          `承运人报告标签 ${tag} 退回 ${carrierReturn.site}，${target} 尚未从该站接交`,
          { carrierReturnedSite: carrierReturn.site, receivingSite: target },
        )
      }
    }
    const carrierHolds = this.shipments.carrierHolds(tag)
    const event = this.custody.record({
      ref: `RECV-${tag}-${Date.now()}-${++this.sequence}`,
      type: 'stockReceipt',
      site: target,
      tracking: tracking ?? null,
      transfer: transfer ?? null,
      tags: [tag],
      at,
      by: by ?? null,
      note: note ?? null,
    }, { allowReceiptAtSite: Boolean(carrierHolds) })
    if (change && change.state === 'accepted' && target === change.toSite) {
      this.pickupChanges.set(change.id, {
        ...change,
        state: 'completed',
        completedAt: at,
        receiptRef: event.event.ref,
      })
    }
    if (tracking) {
      const shipment = this.shipments.has(tracking)
        ? this.shipments.get(tracking)
        : null
      if (shipment) {
        const split = shipment.splits.get(tag)
        if (split?.carrierReturn) {
          split.stationReceipt = {
            ref: event.event.ref,
            site: target,
            at: event.event.at,
          }
        }
      }
    }
    return {
      ...event,
      note: '接收站已确认实收；如仍在承运人处，仅凭承运退站报告不能代替本确认',
    }
  }

  carrierReturnFor(tag) {
    for (const shipment of this.shipments.shipments.values()) {
      if (!shipment.tags.includes(tag) || !shipment.carrier) continue
      const returned = shipment.carrier.returned.find(item => item.tag === tag)
      if (returned) {
        return { ...shipment.carrier, tag, site: returned.site, shipment }
      }
      if (shipment.carrier.state === 'returned_to_site' && shipment.carrier.site) {
        return { ...shipment.carrier, tag, site: shipment.carrier.site, shipment }
      }
    }
    return null
  }

  createShipment(input) {
    return this.shipments.create(input)
  }

  ensureShipment(tracking, { tags = [], originSite = null, dispatchRef = null, at } = {}) {
    if (this.shipments.has(tracking)) {
      const shipment = this.shipments.get(tracking)
      for (const tag of tags) {
        if (!shipment.tags.includes(tag) && this.custody.has(tag)) {
          shipment.tags.push(tag)
        }
      }
      return shipment
    }
    return this.shipments.create({
      tracking,
      tags,
      originSite,
      dispatchRef,
      at: at ?? isoNow(),
    })
  }

  recordCarrierReport(tracking, report, { at = isoNow() } = {}) {
    if (!this.shipments.has(tracking)) {
      this.ensureShipment(tracking, {
        tags: Array.isArray(report?.tags) ? report.tags.filter(tag => this.custody.has(tag)) : [],
        at,
      })
    }
    const shipment = this.shipments.get(tracking)
    for (const tag of Array.isArray(report?.tags) ? report.tags : []) {
      if (this.custody.has(tag) && !shipment.tags.includes(tag)) shipment.tags.push(tag)
    }
    return this.shipments.observeCarrier(tracking, report, { at })
  }

  async syncCarrier(tracking, { at = isoNow() } = {}) {
    if (!this.partner) {
      throw conflict('PARTNER_UNAVAILABLE', '未配置承运人对接方，无法拉取承运状态')
    }
    const report = await this.partner.getParcel(tracking)
    return this.recordCarrierReport(tracking, report, { at: report.observedAt ?? at })
  }

  intercept(tracking, options = {}) {
    if (!this.shipments.has(tracking)) {
      throw notFound('SHIPMENT_NOT_FOUND', `没有承运单号 ${tracking}`)
    }
    const shipment = this.shipments.get(tracking)
    const holding = shipment.carrier
    const result = this.shipments.intercept(tracking, options)
    return {
      ...result,
      carrierState: holding?.state ?? null,
      note: '揽收后拦件按在途处理；承运人确认退回且站方实收前，不能恢复站内领取',
    }
  }

  requestSplit(tracking, tags, options = {}) {
    const result = this.shipments.requestSplit(tracking, tags, options)
    return {
      ...result,
      requirements: [
        '承运人确认能拆回该件',
        '承运人报告退回的站与本地实收记录一致',
        '同包其它件继续按已承诺地址交付',
      ],
    }
  }

  confirmSiteRelease(tracking, tag, options = {}) {
    return this.shipments.confirmSiteRelease(tracking, tag, options)
  }

  /**
   * 寄回物主前的检查：承运单登记、当前保管点确认、收件人地址都要齐备。
   * 这里只生成“可寄”结论，不改变保管状态。
   */
  shippingReadiness(tracking, tag) {
    const shipment = this.shipments.get(tracking)
    if (!shipment.tags.includes(tag)) {
      throw conflict('TAG_OUTSIDE_SHIPMENT', `标签 ${tag} 不在承运单 ${tracking} 中`)
    }
    const object = this.custody.get(tag)
    const carrier = this.shipments.carrierHolds(tag)
    const hold = this.shipments.currentSiteRelease(tracking, tag, object.site)
    const delivery = this.shipments.committedDelivery(tracking, tag)
    const analysis = this.registry.analyseTag(object)
    const issues = []
    if (analysis.status !== 'confirmed') {
      issues.push({
        code: 'NOT_CONFIRMED',
        message: '该件尚无有效的物主认领许可',
        status: analysis.status,
      })
    }
    if (object.status !== 'at_site') {
      issues.push({
        code: 'NOT_AT_STATION',
        message: '物品当前不在站内，不能办理寄回',
        site: object.site,
        status: object.status,
      })
    }
    if (carrier) {
      issues.push({
        code: 'CARRIER_CUSTODY',
        message: '承运人仍报告持有该件，需先拦件或确认退回',
        tracking: carrier.shipment.tracking,
        state: carrier.state,
      })
    }
    if (!hold) {
      issues.push({
        code: 'SITE_RELEASE_NOT_CONFIRMED',
        message: '尚未取得当前保管点可交付的确认',
        site: object.site,
      })
    }
    if (!delivery) {
      issues.push({ code: 'NO_DELIVERY_COMMITMENT', message: '尚未登记收件地址' })
    }
    return {
      tracking,
      tag,
      ready: issues.length === 0,
      site: object.site,
      siteRelease: hold,
      delivery,
      issues,
    }
  }

  requestPickupSiteChange(tag, { claim, claimant, toSite, at = isoNow() } = {}) {
    const record = this.registry.getClaim(claim)
    if (record.claimant !== claimant) {
      throw notFound('CLAIM_NOT_FOUND', `没有主张编号 ${claim}`)
    }
    if (!record.tags.includes(tag)) {
      throw unprocessable('TAG_NOT_CLAIMED', `主张 ${claim} 不包含标签 ${tag}`)
    }
    if (!this.sites.has(toSite)) throw unprocessable('UNKNOWN_SITE', `未知的保管站 ${toSite}`)
    const object = this.custody.get(tag)
    if (object.status === 'released' || object.status === 'delivered') {
      throw conflict('ALREADY_RELEASED', `标签 ${tag} 已交付，不能更改自取地点`)
    }
    const pending = [...this.pickupChanges.values()]
      .find(change => change.tag === tag && change.state === 'requested')
    if (pending) {
      throw conflict('PICKUP_CHANGE_EXISTS', `标签 ${tag} 已有待确认的地点变更`, {
        change: clone(pending),
      })
    }
    const change = {
      id: `CHG-${++this.sequence}`,
      claim,
      claimant,
      tag,
      fromSite: object.site,
      toSite,
      requestedAt: at,
      state: 'requested',
      acceptedAt: null,
      acceptedBy: null,
      note: '新保管站明确接收后才生效；承运退回站不能由认领凭据推断',
    }
    this.pickupChanges.set(change.id, change)
    return clone(change)
  }

  acceptPickupSiteChange(changeId, { by, site, at = isoNow() } = {}) {
    const change = this.pickupChanges.get(changeId)
    if (!change) throw notFound('PICKUP_CHANGE_NOT_FOUND', `没有地点变更 ${changeId}`)
    if (change.state !== 'requested') {
      throw conflict('PICKUP_CHANGE_NOT_PENDING', `地点变更 ${changeId} 已是 ${change.state}`)
    }
    const target = asSite(site ?? change.toSite)
    if (target !== change.toSite) {
      throw unprocessable('WRONG_SITE', `地点变更申请的目标站是 ${change.toSite}`)
    }
    change.state = 'accepted'
    change.acceptedAt = at
    change.acceptedBy = by ?? null
    return clone(change)
  }

  rejectPickupSiteChange(changeId, { by, reason, at = isoNow() } = {}) {
    const change = this.pickupChanges.get(changeId)
    if (!change) throw notFound('PICKUP_CHANGE_NOT_FOUND', `没有地点变更 ${changeId}`)
    if (change.state !== 'requested') {
      throw conflict('PICKUP_CHANGE_NOT_PENDING', `地点变更 ${changeId} 已是 ${change.state}`)
    }
    change.state = 'rejected'
    change.rejectedAt = at
    change.rejectedBy = by ?? null
    change.reason = reason ?? null
    return clone(change)
  }

  pickupChangeFor(tag) {
    return [...this.pickupChanges.values()]
      .filter(change => change.tag === tag)
      .sort((a, b) => Date.parse(a.requestedAt) - Date.parse(b.requestedAt))
      .at(-1) ?? null
  }

  /** -------- 失物台案件视图 -------- */

  caseView(filter = {}) {
    const tag = filter.tag
    if (tag) {
      const view = this.staffObjectView(tag)
      return {
        ...view,
        whereIsItNow: this.whereIsItNow(tag),
        nextAction: this.nextAction(tag),
      }
    }
    return this.custody.list().map(object => ({
      tag: object.tag,
      whereIsItNow: this.whereIsItNow(object.tag),
      nextAction: this.nextAction(object.tag),
    }))
  }

  whereIsItNow(tag) {
    const object = this.custody.get(tag)
    const carrier = this.shipments.carrierHolds(tag)
    if (carrier) {
      return {
        party: 'carrier',
        tracking: carrier.shipment.tracking,
        state: carrier.state,
        returnedSite: carrier.site ?? null,
        note: '承运人报告退站仍需本地实收确认',
      }
    }
    if (object.status === 'in_transit') {
      return {
        party: 'in_transit',
        from: object.fromSite,
        destination: object.destination,
        tracking: object.tracking,
        transfer: object.transfer,
        note: '发出方已回报离站；等待接到方实收',
      }
    }
    if (object.status === 'at_site') {
      return { party: 'station', site: object.site }
    }
    return { party: object.status, site: null }
  }

  nextAction(tag) {
    const object = this.custody.get(tag)
    const analysis = this.registry.analyseTag(object)
    const carrier = this.shipments.carrierHolds(tag)
    const change = this.pickupChangeFor(tag)
    if (object.status === 'released' || object.status === 'delivered') {
      return { action: 'closed', message: '该件已交付' }
    }
    if (carrier) {
      return {
        action: 'follow_carrier',
        tracking: carrier.shipment.tracking,
        message: '继续向承运人核实并拦件；未确认退回并实收前不能站内交付',
      }
    }
    if (object.status === 'in_transit') {
      return {
        action: 'await_receipt',
        destination: object.destination,
        message: '等待接到方确认实收',
      }
    }
    if (analysis.status === 'suspended_conflict') {
      return {
        action: 'review_conflict',
        tags: [tag],
        message: '同一件有互相冲突的待核证据，暂停该件交付；同组其它已核件可先办',
      }
    }
    if (change && change.state === 'requested') {
      return {
        action: 'confirm_pickup_change',
        change,
        message: '等待新保管站确认接收地点变更',
      }
    }
    if (change && change.state === 'accepted' && change.toSite !== object.site) {
      return {
        action: 'transfer_for_pickup_change',
        targetSite: change.toSite,
        message: '新保管站已确认接收，需先调拨并由接收站实收',
      }
    }
    const siteRelease = [...this.shipments.shipments.values()]
      .map(shipment => ({
        shipment,
        hold: this.shipments.currentSiteRelease(shipment.tracking, tag, object.site),
      }))
      .find(item => item.hold)
    if (analysis.status === 'confirmed') {
      return {
        action: 'release',
        holders: analysis.holders,
        currentSiteRelease: siteRelease
          ? { tracking: siteRelease.shipment.tracking, ...siteRelease.hold }
          : null,
        message: siteRelease
          ? '已有有效许可，当前保管点也已确认可交付'
          : '已有有效许可；站内领取可直接办，寄回需先取得当前保管点确认',
      }
    }
    return {
      action: 'await_claim',
      message: '尚无有效认领，继续保管',
    }
  }

  status() {
    return {
      objects: this.custody.list().length,
      claims: this.registry.listClaims().length,
      confirmedTags: this.custody.list()
        .filter(object => this.registry.analyseTag(object).status === 'confirmed')
        .map(object => object.tag),
      suspendedTags: this.custody.list()
        .filter(object => this.registry.analyseTag(object).status === 'suspended_conflict')
        .map(object => object.tag),
      carrierTags: this.custody.list()
        .filter(object => this.shipments.carrierHolds(object.tag))
        .map(object => object.tag),
    }
  }
}
