import type { Ask, Lane, LaneQueue, Reading, Sentinel, WorkRecord } from '../../../packages/records/src/index.js'

const chat = { role: 'chat', instance: 'work-desk' } as const
const repo = '/tmp/day-job/fixture-repo'
const pr = 'https://github.com/example/fixture-repo/pull/412'

/** The pasted ticket's handoff, as its work record stood when it was admitted. */
const ticketWork = {
  id: 'dj-412',
  origin: 'handoff',
  repo,
  brief: 'tickets/DJ-412.md',
  harness: 'cursor',
  integrationLane: 'day-job',
  model: { requested: null, resolved: 'configured-model', resolution: 'configured' },
  returnAddress: chat,
  state: 'queued',
  createdAt: '2026-10-15T08:58:00-04:00',
  cost: { dollars: 3, tokens: null },
  sentinel: null,
  handoff: {
    sessionId: 'session-dj-412', readiness: 'verified', stops: ['spec', 'review'], completedStops: [],
    atStop: null, lastReply: null, failure: null, reports: [],
  },
} as const satisfies WorkRecord

/** One Cursor session, one job: each turn of the ticket is a line on the same handoff. */
/** One dated reading of the lane's monthly credit: part, whole and where it stands on the timeline. */
const creditReading = (readAt: string, used: number) => ({
  install: { agent: 'work-desk', configPath: '/tmp/day-job/.positronic/config.json' },
  runner: 'claude',
  unit: 'dollars',
  window: 'month',
  used,
  remaining: 100 - used,
  resetAt: '2026-11-01T00:00:00-04:00',
  readAt,
  source: 'enterprise usage page',
  unavailableReason: null,
}) as const satisfies Reading

const sentinel = {
  task: 'dj-412',
  finished_at: '2026-10-15T15:00:00-04:00',
  elapsed_minutes: 360,
  status: 'done',
  outcome: 'Spec, build and self-review for DJ-412 ended in PR 412; stopped after its review comments.',
  next: 'dj-412-review waits: it answers the two review comments on PR 412 once the day-job lane has budget.',
  produced: [
    { kind: 'finding', title: 'DJ-412 spec', path: 'specs/DJ-412.md', lead: 'The spec he reviewed at the first stop.' },
    { kind: 'report', title: 'DJ-412 pull request', url: pr, path: 'out/DJ-412-pr.md' },
  ],
} as const satisfies Sentinel

