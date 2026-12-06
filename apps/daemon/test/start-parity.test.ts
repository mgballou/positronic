import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { sendRoutedPrompt } from '../src/helper-start.js'
import { herdrTaskRuntime } from '../../cli/src/herdr-task.js'
import { questions } from '../../cli/src/install-config.js'
import type { HarnessLaunch } from '../../../packages/deciding/src/adapters/harness.js'

it('records Claude trust for task and helper folders before their Herdr workspaces open', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-start-parity-'))
  try {
    const home = join(scratch, 'home')
    const instance = join(scratch, 'instance')
    const taskFolder = join(scratch, 'task-repo')
    await Promise.all([mkdir(home), mkdir(instance), mkdir(taskFolder)])
    const trustFile = join(home, '.claude.json')
    await writeFile(trustFile, JSON.stringify({ oauthAccount: { accountUuid: 'fixture-account' }, projects: {} }, null, 2))
    const answers = ['nova', instance, 'claude', '', '']
    const config = await questions(async () => answers.shift()!, home)

    const taskCalls: string[][] = []
    const task = herdrTaskRuntime(config, (_program, args) => {
      taskCalls.push(args)
      if (args.includes('workspace') && args.includes('create')) {
        const projects = JSON.parse(readFileSync(trustFile, 'utf8')) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> }
        expect(projects.projects[taskFolder]?.hasTrustDialogAccepted).toBe(true)
        return '{"result":{"workspace":{"workspace_id":"task-workspace"},"root_pane":{"pane_id":"task-pane"}}}'
      }
      return '{}'
    }, home)
    const launch: HarnessLaunch = {
      name: 'task-one', attempt: 1, harness: 'claude-code', command: 'claude', args: ['--model', 'sonnet'],
      env: {}, cwd: taskFolder,
    }
    await task.launch(launch)
    expect(taskCalls.some(args => args.includes('agent') && args.includes('start'))).toBe(true)

    const helperCalls: string[][] = []
    await sendRoutedPrompt({
      config, home, prompt: 'recover-unknown-state', body: 'recover', task: null,
      run: (_program, args) => {
        helperCalls.push(args)
        if (args[2] === 'agent' && args[3] === 'get') return '{"result":{"agent":{"agent_status":"working"}}}'
        if (args[2] === 'agent' && args[3] === 'list') return '{"result":{"agents":[]}}'
        if (args[2] === 'workspace' && args[3] === 'create') {
          const projects = JSON.parse(readFileSync(trustFile, 'utf8')) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> }
          expect(projects.projects[instance]?.hasTrustDialogAccepted).toBe(true)
          return '{"result":{"workspace":{"workspace_id":"helper-workspace"},"root_pane":{"pane_id":"helper-pane"}}}'
        }
        return '{}'
      },
    })
    expect(helperCalls.some(args => args.includes('agent') && args.includes('start'))).toBe(true)
    const projectRecords = (JSON.parse(await readFile(trustFile, 'utf8')) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> }).projects
    expect(projectRecords[taskFolder]?.hasTrustDialogAccepted).toBe(true)
    expect(projectRecords[instance]?.hasTrustDialogAccepted).toBe(true)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

