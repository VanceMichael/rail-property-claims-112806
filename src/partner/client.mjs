import { conflict } from '../domain/errors.mjs'

export class PartnerClient {
  constructor({ baseUrl, token = null, timeoutMs = 5000, fetchImpl = fetch } = {}) {
    if (!baseUrl) throw new TypeError('PartnerClient 需要 baseUrl')
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.token = token
    this.timeoutMs = timeoutMs
    this.fetch = fetchImpl
  }

  async request(method, path, body) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    const headers = { accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (this.token) headers.authorization = `Bearer ${this.token}`
    try {
      const response = await this.fetch(this.baseUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      let payload = null
      if (text) {
        try {
          payload = JSON.parse(text)
        } catch {
          payload = { raw: text }
        }
      }
      if (!response.ok) {
        throw conflict('PARTNER_ERROR', '承运人对接方返回错误', {
          status: response.status,
          path,
          response: payload,
        })
      }
      return payload
    } catch (error) {
      if (error.name === 'AbortError') {
        throw conflict('PARTNER_TIMEOUT', `承运人对接超时: ${path}`)
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  async health() {
    return this.request('GET', '/health')
  }

  async getParcel(tracking) {
    return this.request('GET', `/carrier/parcels/${encodeURIComponent(tracking)}`)
  }

  async listRequests() {
    return this.request('GET', '/__simulation/requests')
  }

  async resetSimulation() {
    return this.request('POST', '/__simulation/reset')
  }
}

export function createPartnerClientFromEnv(env = process.env) {
  const baseUrl = env.PARTNER_URL
  if (!baseUrl) return null
  return new PartnerClient({
    baseUrl,
    token: env.PARTNER_TOKEN ?? null,
    timeoutMs: Number(env.PARTNER_TIMEOUT_MS ?? 5000),
  })
}
