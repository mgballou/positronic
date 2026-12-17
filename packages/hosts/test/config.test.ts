import { describe, expect, it } from 'vitest'

import { validateConfig } from '../../../apps/cli/src/config-validation.js'
import { parseHosts, sshArgs } from '../src/index.js'
import { localHost, sshHost } from './fixtures.js'

const instance = (hosts?: unknown) => ({
  name: 'sample', folder: '/path/to/instance', session: 'sample', chat: { harness: 'claude' },
  tasks: { harnesses: ['claude'] }, lanes: [], recall: false, seeds: { rate: 1, ceiling: 1 }, roots: {},
  scope: { repos: ['/path/to/instance'], recall: '/path/to/instance/recall', vault: '/path/to/instance/vault' },
  ...(hosts === undefined ? {} : { hosts }),
})

describe('host config', () => {
  it('accepts a local and an ssh host, with a default grace', () => {
    const hosts = parseHosts([localHost(), sshHost({ workRoot: '/path/to/work/' })])
    expect(hosts.map((host) => [host.name, host.graceMinutes])).toEqual([['here', 15], ['second', 15]])
    expect(hosts[1]!.workRoot).toBe('/path/to/work')
    expect(validateConfig(instance([localHost(), sshHost()])).name).toBe('sample')
  })

  it('treats an absent or empty list as no hosts', () => {
    expect(parseHosts(undefined)).toEqual([])
    expect(parseHosts([])).toEqual([])
    expect(validateConfig(instance()).name).toBe('sample')
  })

  const ssh = (over: Record<string, unknown>) => [localHost(), sshHost(over)]
  it.each<[string, unknown, string]>([
    ['not a list', {}, 'hosts'],
    ['a bad name', ssh({ name: 'No Good' }), 'hosts[1].name'],
    ['an unknown reach', ssh({ reach: { kind: 'telnet' } }), 'hosts[1].reach.kind'],
    ['a user read as an option', ssh({ reach: { kind: 'ssh', address: 'a.invalid', user: '-oProxyCommand' } }), 'hosts[1].reach.user'],
    ['an address read as an option', ssh({ reach: { kind: 'ssh', address: '-x', user: 'agent' } }), 'hosts[1].reach.address'],
    ['an unknown os', ssh({ os: 'windows' }), 'hosts[1].os'],
    ['a relative work root', ssh({ workRoot: 'work' }), 'hosts[1].workRoot'],
    ['a work root that climbs', ssh({ workRoot: '/path/../etc' }), 'hosts[1].workRoot'],
    ['no work root', ssh({ workRoot: undefined }), 'hosts[1].workRoot'],
    ['no claude folder', ssh({ claudeConfigDir: undefined }), 'hosts[1].claudeConfigDir'],
    ['no codex home', ssh({ codexHome: undefined }), 'hosts[1].codexHome'],
    ['the default claude folder', ssh({ claudeConfigDir: '~/.claude' }), 'hosts[1].claudeConfigDir'],
    ['the default claude folder by full path', ssh({ claudeConfigDir: '/Users/someone/.claude/' }), 'hosts[1].claudeConfigDir'],
    ['the default codex home', ssh({ codexHome: '~/.codex' }), 'hosts[1].codexHome'],
    ['a negative reserve', ssh({ reserveMiB: -1 }), 'hosts[1].reserveMiB'],
    ['an agent that needs nothing', ssh({ agentNeedMiB: 0 }), 'hosts[1].agentNeedMiB'],
    ['a fractional cap', ssh({ maxAgents: 1.5 }), 'hosts[1].maxAgents'],
    ['a zero grace', ssh({ graceMinutes: 0 }), 'hosts[1].graceMinutes'],
    ['an unknown key', ssh({ password: 'x' }), 'hosts[1]'],
    ['a work root on the local host', [localHost({ workRoot: '/path/to/work' })], 'hosts[0].workRoot'],
    ['no local host', [sshHost()], 'hosts'],
    ['two local hosts', [localHost(), localHost({ name: 'also' })], 'hosts'],
    ['a repeated name', [localHost(), sshHost({ name: 'here' })], 'hosts'],
  ])('refuses %s and names the key', (_name, hosts, key) => {
    expect(() => parseHosts(hosts)).toThrow(`Invalid ${key}: `)
    expect(() => validateConfig(instance(hosts))).toThrow(`Invalid ${key}: `)
  })

  it('calls ssh with key sign-in only, no prompt and no forwarding', () => {
    const args = sshArgs('agent', 'host.invalid', 'true')
    expect(args).toEqual([
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=8',
      '-o', 'PasswordAuthentication=no',
      '-o', 'KbdInteractiveAuthentication=no',
      '-o', 'ForwardAgent=no',
      '-o', 'ClearAllForwardings=yes',
      '-o', 'ServerAliveInterval=5',
      '-o', 'ServerAliveCountMax=2',
      'agent@host.invalid',
      "sh -c 'PATH=\"$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin\"; export PATH; true'",
    ])
  })
})
