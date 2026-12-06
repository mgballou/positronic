export const rubric = [
  {
    name: 'has-summary',
    check: (result: { value: string }) => result.value.length > 0,
  },
] as const

export const passedResult = { assignmentId: 'summarize-a', paths: ['docs/a.md'], value: 'Summary A' }

