import { healthy, row, simulation } from '../apps/daemon/test/fixtures/weekly.js'

const s = await simulation()
try {
  await s.rows([row(s.root, 'gpu-unity', 'unity', 'claude', true), row(s.root, 'critic', 'critic'), row(s.root, 'engine', 'positronic', 'codex'), row(s.root, 'game', 'arcade')])
  s.health({ ...healthy, gpuBusy: true })
  await s.controller.tick()
  s.at('09:30:00'); await s.controller.tick()
  s.at('10:00:00'); s.health({ ...healthy, gpuBusy: true, memoryFreeGB: 1.5 }); await s.controller.tick()
  await s.finish('critic')
  s.at('10:02:00'); s.health({ ...healthy, gpuBusy: true }); await s.controller.tick()
  s.at('13:00:00'); await s.controller.tick()
  s.at('13:30:00'); await s.controller.tick()
  s.at('14:00:00'); s.health({ ...healthy, diskFreeGB: 39 }); await s.controller.tick()
  s.at('17:00:00'); await s.controller.tick()
  console.log('SIMULATED DAY — fixed clock and fake devices/adapters; no real agents, services or cleanup.')
  for (const event of s.controller.state.history) console.log(`${new Date(event.at).toISOString()} ${event.run} ${event.action} ${event.row ?? '-'}: ${event.reason}${event.until === null ? '' : `; bound ${new Date(event.until).toISOString()}`}${event.target === null ? '' : `; next ${event.target}`}`)
  console.log(`Started: ${s.launched.join(', ')}. Offloads: ${s.offloads}. Alerts: ${s.messages.length}.`)
} finally { await s.close() }
