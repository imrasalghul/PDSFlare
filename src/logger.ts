import type { Request, Response, NextFunction } from 'express'

// Never forward whole requests, JWTs, PLC keys, mail or authorization headers
// to Worker logs. PDS callers supply an optional context and a fixed message.
export function createLogger(name: string) {
  const emit =
    (level: 'debug' | 'info' | 'warn' | 'error') => (context: unknown, message?: string) => {
      if (level === 'debug' || (level === 'info' && process.env.LOG_ENABLED !== 'true')) return
      const error =
        context && typeof context === 'object' && 'err' in context ? context.err : context
      const detail =
        process.env.PDS_LOCAL_DIAGNOSTICS === 'true' && error instanceof Error
          ? error.stack
          : undefined
      console[level]({
        name,
        message: message ?? (typeof context === 'string' ? context : 'PDS event'),
        error: error instanceof Error ? error.name : undefined,
        detail,
      })
    }
  return {
    level: 'info',
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
    fatal: emit('error'),
    trace: emit('debug'),
    child: () => createLogger(name),
  }
}
export const subsystemLogger = createLogger
export const httpLogger = createLogger('pds:http')
export function loggerMiddleware(req: Request, res: Response, next: NextFunction) {
  Object.assign(req, { log: httpLogger })
  Object.assign(res, { log: httpLogger })
  next()
}
