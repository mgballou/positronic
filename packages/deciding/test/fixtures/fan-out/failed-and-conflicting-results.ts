export const itemA = { id: 'summarize-a', paths: ['docs/a.md'], input: 'A' } as const
export const itemB = { id: 'summarize-b', paths: ['docs/b.md'], input: 'B' } as const
export const itemC = { id: 'summarize-c', paths: ['docs/c.md'], input: 'C' } as const

export const rubric = [
  {
    name: 'has-summary',
    check: (result: { value: string }) => result.value.length > 0,
  },
] as const

export const failedValue = ''
export const passingValue = 'Summary A'
export const conflictingValue = 'Summary B'
