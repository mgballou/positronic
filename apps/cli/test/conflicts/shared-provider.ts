import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { registerInstance } from '../../src/instance-list.js'
import { writeConfig } from '../../src/install-config.js'
import type { InstallConfig } from '../../src/install-config.js'
import { twoInstances } from './instances.js'

const day = 86_400_000
type Lane = NonNullable<InstallConfig['integrations']>[number]

/** One declared lane on one provider account, with a lane budget in credits. */
export const sharedLane = (name: string, claudeRoot: string, now: number): Lane => ({
  name,
  harness: 'claude',
  modelFamilies: [],
  account: 'acct-work',
  configRoots: { claude: claudeRoot },
  budget: {
    billingKind: 'credits',
    amount: 100,
    unit: 'credits',
    period: { startsAt: now - day, endsAt: now + day },
    resetRule: { previousResetAt: now - day, nextResetAt: now + day },
    maxReadingAgeMs: 3_600_000,
    readings: [],
  },
})

/**
 * Two instances in one scratch home whose `work` lanes sign in to one Claude
 * account, both registered in the machine instance list. A third lane on nova
 * signs in elsewhere, so nothing is shared there.
 */
export const twoInstancesOnOneAccount = async () => {
  const two = await twoInstances()
  const env = { HOME: two.home, XDG_STATE_HOME: join(two.home, 'state'), XDG_CONFIG_HOME: join(two.home, 'config') }
  const shared = join(two.home, 'shared-claude')
  const alone = join(two.home, 'solo-claude')
  for (const root of [shared, alone]) {
    await mkdir(root, { recursive: true })
    await writeFile(join(root, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: root === shared ? 'acct-uuid-1' : 'acct-uuid-2' } }))
  }
  const now = Date.now()
  const nova: InstallConfig = { ...two.nova, integrations: [sharedLane('work', shared, now), { ...sharedLane('solo', alone, now), account: 'acct-solo' }] }
  const vega: InstallConfig = { ...two.vega, integrations: [sharedLane('work', shared, now)] }
  for (const config of [nova, vega]) {
    await mkdir(config.folder, { recursive: true })
    await writeConfig(config)
    await registerInstance(config, two.home, env)
  }
  return { home: two.home, env, nova, vega, close: two.close }
}
