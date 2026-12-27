// Only signal a POSIX group when this runtime created its leader as detached.
// Test doubles and other children retain ordinary single-process semantics.
const cp = require("node:child_process");
const ownedGroups = new WeakSet();
function registerBackendChild(child, detached) {
  if (detached && child instanceof cp.ChildProcess && child.pid > 0) ownedGroups.add(child);
}
function signalManagedChild(child, signal = "SIGTERM") {
  // An abort can arrive after exit but before the stdio close event.
  // At that point the OS may already have reused the PID.
  if (child instanceof cp.ChildProcess && (child.exitCode != null || child.signalCode != null)) return;
  if (process.platform === "win32" && child instanceof cp.ChildProcess && child.pid > 0) {
    const result = cp.spawnSync("taskkill", ["/PID",String(child.pid),"/T","/F"],{windowsHide:true,timeout:3000});
    if (result.status === 0) return;
  }
  if (ownedGroups.has(child)) {
    // Cancellation/shutdown abandons the result. A decoder can ignore TERM
    // while its supervisor exits; escalating later could address a recycled
    // PID. Stop the still-owned group once, as Windows /T /F does.
    try { process.kill(-child.pid, "SIGKILL"); return; }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  child?.kill?.(signal);
}
module.exports = { registerBackendChild, signalManagedChild };
