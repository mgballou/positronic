import { ASK_KINDS } from '@positronic/deciding'
import { REMINDER_REPEATS } from '@positronic/records'
import { exitCode } from '../../daemon/src/exit-code.js'

const folder = '--folder <instance folder>'
const target = `[${folder} | --instance <name>]`
const instance = '[--instance <name>]'
const origin = '[--session <id> | --via chat|cli]'
const run = `--run <run id> ${instance} ${origin}`
const controlInstance = 'Use --instance or set POSITRONIC_INSTANCE.'
const controlExample = '--run example-run --instance example'
const inFolder = '--folder ./instance'

type Help = {
  summary: string
  usage: string | readonly string[]
  example: string
  options?: string
}

const commands = {
  'Start here': {
    help: { summary: 'Show command help', usage: '[<command>]', example: 'help status' },
    status: {
      summary: 'See runs and pools',
      usage: '[--json [--version 1|2|3]] [--follow] --folder <absolute instance folder>',
      options: '--follow watches for changes. --json returns a snapshot for scripts.',
      example: 'status --folder "$PWD/instance"',
    },
    queue: {
      summary: 'See or edit queue',
      usage: [
        `list [--lane <lane>] ${target}`,
        `add <row.json | -> [--lane <lane>] [--top | --before <row> | --after <row>]`,
        'move <row> --top | --bottom | --before <row> | --after <row>',
        'hold <row>',
        'release <row>',
        'drop <row> [--force]',
        'check <queue-file> [--lanes <lanes-file> [--window-minutes <minutes>]]',
        `propose --lane <lane> --title <words> --brief-file <file> [${folder}] [--cwd <task folder>]`,
      ],
      options: `Row commands take [--lane <lane>] and ${target}. Add reads stdin with -.`,
      example: `queue list ${inFolder}`,
    },
    questions: {
      summary: 'Handle questions',
      usage: [
        `[list [--all]] [${folder}]`,
        `add <words> --recommend <answer> [--row <id>] [${folder}]`,
        `answer <number> <words> [${folder}]`,
      ],
      example: `questions list ${inFolder}`,
    },
    note: {
      summary: 'Save a lane note',
      usage: `<words> [--lane <lane>] [${folder}]`,
      example: `note 'Check the draft' ${inFolder}`,
    },
    week: {
      summary: 'See the week window',
      usage: `${folder} [--at <ISO time>] [--started <ISO time>] [--week <percent used>] [--readings <tick file>] [--lane <lane>] [--json]`,
      example: `week ${inFolder}`,
    },
  },
  'During a run': {
    stop: { summary: 'Finish running work', usage: run, options: controlInstance, example: `stop ${controlExample}` },
    ground: { summary: 'Hold new starts', usage: run, options: controlInstance, example: `ground ${controlExample}` },
    unground: { summary: 'Resume new starts', usage: run, options: controlInstance, example: `unground ${controlExample}` },
    'override-week': {
      summary: 'Lift week cap',
      usage: [`${run} [--pct <n>]`, `--lane <lane> [--for <YYYY-MM-DD>] [--pct <n>] ${instance} ${origin}`],
      options: `${controlInstance}\n--pct sets a temporary percent cap. --lane can arm a future run.`,
      example: `override-week ${controlExample} --pct 95`,
    },
    'restore-week-cap': {
      summary: 'Restore week cap',
      usage: [run, `--lane <lane> [--for <YYYY-MM-DD>] ${instance} ${origin}`],
      options: `${controlInstance}\n--lane also withdraws any armed override for that lane.`,
      example: `restore-week-cap ${controlExample}`,
    },
    'pool-cap': {
      summary: 'See or set pool caps',
      usage: [
        folder,
        `${folder} --pool <pool> --concurrency <n> [--run <run id>]`,
        `${folder} --lane <lane> --pool <pool> --cap <n> [--run <run id>]`,
      ],
      example: `pool-cap ${inFolder}`,
    },
    run: {
      summary: 'Check or end a run',
      usage: [
        `--check ${folder} [--screens <folder>]`,
        `until <HH:MM> [--lane <lane>] ${target}`,
        `end <run> ${folder} [--why <text>]`,
      ],
      options: 'Run check reads saved <harness>.txt screens with --screens.\nUse run until to set a live run’s cutoff or run end to close a crashed run.',
      example: `run end example-run ${inFolder}`,
    },
    wake: {
      summary: 'Prompt a lane', usage: `${folder} --lane <lane>`,
      options: 'Legacy wake reports prompt delivery only.',
      example: `wake ${inFolder} --lane night`,
    },
    handoff: {
      summary: 'Hand work to agents',
      usage: [
        `<repo> --ask <text> [--stop-after <stop>]... [--harness <h>] [--lane <lane>] [--model <m>] [--row <queue row>] ${folder}`,
        `stop <id> --at <stop> ${folder}`,
        `resume <id> --reply <text> ${folder}`,
        `finish <id> --outcome <text> [--next <text>] [--produced <json list>] [--spent <amount> [--unit <unit>]] ${folder}`,
        `<retry|abandon|deliver> <id> ${folder}`,
        `chain start --file <chain.json> ${folder}`,
        `chain status <chain-id> ${folder}`,
        `chain resume <chain-id> [--retry-report | --confirm-start] ${folder}`,
      ],
      options: 'A repo named like a step is written with its path, as ./stop.',
      example: `handoff ./project --ask 'Update the guide' ${inFolder}`,
    },
    handoffs: { summary: 'List open handoffs', usage: folder, example: `handoffs ${inFolder}` },
    ask: {
      summary: 'Ask another instance',
      usage: `${folder} --to <instance name> [--from <sender>] [--kind <${ASK_KINDS.join('|')}>] [--id <ask id to retry>] [--note] --message <question>`,
      example: `ask ${inFolder} --to peer --note --message 'Guide ready?'`,
    },
    reply: {
      summary: 'Reply to an instance', usage: `${folder} --id <ask id> --message <answer>`,
      example: `reply ${inFolder} --id example-ask --message Ready`,
    },
    contact: {
      summary: 'Send a note to chat',
      usage: `${folder} --kind ${ASK_KINDS.join('|')} --from <your pane id> --text=<message> [--wait <seconds>]`,
      options: 'Delivery needs more than 1.5 seconds. Use --wait 0 to save without checking the chat.',
      example: `contact ${inFolder} --kind done --from pane-1 --text=Ready`,
    },
    answer: {
      summary: 'Send a run answer', usage: `--file <answer.json> ${instance}`,
      options: `${controlInstance} The file contains one complete control record.`,
      example: 'answer --file answer.json --instance example',
    },
    budgets: { summary: 'See budget and spend', usage: folder, example: `budgets ${inFolder}` },
  },
  'After a run': {
    recap: {
      summary: 'Read a run recap', usage: `[<run>] [--path] [${folder}]`,
      options: 'Omit the run for the latest recap. --path prints the path to its HTML page.',
      example: `recap ${inFolder}`,
    },
    settle: {
      summary: 'Close a crashed run', usage: `<run> ${folder} [--why <text>]`,
      example: `settle crashed-run ${inFolder}`,
    },
    usage: {
      summary: 'See provider usage',
      usage: [`${folder} [--json]`, `record ${folder} --lane <integration lane> --id <provider event id> --amount <n> --unit <unit> --at <provider ISO time>`],
      example: `usage ${inFolder}`,
    },
    findings: {
      summary: 'Check findings files', usage: '<scope|check> <findings.json> [--baseline <file>]',
      example: 'findings scope findings.json',
    },
    brief: {
      summary: 'Check a task brief', usage: ['check <file> [--subject-is-time <reason>]', 'check --self-check <report.json> <brief>'],
      example: 'brief check brief.md',
    },
    recall: {
      summary: 'Search indexed notes',
      usage: [
        `${folder} [--ask-id <incoming ask id>] <question> [--limit <n>] [--json]`,
        `install ${folder} [--dry-run]`,
        `index ${folder}`,
      ],
      example: `recall ${inFolder} 'What changed in the guide?'`,
    },
    supervise: {
      summary: 'Replay supervision', usage: '--replay <observations.jsonl> --level careful|normal|deep',
      example: 'supervise --replay observations.jsonl --level normal',
    },
    remind: {
      summary: 'Manage reminders',
      usage: [
        `add <YYYY-MM-DD> [every ${REMINDER_REPEATS.join('|')}] <words> [${folder}]`,
        `list [${folder}]`, `done <id> [${folder}]`, `snooze <id> <YYYY-MM-DD> [${folder}]`,
      ],
      example: `remind list ${inFolder}`,
    },
  },
  Setup: {
    init: {
      summary: 'Create an instance',
      usage: [
        '[--dry-run] [--from <development skeleton>] [--force] [--herdr-session <name>] [--remote <url>]',
        '--adopt <instance folder> --backup <backup folder> [--path-map <file>] [--dry-run]',
      ],
      options: 'Init prompts for five answers. --dry-run checks them before installing.',
      example: 'init --dry-run',
    },
    start: { summary: 'Start chat and runs', usage: folder, example: `start ${inFolder}` },
    doctor: { summary: 'Check instance', usage: `[${folder}]`, example: `doctor ${inFolder}` },
    schedule: {
      summary: 'Manage lane timers',
      usage: [
        folder,
        `stage ${folder} [--scheduler-dir <scheduler directory>] [--json]`,
        'check <template>',
        `run ${folder} --lane <lane> [--early] [--fresh]`,
      ],
      options: `Windowed run exit codes: ${Object.entries(exitCode).map(([name, code]) =>
        `${code} ${name === 'badArguments' ? 'bad arguments' : name}`).join(', ')}.\nSkipped and duplicate starts exit 0.`,
      example: `schedule ${inFolder}`,
    },
    lane: {
      summary: 'Toggle a lane', usage: `<on|off|rollback> <lane> ${folder} [--force]`,
      example: `lane off night ${inFolder}`,
    },
    upgrade: {
      summary: 'Preview an upgrade', usage: `${folder} [--apply [--keep-jobs]]`,
      example: `upgrade ${inFolder}`,
    },
    rename: { summary: 'Rename an instance', usage: `<new-name> ${folder} [--check]`, example: `rename orbit ${inFolder} --check` },
    capabilities: { summary: 'Refresh harness info', usage: folder, example: `capabilities ${inFolder}` },
    'first-wake': { summary: 'Check initial setup', usage: folder, example: `first-wake ${inFolder}` },
    collect: { summary: 'Collect recall data', usage: folder, example: `collect ${inFolder}` },
    commit: { summary: 'Commit named files', usage: '-m <message> -- <files...>', example: 'commit -m "Update guide" -- guide.md' },
    push: { summary: 'Push current branch', usage: '', example: 'push' },
    pr: { summary: 'Open a draft PR', usage: 'open --title <title> --body-file <file>', example: 'pr open --title "Update guide" --body-file pr.md' },
  },
} satisfies Record<string, Record<string, Help>>

