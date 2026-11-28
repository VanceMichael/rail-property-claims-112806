export class DomainError extends Error {
  constructor(code, message, status = 409, details = undefined) {
    super(message)
    this.name = 'DomainError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export function badRequest(code, message, details) {
  return new DomainError(code, message, 400, details)
}

export function notFound(code, message, details) {
  return new DomainError(code, message, 404, details)
}

export function forbidden(code, message, details) {
  return new DomainError(code, message, 403, details)
}

export function conflict(code, message, details) {
  return new DomainError(code, message, 409, details)
}

export function unprocessable(code, message, details) {
  return new DomainError(code, message, 422, details)
}
