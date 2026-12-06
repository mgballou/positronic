/** Enforce the package.json Node engine before checks or pre-push work starts. */

export const isSupportedNodeVersion = (version) => {
  const match = /^(?:v)?(\d+)\./.exec(version)
  const major = Number(match?.[1])
  return Number.isInteger(major) && major >= 24 && major < 27
}

if (!isSupportedNodeVersion(process.versions.node)) {
  console.error(`require-node-version: Node.js 24 or later (before 27) is required; found ${process.versions.node}.`)
  process.exitCode = 1
}
