import { conflict, notFound, unprocessable } from './errors.mjs'
import { clone, compareTime, isoNow, normaliseKey, randomId, unique } from './util.mjs'

const DECISION_STATES = new Set(['confirmed', 'under_review', 'rejected', 'revoked'])
const DELEGATION_STATES = new Set(['valid', 'revoked'])

function requiredText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw unprocessable('INVALID_FIELD', `缺少字段 ${field}`)
  }
  return value.trim()
}

function proofValue(value) {
  return typeof value === 'string' ? value.trim() : null
}

/**
 * 主张、决定和委托的账本。
 *
 * 一份主张只是乘客的说法；确认决定才形成许可。决定和委托都可被后续记录替换，
 * 被替换的记录不再有效。许可证始终按单个实物标签计算，只有经过凭据核实的配套
 * 关系才会另外形成一组。
 */
export class ClaimRegistry {
  constructor({ claims = [], decisions = [], delegations = [] } = {}) {
    this.claims = new Map()
    this.decisions = new Map()
    this.delegations = new Map()
    this.sequence = 0
    for (const claim of claims) this.addClaim(claim)
    const sortedDecisions = [...decisions].sort((a, b) => compareTime(a.at, b.at))
    for (const decision of sortedDecisions) this.addDecision(decision)
    const sortedDelegations = [...delegations].sort((a, b) => compareTime(a.at, b.at))
    for (const delegation of sortedDelegations) this.addDelegation(delegation)
  }

  nextSeq() {
    return ++this.sequence
  }

  addClaim(input, { source = 'fixture' } = {}) {
    if (!input || typeof input !== 'object') {
      throw unprocessable('INVALID_CLAIM', '主张必须是对象')
    }
    const claimant = requiredText(input.claimant, 'claimant')
    const journey = requiredText(input.journey, 'journey')
    if (!Array.isArray(input.tags) || input.tags.length === 0) {
      throw unprocessable('INVALID_CLAIM', '主张必须包含至少一个标签')
    }
    const tags = unique(input.tags.map(tag => requiredText(tag, 'tags[]')))
    const proofs = {}
    if (input.proofs !== undefined) {
      if (input.proofs === null || typeof input.proofs !== 'object' || Array.isArray(input.proofs)) {
        throw unprocessable('INVALID_CLAIM', 'proofs 必须是对象')
      }
      for (const [tag, detail] of Object.entries(input.proofs)) {
        if (!tags.includes(tag)) {
          throw unprocessable('INVALID_CLAIM', `proofs 包含未主张的标签 ${tag}`)
        }
        const value = proofValue(detail)
        if (value === null) {
          throw unprocessable('INVALID_CLAIM', `标签 ${tag} 的描述必须是字符串`)
        }
        proofs[tag] = value
      }
    }
    const key = input.key ? requiredText(input.key, 'key') : randomId('CLM')
    if (this.claims.has(key)) throw conflict('CLAIM_EXISTS', `主张编号 ${key} 已存在`)
    const state = input.state ?? 'active'
    if (!['active', 'withdrawn'].includes(state)) {
      throw unprocessable('INVALID_CLAIM', `未知的主张状态: ${state}`)
    }
    const claim = {
      key,
      claimant,
      journey,
      tags,
      proofs,
      contact: input.contact ?? null,
      purpose: input.purpose ?? null,
      pickupSite: input.pickupSite ?? null,
      state,
      source,
      createdAt: input.createdAt ?? isoNow(),
      seq: this.nextSeq(),
    }
    this.claims.set(key, claim)
    return clone(claim)
  }

  getClaim(key) {
    const claim = this.claims.get(normaliseKey(key))
    if (!claim) throw notFound('CLAIM_NOT_FOUND', `没有主张编号 ${key}`)
    return claim
  }

  hasClaim(key) {
    return this.claims.has(key)
  }

  listClaims({ claimant } = {}) {
    return [...this.claims.values()]
      .filter(claim => claimant === undefined || claim.claimant === claimant)
  }

