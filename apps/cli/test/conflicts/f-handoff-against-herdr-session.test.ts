/**
 * Conflict row F: handoff against herdr session. Every pane opens in the
 * instance's own session, with no fallback (proposal 007, row F).
 * Chat and handoff panes must use the requesting instance session; the
 * daemon's missing-session refusal is covered by row K.
 */

import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { startChat } from '../../src/chat.js'
import { handoffHarness } from '../../src/handoff-runtime.js'
import { twoInstances } from './instances.js'

describe('F: a pane opens in the instance session', () => {
  it('creates and starts the chat pane in its own session, never the other instance', async () => {
    const two = await twoInstances()
    try {
      const created: string[][] = []
      const run = (_program: string, args: string[]): string => {
        if (args.includes('create') || args.includes('start')) created.push(args)
        return args.includes('create')
          ? '{"result":{"root_pane":{"pane_id":"w1:p1"}}}'
          : '{"result":{"agents":[]}}'
      }
      await startChat(two.nova, run, async () => undefined)
      await startChat(two.vega, run, async () => undefined)

      expect(created.map((args) => args[1])).toEqual(['nova', 'nova', 'vega', 'vega'])
    } finally { await two.close() }
  })

  it('boots a missing session by its own name and then asks that session', async () => {
    const two = await twoInstances()
    try {
      const booted: string[] = []
      let up = false
      const run = (_program: string, args: string[]): string => {
        if (!up) throw new Error('session absent')
        return args.includes('create') ? '{"result":{"root_pane":{"pane_id":"w1:p1"}}}' : '{"result":{"agents":[]}}'
      }
      await startChat(two.vega, run, async (session) => { booted.push(session); up = true })

      expect(booted).toEqual(['vega'])
    } finally { await two.close() }
  })

  it('starts each handoff only in the instance session that requested it', async () => {
    const two = await twoInstances()
    try {
      const calls: string[][] = []
      const git = (program: string, args: string[]): string =>
        execFileSync(program, args, { encoding: 'utf8' })
      const run = (_program: string, args: string[]): string => {
        calls.push(args)
        if (args.includes('workspace') && args.includes('create')) {
          return JSON.stringify({ result: { root_pane: { pane_id: `${args[1]}:pane` }, workspace_id: `${args[1]}:workspace` } })
        }
        if (args.includes('pane') && args.includes('list')) {
          return JSON.stringify({ result: { panes: [{ pane_id: `${args[1]}:pane` }] } })
        }
        if (args.includes('pane') && args.includes('read')) return '• Done reading the brief\n› Ask Codex to do anything\n'
        return '{}'
      }

      for (const [config, id] of [[two.nova, 'h-abcdef'], [two.vega, 'h-fedcba']] as const) {
        await mkdir(config.folder, { recursive: true })
        await writeFile(join(config.folder, 'README.md'), 'temporary handoff repository\n')
        git('git', ['init', config.folder])
        git('git', ['-C', config.folder, 'config', 'user.name', 'Handoff Session Test'])
        git('git', ['-C', config.folder, 'config', 'user.email', 'handoff-session@example.invalid'])
        git('git', ['-C', config.folder, 'add', 'README.md'])
        git('git', ['-C', config.folder, '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture'])
        await handoffHarness(config, 'codex', run, git, join(two.home, 'state')).start({
          id, harness: 'codex', repo: config.folder, ask: 'Build', stops: [], model: '',
          integrationLane: config.chat.integration ?? `${config.name}-codex`,
        })
      }

      expect(calls.length).toBeGreaterThan(4)
      for (const args of calls) expect(args[0]).toBe('--session')
      expect(new Set(calls.map((args) => args[1]))).toEqual(new Set(['nova', 'vega']))
      expect(calls.filter((args) => args.includes('workspace')).map((args) => args[1]))
        .toEqual(['nova', 'vega'])
      expect(calls.filter((args) => args.includes('prompt')).map((args) => args[1]))
        .toEqual(['nova', 'vega'])
    } finally {
      await two.close()
    }
  })

})
