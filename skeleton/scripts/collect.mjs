import process from 'node:process'

const engine = process.env.POSITRONIC_RUNTIME
if (!engine) throw new Error('POSITRONIC_RUNTIME is required; run positronic collect')
const { scopeFromEnv, listScopedRepositories } = await import(engine)
const scope = scopeFromEnv(process.env)
console.log(JSON.stringify({ repos: await listScopedRepositories(scope) }))