  withdrawClaim(key, claimant) {
    const claim = this.getClaim(key)
    if (claim.claimant !== claimant) throw notFound('CLAIM_NOT_FOUND', `没有主张编号 ${key}`)
    if (claim.state === 'withdrawn') return clone(claim)
    claim.state = 'withdrawn'
    claim.withdrawnAt = isoNow()
    return clone(claim)
  }

  addDecision(input) {
    if (!input || typeof input !== 'object') {
      throw unprocessable('INVALID_DECISION', '决定必须是对象')
    }
    const claim = this.getClaim(requiredText(input.claim, 'claim'))
    const tag = requiredText(input.tag, 'tag')
    if (!claim.tags.includes(tag)) {
      throw unprocessable('INVALID_DECISION', `主张 ${claim.key} 未包含标签 ${tag}`)
    }
    const state = requiredText(input.state, 'state')
    if (!DECISION_STATES.has(state)) {
      throw unprocessable('INVALID_DECISION', `未知的决定状态: ${state}`)
    }
    const key = input.key ? requiredText(input.key, 'key') : randomId('DEC')
    if (this.decisions.has(key)) throw conflict('DECISION_EXISTS', `决定编号 ${key} 已存在`)
    let replaces = null
    if (input.replaces !== undefined && input.replaces !== null) {
      replaces = requiredText(input.replaces, 'replaces')
      const target = this.decisions.get(replaces)
      if (!target) throw unprocessable('INVALID_REPLACEMENT', `被替换的决定 ${replaces} 不存在`)
      if (target.claim !== claim.key || target.tag !== tag) {
        throw unprocessable('INVALID_REPLACEMENT', '只能在同主张同标签内替换决定')
      }
    }
    const decision = {
      key,
      claim: claim.key,
      tag,
      state,
      at: input.at ?? isoNow(),
      replaces,
      note: input.note ?? null,
      by: input.by ?? null,
      seq: this.nextSeq(),
    }
    this.decisions.set(key, decision)
    return clone(decision)
  }

  addDelegation(input) {
    if (!input || typeof input !== 'object') {
      throw unprocessable('INVALID_DELEGATION', '委托必须是对象')
    }
    const claim = this.getClaim(requiredText(input.claim, 'claim'))
    const delegate = requiredText(input.delegate, 'delegate')
    const tags = Array.isArray(input.tags)
      ? unique(input.tags.map(tag => requiredText(tag, 'tags[]')))
      : []
    for (const tag of tags) {
      if (!claim.tags.includes(tag)) {
        throw unprocessable('INVALID_DELEGATION', `标签 ${tag} 不在主张 ${claim.key} 中`)
      }
    }
    const state = requiredText(input.state ?? 'valid', 'state')
    if (!DELEGATION_STATES.has(state)) {
      throw unprocessable('INVALID_DELEGATION', `未知的委托状态: ${state}`)
    }
    const key = input.key ? requiredText(input.key, 'key') : randomId('DEL')
    if (this.delegations.has(key)) throw conflict('DELEGATION_EXISTS', `委托编号 ${key} 已存在`)
    let replaces = null
    if (input.replaces !== undefined && input.replaces !== null) {
      replaces = requiredText(input.replaces, 'replaces')
      const target = this.delegations.get(replaces)
      if (!target) throw unprocessable('INVALID_REPLACEMENT', `被替换的委托 ${replaces} 不存在`)
      if (target.claim !== claim.key) {
        throw unprocessable('INVALID_REPLACEMENT', '只能替换同一主张下的委托')
      }
    }
    const delegation = {
      key,
      claim: claim.key,
      delegate,
      tags,
      state,
      at: input.at ?? isoNow(),
      replaces,
      note: input.note ?? null,
      by: input.by ?? null,
      seq: this.nextSeq(),
    }
    this.delegations.set(key, delegation)
    return clone(delegation)
  }

  replacedKeys(map) {
    const replaced = new Set()
    for (const item of map.values()) {
      if (item.replaces) replaced.add(item.replaces)
    }
    return replaced
  }

