---
type: Fixed
---
- **The zero-config smoke no longer holds back the reconcile it waits for.** The smoke script
  polled `get_index_status` every 500 ms, and every tool call restarts the idle window
  (`indexing.backgroundEmbed.idleMs`, 2000 ms) that the boot reconcile's embed pass waits for, so
  the poll could keep reconcile pending until the 30 second deferral cap. It now polls every
  2500 ms. The test that runs the smoke passes a reconcile deadline shorter than its own kill
  timeout and checks how the child ended before it reads the output, so a timeout is reported as a
  timeout. Script and test only; nothing to do.
