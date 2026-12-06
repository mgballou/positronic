import type { ReportBackAddress } from '@positronic/records'

/** Resolves an instance role to the pane that currently serves it. */
export interface ReportBackPaneResolver {
  resolve(role: string, instance: string): string | null | Promise<string | null>
}

/** Resolve at delivery time so a pane rename does not stale a report-back. */
export const deliverReportBack = async (
  address: ReportBackAddress | null,
  resolver: ReportBackPaneResolver,
  deliver: (pane: string) => void | Promise<void>,
): Promise<boolean> => {
  if (address === null) return false

  const pane = await resolver.resolve(address.role, address.instance)
  if (pane === null) return false

  await deliver(pane)
  return true
}
