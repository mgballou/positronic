/** Command output in the shape macOS and Linux print it, written for the tests. */
const PAGE = 16_384
const pages = (mib: number): number => mib * 1024 * 1024 / PAGE

export const vmStat = (freeMiB: number): string => [
  `Mach Virtual Memory Statistics: (page size of ${String(PAGE)} bytes)`,
  `Pages free:                               ${String(pages(freeMiB) / 4)}.`,
  'Pages active:                             200000.',
  `Pages inactive:                           ${String(pages(freeMiB) / 2)}.`,
  `Pages speculative:                        ${String(pages(freeMiB) / 4)}.`,
  'Pages wired down:                         150000.',
  '',
].join('\n')

/** A 16 GiB machine with `percent` of it free. */
export const memoryPressure = (percent: number): string => [
  'The system has 17179869184 (1048576 pages with a page size of 16384).',
  `System-wide memory free percentage: ${String(percent)}%`,
  '',
].join('\n')

export const meminfo = (availableMiB: number): string => [
  'MemTotal:       12000000 kB',
  'MemFree:          100000 kB',
  `MemAvailable:   ${String(availableMiB * 1024)} kB`,
  '',
].join('\n')

export const ORIGIN = 'git@example.invalid:work/repo.git'

export const sshHost = (overrides: Record<string, unknown> = {}) => ({
  name: 'second', reach: { kind: 'ssh', address: 'host.invalid', user: 'agent' }, os: 'macos',
  workRoot: '~/work', claudeConfigDir: '~/.config/positronic/hosts/second/claude',
  codexHome: '~/.config/positronic/hosts/second/codex', reserveMiB: 2048, agentNeedMiB: 1024, maxAgents: 3, ...overrides,
})

export const localHost = (overrides: Record<string, unknown> = {}) => ({
  name: 'here', reach: { kind: 'local' }, os: 'linux', reserveMiB: 2048, agentNeedMiB: 1024, maxAgents: 2, ...overrides,
})
