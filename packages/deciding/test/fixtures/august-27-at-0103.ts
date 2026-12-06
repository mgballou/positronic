/**
 * The night of 27 August, at the moment it refused everything it had.
 *
 * Lifted verbatim from `var/runs/2026-08-27-midnight/log.jsonl` in the
 * assistant's own repo — four `window.read` events between 01:03:36 and
 * 01:04:22, the three tasks the run then refused for money, the sentinels it
 * had already seen, and the `run.no_room` events it wrote. Nothing here is
 * constructed. Event ids are the log's own.
 *
 * Extracted once rather than read from that repo at test time, because a test
 * that reads another repo passes on one machine.
 */
export const AUGUST_27_AT_0103 = {
  reads: [
    {
      at: 1787807016598,
      kind: 'window.read',
      readings: [
        {
          kind: 'absent',
          source: 'w1:p1',
        },
        {
          kind: 'reading',
          percent: 65,
          resetFace: '1:40am',
          readAt: 1787807016598,
          source: 'wC:p1',
          paneState: 'idle',
        },
        {
          kind: 'absent',
          source: 'w4T:p1',
        },
      ],
      id: '000000002797',
    },
    {
      at: 1787807031687,
      kind: 'window.read',
      readings: [
        {
          kind: 'absent',
          source: 'w1:p1',
        },
        {
          kind: 'reading',
          percent: 65,
          resetFace: '1:40am',
          readAt: 1787807031687,
          source: 'wC:p1',
          paneState: 'idle',
        },
        {
          kind: 'absent',
          source: 'w4T:p1',
        },
      ],
      id: '000000002803',
    },
    {
      at: 1787807046772,
      kind: 'window.read',
      readings: [
        {
          kind: 'absent',
          source: 'w1:p1',
        },
        {
          kind: 'reading',
          percent: 66,
          resetFace: '1:40am',
          readAt: 1787807046772,
          source: 'wC:p1',
          paneState: 'idle',
        },
        {
          kind: 'absent',
          source: 'w4T:p1',
        },
      ],
      id: '000000002809',
    },
    {
      at: 1787807062273,
      kind: 'window.read',
      readings: [
        {
          kind: 'absent',
          source: 'w1:p1',
        },
        {
          kind: 'reading',
          percent: 66,
          resetFace: '1:40am',
          readAt: 1787807062273,
          source: 'wC:p1',
          paneState: 'working',
        },
        {
          kind: 'absent',
          source: 'w4T:p1',
        },
      ],
      id: '000000002815',
    },
  ],
  tasks: [
    {
      id: 'imessage-inbound-poller',
      budget: 9,
      minutes: 2700000,
      brief: 'queue/briefs/imessage-inbound-poller.md',
      lock: 'atlas',
    },
    {
      id: 'atlas-ui-prototype',
      budget: 9,
      minutes: 2700000,
      brief: 'queue/briefs/atlas-ui-prototype.md',
      lock: 'assistant-ui',
    },
    {
      id: 'the-big-3d-read',
      budget: 12,
      minutes: 3600000,
      brief: 'queue/briefs/the-big-3d-read.md',
      lock: null,
      preconditions: [
        {
          kind: 'after',
          tasks: [
            'learn-3d-vocabulary',
            'mesh-generators-compared',
            'rigging-animation-surface',
            'anycreature-vs-img2threejs',
            'engine-cli-surface',
            'agent-driven-3d-evidence',
            'three-d-projects-compared',
          ],
        },
      ],
    },
  ],
  finished: [
    'agent-driven-3d-evidence',
    'anycreature-vs-img2threejs',
    'arkham-freeflow-study',
    'dread-majesty-opening-cost',
    'engine-cli-surface',
    'find-the-stick-castle-defense',
    'learn-3d-vocabulary',
    'measure-clips-arms-frame',
    'mesh-generators-compared',
    'plates-for-the-roguelite',
    'rigging-animation-surface',
    'take-img2threejs-v151',
    'three-d-projects-compared',
  ],
  refusals: [
    {
      id: '000000002799',
      task: 'imessage-inbound-poller',
      why: 'no-room',
      shortfall: 2,
    },
    {
      id: '000000002800',
      task: 'atlas-ui-prototype',
      why: 'no-room',
      shortfall: 2,
    },
    {
      id: '000000002801',
      task: 'the-big-3d-read',
      why: 'no-room',
      shortfall: 5,
    },
    {
      id: '000000002805',
      task: 'imessage-inbound-poller',
      why: 'no-room',
      shortfall: 2,
    },
    {
      id: '000000002806',
      task: 'atlas-ui-prototype',
      why: 'no-room',
      shortfall: 2,
    },
    {
      id: '000000002807',
      task: 'the-big-3d-read',
      why: 'no-room',
      shortfall: 5,
    },
    {
      id: '000000002811',
      task: 'imessage-inbound-poller',
      why: 'no-room',
      shortfall: 2.35,
    },
    {
      id: '000000002812',
      task: 'atlas-ui-prototype',
      why: 'no-room',
      shortfall: 2.35,
    },
    {
      id: '000000002813',
      task: 'the-big-3d-read',
      why: 'no-room',
      shortfall: 5.35,
    },
    {
      id: '000000002817',
      task: 'imessage-inbound-poller',
      why: 'no-room',
      shortfall: 2.35,
    },
    {
      id: '000000002818',
      task: 'atlas-ui-prototype',
      why: 'no-room',
      shortfall: 2.35,
    },
    {
      id: '000000002819',
      task: 'the-big-3d-read',
      why: 'no-room',
      shortfall: 5.35,
    },
  ],
} as const
