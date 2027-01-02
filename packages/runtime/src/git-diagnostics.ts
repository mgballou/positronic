import { stripVTControlCharacters } from 'node:util'

const scheme = '(?:basic|bearer|token)'
const continuation = String.raw`\r?\n(?:remote:|>)?[ \t]*`
const tokenLine = String.raw`["']?[a-z\d._~+/-]+=*["']?[ \t]*(?=\r?\n|$)`
const authorizationHeader = new RegExp(
  String.raw`\b((?:proxy-)?authorization["']?[ \t]*:)` +
  // Preserve the whole value line after a bare scheme. A header on its own can have the scheme and value on the next line.
  String.raw`(?:[ \t]*${scheme}[ \t]*\r?\n[^\r\n]*|[ \t]*${continuation}${scheme}[ \t]+${tokenLine}|[^\r\n]*)` +
  String.raw`(?:${continuation}${tokenLine})*`,
  'gi',
)

/** Remove credentials from Git and GitHub CLI diagnostics before display or persistence. */
export function cleanGitDiagnostic(text: string): string {
  return stripVTControlCharacters(text)
    .replace(authorizationHeader, '$1 [redacted]')
    // A wrapped token may continue on lines containing only credential characters.
    .replace(/\b(?:ghs_[a-z\d]+_[a-z\d_.-]*|gh[pousr]_[a-z\d]+|github_pat_[a-z\d_]+|glpat-[a-z\d_-]+|xox[baprs]-[a-z\d-]+|sk-(?:proj-|ant-)?[a-z\d_-]{16,})(?:[ \t]*\r?\n(?:remote: )?[ \t]*[a-z\d_./+=-]+(?=[ \t]*(?:$|["'<>,;)\]])))*/gim, '[redacted]')
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/?#]*@/gi, '$1')
    .replace(/([?&#](?:access_token|auth_token|oauth_token|private_token|token|password|api[_-]?key|client_secret|x-amz-signature)=)[^&#\s"'<>]*/gi, '$1[redacted]')
}
