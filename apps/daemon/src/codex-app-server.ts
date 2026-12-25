import { spawn } from 'node:child_process'

/** A start of `codex` past this is given up. */
const TIMEOUT_MS = 10_000

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Start `codex app-server`, ask it one thing, and stop it. Rejects on any failure. */
export function askCodex(
  env: Readonly<Record<string, string | undefined>>,
  request: { readonly method: string; readonly params?: object },
  timeoutMs = TIMEOUT_MS,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server'], { env: { ...env }, stdio: ['pipe', 'pipe', 'ignore'] })
    const settle = (act: () => void) => {
      clearTimeout(timer)
      child.kill()
      act()
    }
    const timer = setTimeout(() => settle(() => reject(new Error('codex app-server did not answer in time'))), timeoutMs)
    child.on('error', (error) => settle(() => reject(error)))
    child.on('exit', () => settle(() => reject(new Error('codex app-server ended before it answered'))))
    child.stdin.on('error', () => undefined)

    const ask = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`)
    let pending = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        let message: unknown
        try { message = JSON.parse(line) } catch { continue }
        if (!isRecord(message) || message['id'] !== 2) continue
        const { result, error } = message
        settle(() => error === undefined ? resolve(result) : reject(new Error(`codex refused the read: ${JSON.stringify(error)}`)))
      }
    })
    ask({ id: 1, method: 'initialize', params: { clientInfo: { name: 'positronic', title: null, version: '0' } } })
    ask({ method: 'initialized' })
    ask({ id: 2, ...request })
  })
}