export const dayJob = {
  ticket: {
    key: 'DJ-412',
    pastedAt: '2026-10-15T08:55:00-04:00',
    text: 'DJ-412 Export invoices as CSV\nFinance needs a CSV export of the month\'s invoices from the admin panel.',
    pr,
  },
  /** D37: rough meeting notes as intake, and a requirement the vault captured before this ticket. */
  intake: {
    notes: {
      path: 'notes/2026-10-14-finance-sync.md',
      pastedAt: '2026-10-15T08:50:00-04:00',
      text: 'fin sync 10/14\n- dj412 inv export -> csv, by fri\n- tz?? same as b4, see req\n- no xlsx\n',
    },
    prior: {
      path: 'requirements/invoice-dates.md',
      capturedAt: '2026-10-02T16:30:00-04:00',
      rule: 'Invoice dates show in the account time zone, never the server time zone.',
      text: '# Invoice dates\n\nCaptured from the 2 October finance review.\n\nInvoice dates show in the account time zone, never the server time zone.\n',
    },
  },
  /** D24, D25 and D32: $100 a month, out until day 1, split over about 20 working days. */
  credit: {
    plan: { wholeDollars: 100, workingDays: 20, resetAt: '2026-11-01T00:00:00-04:00' },
    readings: [
      creditReading('2026-10-01T09:00:00-04:00', 0),
      creditReading('2026-10-08T09:00:00-04:00', 24),
      creditReading('2026-10-15T10:55:00-04:00', 52),
    ],
    ask: {
      id: 'month-end-credits',
      promptId: 'month-end-credits-1',
      prompt: 'Are we trending to have enough credits to reach the end of the month?',
      askedAt: '2026-10-15T11:00:00-04:00',
      askedBy: { kind: 'human', via: 'chat' },
      status: 'open',
      answer: null,
      answeredAt: null,
    } satisfies Ask,
  },
  lanes: [
    {
      name: 'day-job',
      on: false,
      only: ['positronic', 'fixture-repo'],
      shares: { positronic: 50 },
      selfWorkCapPct: 50,
    },
  ] satisfies readonly Lane[],
  queue: {
    rows: [
      {
        id: 'dj-412',
        budget: 5,
        minutes: 90,
        lock: null,
        project: 'fixture-repo',
        lane: 'day-job',
        brief: 'tickets/DJ-412.md',
      },
      {
        id: 'keep-lane-open',
        budget: 1,
        minutes: 15,
        lock: null,
        project: 'positronic',
        lane: 'day-job',
        selfWork: true,
        brief: 'tickets/keep-lane-open.md',
      },
    ],
  } satisfies LaneQueue,
  work: [
    {
      id: 'dj-412-intake',
      origin: 'chat',
      repo,
      brief: 'chat/DJ-412-intake.md',
      harness: 'cursor',
      integrationLane: 'day-job',
      model: { requested: null, resolved: 'configured-model', resolution: 'configured' },
      returnAddress: chat,
      state: 'done',
      createdAt: '2026-10-15T08:55:00-04:00',
      cost: { dollars: 1, tokens: null },
      sentinel: null,
    },
    ticketWork,
    {
      id: 'dj-412-review',
      origin: 'handoff',
      repo,
      brief: 'tickets/DJ-412-review.md',
      harness: 'cursor',
      integrationLane: 'day-job',
      model: { requested: null, resolved: 'configured-model', resolution: 'configured' },
      returnAddress: chat,
      state: 'queued',
      createdAt: '2026-10-15T15:00:00-04:00',
      cost: { dollars: 2, tokens: null },
      sentinel: null,
      handoff: {
        sessionId: null, readiness: null, stops: ['review comments'], completedStops: [],
        atStop: null, lastReply: null, failure: null, reports: [],
      },
    },
  ] satisfies readonly WorkRecord[],
  ticketLifecycle: [
    ticketWork,
    { ...ticketWork, state: 'working', startedAt: '2026-10-15T09:00:00-04:00' },
    {
      ...ticketWork,
      state: 'done',
      startedAt: '2026-10-15T09:00:00-04:00',
      finishedAt: '2026-10-15T15:00:00-04:00',
      sentinel: 'dj-412',
    },
  ] satisfies readonly WorkRecord[],
  handoffs: [
    {
      task: 'DJ-412', job: 'dj-412-1015', pane: 'cursor-session', repo,
      at: '2026-10-15T09:00:00-04:00',
      ask: 'Build a spec for the pasted ticket DJ-412 with the superpowers skills.',
      state: 'spec-started',
      reply: '',
    },
    {
      task: 'DJ-412', job: 'dj-412-1015', pane: 'cursor-session', repo,
      at: '2026-10-15T09:40:00-04:00',
      ask: 'Build a spec for the pasted ticket DJ-412 with the superpowers skills.',
      state: 'stopped-after-spec',
      reply: 'Spec ready at specs/DJ-412.md; waiting for the person to review it.',
    },
    {
      task: 'DJ-412', job: 'dj-412-1015', pane: 'cursor-session', repo,
      at: '2026-10-15T10:15:00-04:00',
      ask: 'Feedback: export one row per invoice, not per line. Build the plan.',
      state: 'resumed-with-feedback',
      reply: 'Plan built from the reviewed spec; subagents are building it.',
    },
    {
      task: 'DJ-412', job: 'dj-412-1015', pane: 'cursor-session', repo,
      at: '2026-10-15T12:45:00-04:00',
      ask: 'Self-review the change and open the PR.',
      state: 'pr-opened',
      reply: `Self-review done; opened ${pr}.`,
    },
    {
      task: 'DJ-412', job: 'dj-412-1015', pane: 'cursor-session', repo,
      at: '2026-10-15T15:00:00-04:00',
      ask: 'Read the review comments on PR 412.',
      state: 'stopped-after-review-comments',
      reply: 'Two review comments on PR 412; dj-412-review will answer them and waits for the day-job budget.',
    },
  ] satisfies readonly {
    task: string
    job: string
    pane: string
    repo: string
    at: string
    ask: string
    state: string
    reply: string
  }[],
  reportBacks: [
    { address: chat, body: 'DJ-412 spec ready at specs/DJ-412.md; please review the scope.' },
    { address: chat, body: 'DJ-412 PR 412 has two review comments; dj-412-review waits for budget.' },
  ],
  result: {
    'specs/DJ-412.md': [
      '# DJ-412 Export invoices as CSV',
      '',
      'One row per invoice, from the admin panel, as CSV and not XLSX.',
      'Invoice dates show in the account time zone, never the server time zone.',
      '',
      'Sources: vault notes/2026-10-14-finance-sync.md; recall requirements/invoice-dates.md',
      '',
    ].join('\n'),
    'out/DJ-412-pr.md': `PR 412 for DJ-412: ${pr}\n`,
  },
  sentinel,
} as const
