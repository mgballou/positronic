import type { InstanceId } from './primitives.js'

export interface AskPolicyInstance {
  readonly id: InstanceId
  readonly clientTag?: string
  readonly asksFrom?: readonly InstanceId[]
}

export interface AskPolicyRequest {
  readonly record: {
    readonly clientTag?: string
    readonly shared?: boolean
  }
}

export type AskPolicyResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly rule: 'asks.from' | 'client-tag' }

export function mayAsk(
  asker: AskPolicyInstance,
  target: AskPolicyInstance,
  request: AskPolicyRequest,
): AskPolicyResult {
  if (!target.asksFrom?.includes(asker.id)) {
    return { allowed: false, rule: 'asks.from' }
  }

  if (request.record.shared) return { allowed: true }

  if (
    asker.clientTag !== undefined &&
    target.clientTag !== undefined &&
    asker.clientTag !== target.clientTag
  ) {
    return { allowed: false, rule: 'client-tag' }
  }

  const clientTag = asker.clientTag ?? target.clientTag

  if (clientTag === undefined || request.record.clientTag === clientTag) {
    return { allowed: true }
  }

  return { allowed: false, rule: 'client-tag' }
}