  activeDecisions() {
    const replaced = this.replacedKeys(this.decisions)
    return [...this.decisions.values()].filter(item => !replaced.has(item.key))
  }

  activeDelegations() {
    const replaced = this.replacedKeys(this.delegations)
    return [...this.delegations.values()].filter(item => !replaced.has(item.key))
  }

  decisionFor(claimKey, tag) {
    const candidates = this.activeDecisions()
      .filter(item => item.claim === claimKey && item.tag === tag)
      .sort((a, b) => compareTime(a.at, b.at) || a.seq - b.seq)
    return candidates.at(-1) ?? null
  }

  decisionsForClaim(claimKey) {
    return [...this.decisions.values()]
      .filter(item => item.claim === claimKey)
      .sort((a, b) => compareTime(a.at, b.at) || a.seq - b.seq)
      .map(clone)
  }

  delegationsForClaim(claimKey) {
    const active = this.activeDelegations()
      .filter(item => item.claim === claimKey)
      .sort((a, b) => compareTime(a.at, b.at) || a.seq - b.seq)
    return active.map(clone)
  }

  effectiveDelegations(claimKey) {
    return this.activeDelegations()
      .filter(item => item.claim === claimKey && item.state === 'valid')
      .sort((a, b) => compareTime(a.at, b.at) || a.seq - b.seq)
  }

  delegatedTags(claimKey, delegate) {
    const tags = []
    for (const item of this.effectiveDelegations(claimKey)) {
      if (item.delegate === delegate) tags.push(...item.tags)
    }
    return unique(tags)
  }

  hasActiveDelegation(claimKey, delegate, tag) {
    return this.effectiveDelegations(claimKey).some(item =>
      item.delegate === delegate && item.tags.includes(tag))
  }

  evidenceFor(claim, tag, object) {
    if (!claim || claim.state === 'withdrawn') {
      return { matches: false, journeyMatch: false, proofMatch: false, claim }
    }
    if (!claim.tags.includes(tag)) {
      return { matches: false, journeyMatch: false, proofMatch: false, claim }
    }
    const journeyMatch = typeof claim.journey === 'string' &&
      typeof object.journey === 'string' && claim.journey === object.journey
    const supplied = proofValue(claim.proofs?.[tag])
    const expected = typeof object.keyPrivate === 'string' ? object.keyPrivate.trim() : null
    const proofMatch = supplied !== null && expected !== null && supplied === expected
    return {
      claim,
      journeyMatch,
      proofMatch,
      matches: journeyMatch && proofMatch,
      suppliedProof: supplied,
      expectedProof: expected,
      decision: this.decisionFor(claim.key, tag),
    }
  }

