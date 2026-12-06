#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Keep the documented entry point plain Node; the checked implementation uses
// the workspace's TypeScript loader, just like the development CLI.
const result = spawnSync(process.execPath, [
  '--import', 'tsx', fileURLToPath(new URL('./migration-shadow.ts', import.meta.url)), ...process.argv.slice(2),
], { stdio: 'inherit' })
if (result.error) console.error(result.error.message)
process.exitCode = result.status ?? 1
