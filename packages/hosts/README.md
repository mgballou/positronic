# @positronic/hosts

Agent hosts: this machine and any reached over SSH. How to use them is in
[docs/second-host.md](../../docs/second-host.md).

- `parseHosts` types and checks the config's `hosts`.
- `placeStart` is the pure choice of a host; `readMemory` parses each OS's memory
  report. A report that cannot be read is never room to start.
- `hostFleet` wraps the daemon's pane runtime and routes each task to the host it
  was placed on. A host that does not answer reads as `unknown`, never closed,
  until its grace passes.
- `placementHolds` holds a row no host can take, and releases it.
- `hostChecks` and `statusText` serve `doctor` and `status`.

Everything that leaves this machine goes through a `Shell` (`hostShell`), so tests
pass their own. `test/loopback.ts` builds a second host in a scratch folder.
