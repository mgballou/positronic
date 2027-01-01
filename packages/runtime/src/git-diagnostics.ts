import { stripVTControlCharacters } from 'node:util'

/** Remove credentials from Git and GitHub CLI diagnostics before display or persistence. */
export function cleanGitDiagnostic(text: string): string {
  return stripVTControlCharacters(text)
    // A wrapped token may continue on lines containing only credential characters.
    .replace(/\b(?:ghs_[a-z\d]+_[a-z\d_.-]*|gh[pousr]_[a-z\d]+|github_pat_[a-z\d_]+|glpat-[a-z\d_-]+|xox[baprs]-[a-z\d-]+|sk-(?:proj-|ant-)?[a-z\d_-]{16,})(?:[ \t]*\r?\n(?:remote: )?[ \t]*[a-z\d_./+=-]+(?=[ \t]*(?:$|["'<>,;)\]])))*/gim, '[redacted]')
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/?#]*@/gi, '$1')
    .replace(/([?&#](?:access_token|auth_token|oauth_token|private_token|token|password|api[_-]?key|client_secret|x-amz-signature)=)[^&#\s"'<>]*/gi, '$1[redacted]')
    .replace(/\b((?:proxy-)?authorization["']?[ \t]*:)(?:[ \t]*(?:basic|bearer|token)[ \t]*\r?\n(?:remote: |>[ \t]*)?)?[^\r\n]*/gi, '$1 [redacted]')
}
