import type { MachineInstance } from '@positronic/records'

export const instance = (
  name: string,
  folder: string,
  session = `${name}-session`,
  asksFrom: readonly string[] = [],
): MachineInstance => ({
  name,
  folder,
  session,
  socket: `/sockets/${session}.sock`,
  chatRole: name,
  asks: { from: [...asksFrom] },
})