const entries = { ...commands['Start here'], ...commands['During a run'], ...commands['After a run'], ...commands.Setup }
export type CommandName = keyof typeof entries
const names = Object.keys(entries) as CommandName[]
export const knowsCommand = (name: string): name is CommandName => Object.hasOwn(entries, name)

/** The parser can select the relevant forms of a command with subcommands. */
export function commandUsage(name: CommandName, ...forms: string[]): string {
  const { usage }: Help = entries[name]
  const lines = typeof usage === 'string' ? [usage] : usage
  const selected = forms.length === 0 ? lines : lines.filter(line => forms.some(form => line === form || line.startsWith(form + ' ')))
  if (selected.length === 0) throw new Error(`No usage form for ${name} ${forms.join(', ')}`)
  return selected.map((line, index) => `${index === 0 ? 'usage:' : '      '} positronic ${name}${line ? ' ' + line : ''}`).join('\n')
}

// Break at argument boundaries. Keep the unwrapped forms available for parser errors.
function wrap(line: string): string {
  const lines: string[] = []
  while (line.length > 80) {
    const at = line.lastIndexOf(' ', 80)
    if (at < 12) break
    lines.push(line.slice(0, at))
    line = '           ' + line.slice(at + 1)
  }
  return [...lines, line].join('\n')
}

