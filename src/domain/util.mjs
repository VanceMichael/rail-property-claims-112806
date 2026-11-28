import { createHash, randomUUID } from 'node:crypto'

export function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

export function unique(values) {
  return [...new Set(values)]
}

export function asArray(value) {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

export function timeValue(value) {
  if (typeof value !== 'string') return Number.NaN
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? Number.NaN : parsed
}

export function compareTime(a, b) {
  const left = timeValue(a)
  const right = timeValue(b)
  if (Number.isNaN(left) || Number.isNaN(right)) return 0
  return left - right
}

export function isoNow() {
  return new Date().toISOString()
}

export function opaqueId(prefix, ...parts) {
  const digest = createHash('sha256').update(parts.join('\u0000')).digest('hex')
  return `${prefix}-${digest.slice(0, 12)}`
}

export function randomId(prefix) {
  return `${prefix}-${randomUUID()}`
}

export function normaliseKey(value) {
  return typeof value === 'string' ? value.trim() : ''
}

export function sameTags(left, right) {
  const a = unique(left).sort()
  const b = unique(right).sort()
  return a.length === b.length && a.every((tag, index) => tag === b[index])
}

export function isSubset(subset, superset) {
  const set = new Set(superset)
  return subset.every(value => set.has(value))
}
