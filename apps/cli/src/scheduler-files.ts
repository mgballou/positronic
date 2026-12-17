import { join } from 'node:path'
import type { InstallConfig, Lane } from './install-config.js'
import { namesFor } from '../../../packages/deciding/src/names.js'

export type SchedulerPlatform = 'darwin' | 'linux'
export const jobPrefix = (config: InstallConfig): string => namesFor(config.name).schedulerJobPrefix
export const jobDirectory = (home: string, platform: SchedulerPlatform): string => platform === 'darwin' ? join(home, 'Library/LaunchAgents') : join(home, '.config/systemd/user')
const xml = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
export const systemdWorkingDirectory = (value: string): string => value.replaceAll('\\', '\\\\').replaceAll('%', '%%')
const systemdArgument = (value: string): string => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', () => '$$')}"`
export const systemdEnvironment = (key: string, value: string): string => `Environment="${`${key}=${value}`.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`

const legacyJobPrefix = 'dev.assistant-core.'
export const legacyJobLane = (file: string): string | undefined => file.startsWith(legacyJobPrefix) ? /\.([a-z][a-z0-9_-]*)\.(?:plist|timer|service)$/.exec(file)?.[1] : undefined

export function jobUsesFolder(contents: string, folder: string): boolean {
  return contents.includes(`<string>${xml(folder)}</string>`) || contents.includes(`WorkingDirectory=${systemdWorkingDirectory(folder)}\n`)
}

export function jobFiles(config: InstallConfig, lane: Lane, node: string, cli: string, platform: SchedulerPlatform, path = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'): Record<string, string> {
  const id = `${jobPrefix(config)}${lane.name}`
  const args = [node, cli, 'schedule', 'run', '--folder', config.folder, '--lane', lane.name]
  const [hour, minute] = lane.at.split(':').map(Number)
  if (platform === 'darwin') return { [`${id}.plist`]: `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${xml(id)}</string><key>ProgramArguments</key><array>${args.map(value => `<string>${xml(value)}</string>`).join('')}</array><key>WorkingDirectory</key><string>${xml(config.folder)}</string><key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer></dict><key>RunAtLoad</key><true/><key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string></dict></dict></plist>\n` }
  return {
    [`${id}.service`]: `[Unit]\nDescription=Positronic ${config.name} ${lane.name}\n[Service]\nType=${lane.weekly === undefined ? 'oneshot' : 'simple'}\n${lane.weekly === undefined ? '' : 'Restart=on-failure\nRestartSec=10\n'}WorkingDirectory=${systemdWorkingDirectory(config.folder)}\n${systemdEnvironment('PATH', path)}\nExecStart=${args.map(systemdArgument).join(' ')}\n`,
    [`${id}.timer`]: `[Unit]\nDescription=Positronic ${config.name} ${lane.name}\n[Timer]\nOnCalendar=*-*-* ${lane.at}:00\nAccuracySec=1s\nPersistent=true\nUnit=${id}.service\n[Install]\nWantedBy=timers.target\n`,
  }
}
