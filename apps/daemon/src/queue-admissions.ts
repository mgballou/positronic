import type { Event, Task } from '../../../packages/deciding/src/index.js'
import { eventFold } from './event-fold.js'

const admissionsIn = eventFold<Event, Map<string, Task>>(() => new Map(), applyAdmissionEvent)

/** Admissions belong to the run. Finishing, dropping or removing a file does not erase them. */
export function queueAdmissions(events: readonly Event[]): Map<string, Task> {
  // A caller adds to its answer, so each gets its own.
  return new Map(admissionsIn(events))
}

export function applyAdmissionEvent(admitted: Map<string, Task>, event: Event): void {
  if (event.kind === 'queue.loaded') {
    for (const task of event.tasks) {
      if (!admitted.has(task.id)) admitted.set(task.id, task)
    }
  } else if (event.kind === 'queue.edited' && event.outcome.kind === 'applied') {
    const { edit } = event
    if (edit.kind === 'add') admitted.set(edit.task.id, edit.task)
    if (edit.kind === 'amend' && edit.patch.project !== undefined) {
      const task = admitted.get(edit.task)
      if (task !== undefined) admitted.set(edit.task, withAdmissionProject(task, edit.patch.project))
    }
  }
}

export function withAdmissionProject(task: Task, project: string | null): Task {
  if (project !== null) return { ...task, project }
  const updated = { ...task }
  delete updated.project
  return updated
}
