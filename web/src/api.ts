export interface Result<T> {
  code: string
  message?: string
  data: T
}
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message || '请求失败（' + status + '）')
  }
}
export const errorText = (error: unknown) =>
  error instanceof ApiError ? error.message : '连接失败，请检查服务或网络。'

// v1 endpoints may return uint64 IDs as JSON numbers. Preserve the decimal source before
// an unsafe integer is rounded, and fail closed on runtimes without JSON context.
export function parseJSON<T>(raw: string): T {
  return JSON.parse(raw, (key, value, context?: { source?: string }) => {
    if (typeof value === 'number' && (key === 'id' || key.endsWith('_id'))) {
      if (Number.isSafeInteger(value)) return String(value)
      if (context?.source && /^[0-9]+$/.test(context.source)) return context.source
      throw new Error('浏览器无法准确读取资源 ID')
    }
    return value
  })
}
export const sessionsPath = (project: string) => '/projects/' + project + '/trace-sessions'

export class Api {
  constructor(
    private readonly token = '',
    readonly expire = () => {},
  ) {}

  async request(
    path: string,
    signal: AbortSignal,
    body?: unknown,
    method = body ? 'POST' : 'GET',
    stream = false,
    idempotencyKey?: string,
  ) {
    const headers = new Headers({ Accept: stream ? 'text/event-stream' : 'application/json' })
    if (this.token) headers.set('Authorization', 'Bearer ' + this.token)
    if (body) headers.set('Content-Type', 'application/json')
    if (idempotencyKey) headers.set('Idempotency-Key', idempotencyKey)
    const response = await fetch('/api/v1' + path, {
      method,
      headers,
      cache: 'no-store',
      redirect: 'error',
      body: body ? JSON.stringify(body) : undefined,
      signal: stream ? signal : AbortSignal.any([signal, AbortSignal.timeout(18000)]),
    })
    signal.throwIfAborted()
    if (!response.ok) {
      if (this.token && response.status === 401) this.expire()
      const info = await response.json().catch(() => ({}))
      throw new ApiError(response.status, info.code, info.message)
    }
    return response
  }

  async json<T>(
    path: string,
    signal: AbortSignal,
    body?: unknown,
    method?: string,
    idempotencyKey?: string,
  ) {
    const response = await this.request(path, signal, body, method, false, idempotencyKey)
    if (response.status === 204) return { code: 'SUCCESS', data: undefined as T }
    const result = parseJSON<Result<T>>(await response.text())
    signal.throwIfAborted()
    if (result.code !== 'SUCCESS' && result.code !== 'INSUFFICIENT_EVIDENCE')
      throw new ApiError(response.status, result.code, result.message)
    return result
  }
}
