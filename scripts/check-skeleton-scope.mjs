import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import process from 'node:process'

export async function checkSkeletonScope(directory) {
  const violations = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) violations.push(...await checkSkeletonScope(path))
    else if (/\.(?:mjs|js|ts|py|sh)$/.test(entry.name)) {
      const text = await readFile(path, 'utf8')
      if (/~\/projects|\/Users\/|\/home\/|~\/\.memex|\.memex(?:\/|['"])/.test(text)) violations.push(path)
    }
  }
  return violations
}

if (process.argv[1] === import.meta.filename) {
  const failures = await checkSkeletonScope(resolve('skeleton/scripts'))
  if (failures.length) { console.error(`Skeleton scope lint failed: ${failures.join(', ')}`); process.exitCode = 1 }
  else console.log('Skeleton scope lint passed.')
}
