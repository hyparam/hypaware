// @ts-check

/**
 * A pid no process holds for the whole run, on every platform the suite runs
 * on, for a fixture that names a process that is gone.
 *
 * A fixed small number is not one: Linux hands out pids up to `pid_max`,
 * which can be 4194304, so `999999` can belong to a live process and the
 * test then takes it for the daemon (hyparam/hypaware#3120). This one is out
 * of the range pids are issued from: above Linux's hard limit of 2^22 and
 * macOS's 99999, and far above Windows pids, which are multiples of 4 drawn
 * from a handle table that stays in the low millions. So it cannot be issued
 * later in the run either, which the pid of a child that has exited can be
 * (Windows reuses pids soon).
 *
 * Checked when it is handed out, so a platform that broke the rule would fail
 * here by name rather than in the test that used it.
 *
 * @returns {number}
 */
export function unissuedPid() {
  const pid = 2_147_483_646
  try {
    process.kill(pid, 0)
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ESRCH') return pid
    throw new Error(`unissuedPid: signal 0 to ${pid} failed with ${/** @type {NodeJS.ErrnoException} */ (err).code}, not ESRCH`)
  }
  throw new Error(`unissuedPid: ${pid} is held by a live process on this host`)
}
