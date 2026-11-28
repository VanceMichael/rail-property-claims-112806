import { conflict, notFound, unprocessable } from './errors.mjs'
import { clone, compareTime, isoNow, unique } from './util.mjs'

/**
 * 配套物件登记。标签永远保持独立；只有带凭据的核实记录才形成“一组”。
 * 相同旅程、相似描述或同一乘客主张都不会自动建组。
 */
export class PairRegistry {
  constructor(pairs = []) {
    this.pairs = new Map()
    for (const pair of pairs) this.add(pair, { source: 'fixture' })
  }

  add(input, { source = 'staff' } = {}) {
    if (!input || typeof input !== 'object') {
      throw unprocessable('INVALID_PAIR', '配套记录必须是对象')
    }
    const tags = Array.isArray(input.tags)
      ? unique(input.tags.map(tag => {
          if (typeof tag !== 'string' || tag.trim() === '') {
            throw unprocessable('INVALID_PAIR', '配套记录的标签必须是非空字符串')
          }
          return tag.trim()
        }))
      : []
    if (tags.length < 2) throw unprocessable('INVALID_PAIR', '配套记录至少包含两个不同标签')
    const key = typeof input.key === 'string' && input.key.trim()
      ? input.key.trim()
      : `PAIR-${this.pairs.size + 1}`
    const verified = input.verified === true
    // 已核实的配套只能经过新的核实记录；不能凭相似描述把同一标签并入另一组。
    const overlappingVerified = [...this.pairs.values()].filter(pair =>
      pair.verified && pair.tags.some(tag => tags.includes(tag)))
    if (verified && overlappingVerified.length > 0 && input.allowOverlap !== true) {
      throw conflict(
        'PAIR_TAG_ALREADY_VERIFIED',
        '这些标签已有核实的配套记录；需要先撤销或由失物台明确确认新的组合',
        { existing: overlappingVerified.map(pair => pair.key) },
      )
    }
    if (this.pairs.has(key)) throw conflict('PAIR_EXISTS', `配套记录 ${key} 已存在`)
    const evidence = input.evidence ?? input.proof ?? null
    if (verified && (typeof evidence !== 'string' || evidence.trim() === '')) {
      throw unprocessable('PAIR_EVIDENCE_REQUIRED', '核实配套关系必须提供凭据')
    }
    const pair = {
      key,
      tags,
      verified,
      evidence: typeof evidence === 'string' ? evidence.trim() : null,
      verifiedAt: verified ? (input.verifiedAt ?? isoNow()) : null,
      verifiedBy: input.verifiedBy ?? null,
      source,
      createdAt: input.createdAt ?? isoNow(),
    }
    this.pairs.set(key, pair)
    return clone(pair)
  }

  verify(key, { evidence, by, at = isoNow() } = {}) {
    const pair = this.get(key)
    if (typeof evidence !== 'string' || evidence.trim() === '') {
      throw unprocessable('PAIR_EVIDENCE_REQUIRED', '核实配套关系必须提供凭据')
    }
    pair.verified = true
    pair.evidence = evidence.trim()
    pair.verifiedAt = at
    pair.verifiedBy = by ?? null
    return clone(pair)
  }

  get(key) {
    const pair = this.pairs.get(key)
    if (!pair) throw notFound('PAIR_NOT_FOUND', `没有配套记录 ${key}`)
    return pair
  }

  list({ verifiedOnly = false } = {}) {
    return [...this.pairs.values()]
      .filter(pair => !verifiedOnly || pair.verified)
      .map(clone)
  }

  groupsFor(tag) {
    return [...this.pairs.values()].filter(pair => pair.verified && pair.tags.includes(tag))
  }

  verifiedGroup(key) {
    const pair = this.get(key)
    return pair.verified ? clone(pair) : null
  }

  /** 某主张对一组配套件的许可：组必须核实，且组内每一件都确认给同一主张。 */
  groupPermit(pairKey, claimKey, custody, registry) {
    const pair = this.get(pairKey)
    if (!pair.verified) {
      return {
        allowed: false,
        reason: 'PAIR_NOT_VERIFIED',
        message: '配套关系没有凭据，标签保持独立',
      }
    }
    const members = pair.tags.map(tag => {
      const object = custody.get(tag)
      const analysis = registry.analyseTag(object)
      return { tag, object, analysis }
    })
    const blocked = members.filter(item => item.analysis.status !== 'confirmed')
    if (blocked.length > 0) {
      return {
        allowed: false,
        reason: members.some(item => item.analysis.status === 'suspended_conflict')
          ? 'CONFLICT_HOLD'
          : 'GROUP_NOT_CONFIRMED',
        blocked: blocked.map(item => ({ tag: item.tag, status: item.analysis.status })),
        message: '组内不是每一件都有有效许可；已核件可先单独办理',
        members,
      }
    }
    const claims = unique(members.map(item => item.analysis.holderClaimKey))
    if (claims.length !== 1 || (claimKey !== undefined && claims[0] !== claimKey)) {
      return {
        allowed: false,
        reason: 'GROUP_NOT_SAME_CLAIM',
        claims,
        message: '配套件不是确认给同一份主张',
        members,
      }
    }
    const sites = unique(members.map(item => item.object.site))
    if (sites.length !== 1) {
      return {
        allowed: false,
        reason: 'GROUP_NOT_AT_SAME_SITE',
        sites: members.map(item => ({ tag: item.tag, site: item.object.site })),
        message: '配套件不在同一保管站，不能整组领取',
        members,
      }
    }
    return { allowed: true, claim: claims[0], site: sites[0], members }
  }

  newestVerifiedGroup(tags) {
    const sorted = [...this.pairs.values()]
      .filter(pair => pair.verified && sameMembers(pair.tags, tags))
      .sort((a, b) => compareTime(a.verifiedAt, b.verifiedAt))
    return sorted.at(-1) ? clone(sorted.at(-1)) : null
  }
}

function sameMembers(left, right) {
  const a = unique(left).sort()
  const b = unique(right).sort()
  return a.length === b.length && a.every((value, index) => value === b[index])
}