export function commandHelp(name: CommandName): string {
  const { summary, example, options }: Help = entries[name]
  const paragraphs = [summary + '.', commandUsage(name), options]
  const page = paragraphs.filter(Boolean).join('\n\n').split('\n').map(wrap).join('\n')
  return `${page}\n\nExample:\n  positronic ${example}\n`
}

export function overview(): string {
  const column = (...groups: (keyof typeof commands)[]) => groups.flatMap(group => [
    group,
    ...Object.entries(commands[group]).map(([name, { summary }]) => `  ${name.padEnd(18)}${summary}`),
  ])
  const left = column('Start here', 'During a run')
  const right = column('After a run', 'Setup')
  const lines = Array.from({ length: Math.max(left.length, right.length) }, (_, index) =>
    `${(left[index] ?? '').padEnd(40)}${right[index] ?? ''}`.trimEnd())
  return [...lines, 'usage: positronic <command>    Run positronic help <command> for an example.'].join('\n') + '\n'
}

/** Adjacent swaps count as one typo, alongside insertion, deletion and replacement. */
function distance(from: string, to: string): number {
  let twoBack: number[] = []
  let previous = Array.from({ length: to.length + 1 }, (_, index) => index)
  for (let i = 1; i <= from.length; i += 1) {
    const row = [i]
    for (let j = 1; j <= to.length; j += 1) {
      row[j] = Math.min(row[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + Number(from[i - 1] !== to[j - 1]))
      if (i > 1 && j > 1 && from[i - 1] === to[j - 2] && from[i - 2] === to[j - 1]) {
        row[j] = Math.min(row[j]!, twoBack[j - 2]! + 1)
      }
    }
    twoBack = previous
    previous = row
  }
  return previous[to.length]!
}

export function unknownCommand(word: string): string {
  const normalized = word.toLowerCase()
  const nearest = names.reduce((best, name) => {
    const score = distance(normalized, name)
    return score < best.score ? { name, score } : best
  }, { name: names[0]!, score: Infinity })
  return `Unknown command ${JSON.stringify(word)}. Did you mean positronic ${nearest.name}?\nRun positronic help to see all commands.\n`
}
