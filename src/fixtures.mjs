import { readFile } from 'node:fs/promises'

export const DEFAULT_INTAKE_URL = new URL('../fixtures/intake.json', import.meta.url)
export const DEFAULT_CLAIMS_URL = new URL('../fixtures/claims.json', import.meta.url)

async function readJson(file, label) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    error.message = `无法读取${label}: ${error.message}`
    throw error
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    error.message = `${label}不是有效 JSON: ${error.message}`
    throw error
  }
}

export async function loadFixtures({
  intake = DEFAULT_INTAKE_URL,
  claims = DEFAULT_CLAIMS_URL,
} = {}) {
  const [intakeData, claimsData] = await Promise.all([
    readJson(intake, '站点实物资料'),
    readJson(claims, '认领资料'),
  ])
  validateShape(intakeData, claimsData)
  return { intake: intakeData, claims: claimsData }
}

function validateShape(intake, claims) {
  if (!intake || typeof intake !== 'object') throw new TypeError('intake 必须是对象')
  if (!Array.isArray(intake.objects)) throw new TypeError('intake.objects 必须是数组')
  if (!Array.isArray(intake.sites)) throw new TypeError('intake.sites 必须是数组')
  if (!Array.isArray(intake.pairs)) throw new TypeError('intake.pairs 必须是数组')
  if (!Array.isArray(intake.custodyEvents)) throw new TypeError('intake.custodyEvents 必须是数组')
  if (!Array.isArray(claims)) throw new TypeError('claims 必须是数组')

  const tags = new Set()
  for (const object of intake.objects) {
    if (!object || typeof object.tag !== 'string' || !object.tag) {
      throw new TypeError('每件实物必须有 tag')
    }
    if (tags.has(object.tag)) throw new TypeError(`重复的实物标签: ${object.tag}`)
    tags.add(object.tag)
    if (!intake.sites.includes(object.site)) {
      throw new TypeError(`标签 ${object.tag} 的站点 ${object.site} 不在 sites 中`)
    }
  }
  for (const pair of intake.pairs) {
    if (!pair || !Array.isArray(pair.tags) || pair.tags.length < 2) {
      throw new TypeError('配套物件必须包含至少两个标签')
    }
    for (const tag of pair.tags) {
      if (!tags.has(tag)) throw new TypeError(`配套物件引用了未知标签: ${tag}`)
    }
  }
  for (const event of intake.custodyEvents) {
    if (!event || typeof event.ref !== 'string' || typeof event.type !== 'string') {
      throw new TypeError('保管事件必须有 ref 和 type')
    }
    if (!Array.isArray(event.tags) || event.tags.length === 0) {
      throw new TypeError(`保管事件 ${event.ref} 必须包含标签`)
    }
    for (const tag of event.tags) {
      if (!tags.has(tag)) throw new TypeError(`保管事件 ${event.ref} 引用了未知标签: ${tag}`)
    }
  }
}
