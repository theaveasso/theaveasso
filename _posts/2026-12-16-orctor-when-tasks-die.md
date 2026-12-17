---
layout: post
title: "orctor: when tasks die"
description: "Health checks and restarts in orctor: who decides a task is dead, why restarts stay on the same worker, and three timing bugs that only showed up against real Docker."
series: "Building an orchestrator in Go"
part: 4
reading: 4
---

Until now, a crashed container in orctor stayed **Running** forever. Nothing looked again.

Now two loops watch tasks, each at a different level:

```
worker  every 5s   inspect containers  ── crashed?   → mark Failed
manager every 15s  GET <task>/health   ── not 200?   → restart on the same worker
                                          Failed?    → restart (max 3)
```

- The worker answers "**is the process alive?**"
- The manager answers "**is it doing its job?**"

Docker can't tell you about a process that is alive but deadlocked, or returning 500s. A health check can.

Code: [commit 5184800](https://github.com/theaveasso/Orctor/commit/5184800)

## 1. Health is a policy, separate from the mechanism

`checkHealth` and `restartTask` are mechanism. Every decision lives in one place:

```go
switch t.State {
case task.Failed:
	// crashed: restart
case task.Running:
	if t.HealthCheck == "" || len(t.HostPorts) == 0 || time.Since(t.StartTime) < startupGrace {
		continue // nothing to check, ports unknown, or still booting
	}
	if err := m.checkHealth(ctx, t); err == nil {
		continue // healthy
	}
default:
	continue // starting, or stopped on purpose
}
m.restartTask(ctx, t)
```

Every path that should *not* restart says so explicitly. My first draft fell through to the restart unless it hit a `continue`, and it restarted every healthy task every 15 seconds.

Kubernetes splits it the same way. Probes have `initialDelaySeconds` (my grace period) and `failureThreshold`, and the restart policy is separate from both.

## 2. A restart is a new instance of the same task

The task ID stays the same. The container is replaced. Two consequences:

- **The state machine has to allow it.** `Failed → Scheduled` and `Running → Scheduled` are now valid. `Completed` stays final: if a user stopped a task, orctor must never bring it back.
- **The old container goes first.** Names are `orctor-<id>`, so the exited container would block the new one. Since `Stop` is idempotent, "already gone" and "exited" are handled by the same call.

Restarts go to the worker that owns the task, the same routing rule as stops. `RestartCount` is increased only after the worker accepts the restart.

## 3. Three bugs that only real Docker found

The unit tests passed. Then I ran a healthy and an unhealthy [echo server](https://hub.docker.com/r/timboring/echo-server) for two minutes:

```
/health      restarts 1   ← should be 0
/healthfail  restarts 3
```

All three bugs had the same cause: **state moves through loops running at different speeds** (worker sync 5 s, manager update 5 s, health check 15 s), so decisions were made on stale copies.

| Symptom | Cause | Fix |
|---|---|---|
| A healthy task restarted with "no published port" | Ports arrive through two 5 s loops, so the 10 s grace period ran out first | Unknown is not unhealthy: skip until ports are reported |
| A check hit the **old** container's port: "connection refused" | The manager's copy of the task carried old `HostPorts` into the new instance | Never carry facts from an old instance into a new one: clear ports on restart |
| The worker logged a restart as a crash | Sync inspected the old container mid-removal, while `Db` still said Running | Announce the change before the slow work: mark Scheduled, then remove |

The third one is a classic lost update. The worker's sync takes a snapshot, releases the lock to call Docker, then re-checks before writing. That re-check only works if every other writer **updates state before doing I/O**, not after.

Each bug now has a test. The race tests use a hook in the fake runtime that runs *inside* `Inspect` or `Stop`, so the bad interleaving happens on every run instead of once in a while.

After the fixes:

```
unhealthy: GET :32776/healthfail: 500 → restart 1 of 3
unhealthy: GET :32777/healthfail: 500 → restart 2 of 3
unhealthy: GET :32778/healthfail: 500 → restart 3 of 3
```

Each restart is checked on its own new port. The healthy task is never touched.

## What I'd change next

- **Backoff instead of a flat cap.** Three restarts 15 s apart, then nothing. Kubernetes' CrashLoopBackOff waits 10 s, 20 s, 40 s… up to 5 minutes, and never fully gives up.
- **A visible "gave up" state.** After 3 restarts, an unhealthy task still shows Running. It should say why it was abandoned.

**Next:** [retries and failure thresholds]({{ '/blog/orctor-retries-and-thresholds/' | relative_url }}).
