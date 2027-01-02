#!/usr/bin/env node
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import process from 'node:process'

const tool = basename(process.argv[1])
const args = process.argv.slice(2)
const log = process.env.POSITRONIC_TEST_LOG
if (!log || !process.env.POSITRONIC_TEST_STATE) throw new Error('Install stubs require a scratch fixture')
appendFileSync(log, `${JSON.stringify({ tool, args, home: process.env.HOME })}\n`)

function harness() {
  if (args.includes('--version')) { console.log('1.0.0'); return }
  const requestedSkill = process.env.POSITRONIC_TEST_DISCOVER_SKILL
  if (requestedSkill) {
    const instance = process.env.INSTANCE_FOLDER
    if (!instance) throw new Error('Skill discovery requires the scratch instance folder')
    const config = JSON.parse(readFileSync(join(instance, 'positronic.config.json'), 'utf8'))
    const harnessName = tool === 'agent' ? 'cursor' : tool
    const root = config.roots[harnessName]
    if (!root) throw new Error(`No configured skill root for ${harnessName}`)
    const skillFile = join(root, 'skills', requestedSkill, 'SKILL.md')
    const skill = readFileSync(skillFile, 'utf8')
    if (!skill.includes(`name: ${requestedSkill}`)) throw new Error(`Skill metadata missing from ${skillFile}`)
    console.log(`discovered ${requestedSkill} for ${harnessName}`)
    return
  }
  if (process.env.POSITRONIC_TEST_REQUIRE_TRUST === '1') {
    const folder = process.env.POSITRONIC_TEST_TRUST_FOLDER ?? process.cwd()
    if (tool === 'codex') {
      const config = join(process.env.CODEX_HOME ?? join(process.env.HOME ?? '', '.codex'), 'config.toml')
      const trust = `[projects.${JSON.stringify(folder)}]\ntrust_level = "trusted"`
      const settings = readFileSync(config, 'utf8')
      if (!settings.includes(trust)) throw new Error('Codex instance folder is not trusted')
    } else if (tool === 'claude') {
      const config = join(process.env.CLAUDE_CONFIG_DIR ?? process.env.HOME ?? '', '.claude.json')
      const settings = JSON.parse(readFileSync(config, 'utf8'))
      if (settings.projects?.[folder]?.hasTrustDialogAccepted !== true) throw new Error('Claude instance folder is not trusted')
    } else {
      throw new Error('Accept folder trust interactively')
    }
  }
  console.log('ready')
}

function herdr() {
  if (args.includes('--version')) { console.log('herdr stub'); return }
  if (args[0] !== '--session' || !args[1]) throw new Error('No default-session calls in an install')
  const file = process.env.POSITRONIC_TEST_STATE
  const all = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  const name = args[1]
  const save = () => writeFileSync(file, JSON.stringify(all))
  if (args[2] === 'server') { all[name] = { agents: [] }; save(); return }
  const state = all[name]
  if (!state) throw new Error('Session absent')
  let result = {}
  if (args[2] === 'workspace' && args[3] === 'list') result = { workspaces: [] }
  if (args[2] === 'workspace' && args[3] === 'create') {
    const environment = {}
    for (let i = 4; i < args.length; i++) if (args[i] === '--env') { const value = args[++i]; const split = value.indexOf('='); environment[value.slice(0, split)] = value.slice(split + 1) }
    state.cwd = args[args.indexOf('--cwd') + 1]
    state.environment = environment
    result = { root_pane: { pane_id: 'w7:p4' } }
  }
  if (args[2] === 'agent' && args[3] === 'list') result = { agents: state.agents }
  if (args[2] === 'agent' && args[3] === 'get') {
    const agent = state.agents.find(agent => agent.name === args[4])
    if (!agent) throw new Error('No such agent')
    result = { agent }
  }
  if (args[2] === 'agent' && args[3] === 'start') {
    const kind = args[args.indexOf('--kind') + 1]
    const binary = kind === 'cursor' ? 'agent' : kind
    execFileSync(binary, [], { cwd: state.cwd, env: { ...process.env, ...state.environment }, timeout: 10000 })
    const agent = { name: args[4], agent: kind, cwd: state.cwd, interactive_ready: true, agent_status: 'idle' }
    state.agents.push(agent)
    result = { agent }
  }
  if (args[2] === 'agent' && args[3] === 'prompt') {
    if (args[5].includes('FIRST-WAKE.md')) {
      const config = JSON.parse(readFileSync(join(state.cwd, 'positronic.config.json'), 'utf8'))
      config.seeds = { rate: 4, ceiling: 18 }
      writeFileSync(join(state.cwd, 'positronic.config.json'), JSON.stringify(config))
      const output = execFileSync(process.execPath, [config.runtime, 'first-wake', '--folder', state.cwd], { cwd: state.cwd, env: { ...process.env, ...state.environment }, encoding: 'utf8', timeout: 20000 })
      appendFileSync(log, `${JSON.stringify({ firstWake: output })}\n`)
    }
    result = { prompted: true }
  }
  save()
  console.log(JSON.stringify({ result }))
}

function gh() {
  if (args[0] === 'auth' && (args[1] === 'login' || args[1] === 'status')) { console.log('Authenticated account'); return }
  if (args[0] !== 'release' || args[1] !== 'download') throw new Error('Only release download is stubbed')
  const directory = args.includes('--dir') ? args[args.indexOf('--dir') + 1] : process.cwd()
  mkdirSync(directory, { recursive: true })
  copyFileSync(process.env.POSITRONIC_TEST_TARBALL, join(directory, basename(process.env.POSITRONIC_TEST_TARBALL)))
  console.log('Release downloaded')
}

function git() {
  if (process.env.POSITRONIC_TEST_STUB_GIT !== '1') {
    process.stdout.write(execFileSync('/usr/bin/git', args, { encoding: 'utf8', timeout: 10000 }))
    return
  }
  if (args[0] === '--version') { console.log('git version 2.39.0'); return }
  if (args[0] === 'config' && args[1] === 'user.name' && args.length === 2) { console.log('Test Person'); return }
  if (args[0] === 'config' && args[1] === 'user.email' && args.length === 2) { console.log('person@example.com'); return }
  if (args.join(' ') === 'ls-files --others --exclude-standard -z') { process.stdout.write('README.md\0'); return }
  if (args[0] === '--literal-pathspecs' && args[1] === 'add') return
  if (['config', 'init', 'add', 'commit'].includes(args[0])) return
  throw new Error(`Unsupported git stub call: ${args.join(' ')}`)
}

function npx() {
  const packageIndex = args.indexOf('--package')
  const commandIndex = args.indexOf('positronic', packageIndex + 2)
  const tarball = packageIndex < 0 ? undefined : args[packageIndex + 1]
  if (!tarball || !existsSync(tarball) || !readFileSync(tarball).equals(readFileSync(process.env.POSITRONIC_TEST_TARBALL)) || commandIndex < 0) {
    throw new Error('Only the scratch release package command is stubbed')
  }
  execFileSync(process.execPath, [process.env.POSITRONIC_TEST_BIN, ...args.slice(commandIndex + 1)], {
    timeout: 300_000,
    stdio: 'inherit',
  })
}

try {
  if (tool === 'herdr') herdr()
  else if (tool === 'git') git()
  else if (tool === 'npx') npx()
  else if (tool === 'gh') gh()
  else if (['launchctl', 'systemctl', 'loginctl', 'memex'].includes(tool)) console.log('ok')
  else harness()
} catch (error) { console.error(String(error)); process.exitCode = 1 }