  /**
   * 对单件实物汇总所有主张。只有“联程标识与私密识别点均相符”的说法才算候选证据。
   * 待核冲突只会暂停仍有争议的那一件；同组其它已核件仍可单独办理。
   */
  analyseTag(object) {
    const evidence = []
    for (const claim of this.claims.values()) {
      if (!claim.tags.includes(object.tag)) continue
      const row = this.evidenceFor(claim, object.tag, object)
      const decision = row.decision
      const decisionState = decision?.state ?? 'none'
      const rejected = decisionState === 'rejected' || decisionState === 'revoked'
      const confirmed = decisionState === 'confirmed' && row.matches
      const pending = claim.state === 'active' && row.matches && !rejected && !confirmed
      evidence.push({
        claimKey: claim.key,
        claimant: claim.claimant,
        journeyMatch: row.journeyMatch,
        proofMatch: row.proofMatch,
        matches: row.matches,
        decisionKey: decision?.key ?? null,
        decisionState,
        decisionAt: decision?.at ?? null,
        rejected,
        confirmed,
        pending,
        withdrawn: claim.state === 'withdrawn',
      })
    }
    const matching = evidence.filter(row => row.matches)
    const confirmedRows = matching.filter(row => row.confirmed)
    const pendingRows = matching.filter(row => row.pending)
    const rejectedRows = evidence.filter(row => row.rejected)
    const confirmedClaimants = unique(confirmedRows.map(row => row.claimant))
    const pendingClaimants = unique(pendingRows.map(row => row.claimant))

    let status = 'unclaimed'
    let conflictInfo = null
    let winner = null
    if (evidence.length === 0) {
      status = 'unclaimed'
    } else if (matching.length === 0) {
      status = evidence.some(row => row.rejected) ? 'rejected' : 'no_match'
    } else if (confirmedClaimants.length > 1) {
      status = 'suspended_conflict'
      conflictInfo = {
        code: 'CONFIRMED_CONFLICT',
        claimants: confirmedClaimants,
        claimKeys: unique(confirmedRows.map(row => row.claimKey)),
        message: '同一标签存在互相冲突的确认决定，暂停交付',
      }
    } else if (confirmedClaimants.length === 1) {
      status = 'confirmed'
      const claimKeys = unique(confirmedRows
        .filter(row => row.claimant === confirmedClaimants[0])
        .map(row => row.claimKey))
      const candidates = claimKeys.map(key => this.getClaim(key))
      candidates.sort((a, b) => {
        const decisionA = confirmedRows.find(row => row.claimKey === a.key)
        const decisionB = confirmedRows.find(row => row.claimKey === b.key)
        return compareTime(decisionA?.decisionAt, decisionB?.decisionAt) ||
          a.seq - b.seq
      })
      winner = candidates.at(-1)
    } else if (pendingClaimants.length > 1) {
      status = 'suspended_conflict'
      conflictInfo = {
        code: 'PENDING_CONFLICT',
        claimants: pendingClaimants,
        claimKeys: unique(pendingRows.map(row => row.claimKey)),
        message: '两人对同一标签提交了互相冲突且均待核的证据，暂停这一件交付',
      }
    } else if (pendingClaimants.length === 1) {
      status = 'awaiting_review'
      winner = null
    } else if (rejectedRows.length > 0) {
      status = 'rejected'
    } else {
      status = 'no_match'
    }

    let holders = []
    if (status === 'confirmed' && winner) {
      holders = [{ type: 'claimant', id: winner.claimant, claim: winner.key }]
      for (const delegation of this.effectiveDelegations(winner.key)) {
        if (delegation.tags.includes(object.tag)) {
          holders.push({
            type: 'delegate',
            id: delegation.delegate,
            claim: winner.key,
            delegation: delegation.key,
            tags: delegation.tags,
          })
        }
      }
    }

    return {
      tag: object.tag,
      status,
      conflict: conflictInfo,
      winnerClaim: winner ? clone(winner) : null,
      holderClaimKey: winner?.key ?? null,
      holders,
      evidence: evidence.map(row => ({
        ...row,
        claim: clone(this.claims.get(row.claimKey)),
      })),
      matchingClaimKeys: unique(matching.map(row => row.claimKey)),
      pendingClaimKeys: unique(pendingRows.map(row => row.claimKey)),
      confirmedClaimKeys: unique(confirmedRows.map(row => row.claimKey)),
      rejectedClaimKeys: unique(rejectedRows.map(row => row.claimKey)),
    }
  }

  /** 某主张对某标签是否被确认，且当前没有别的确认人。 */
  isConfirmedClaim(claimKey, tag, object) {
    const analysis = this.analyseTag(object)
    return analysis.status === 'confirmed' && analysis.holderClaimKey === claimKey
  }

  permitFor(claimKey, tag, object) {
    const analysis = this.analyseTag(object)
    if (analysis.status !== 'confirmed' || analysis.holderClaimKey !== claimKey) {
      return { allowed: false, reason: analysis.status, analysis }
    }
    return {
      allowed: true,
      analysis,
      holders: analysis.holders.filter(holder =>
        holder.type === 'claimant' || holder.claim === claimKey),
    }
  }

  claimantTags(claimant) {
    return unique(this.listClaims({ claimant }).flatMap(claim => claim.tags))
  }
}
