export type ReadmeRoute = { name: string; expected: string[]; needsInstall: boolean; laneConfigured?: boolean; code: string }
export function readmeRoutes(text: string): ReadmeRoute[] {
  return [...text.matchAll(/<!-- positronic-route: (.+) -->\s*```sh\n([\s\S]*?)```/g)].map(match => {
    const metadata = JSON.parse(match[1]!) as Omit<ReadmeRoute, 'code'>
    return { ...metadata, code: match[2]! }
  })
}
