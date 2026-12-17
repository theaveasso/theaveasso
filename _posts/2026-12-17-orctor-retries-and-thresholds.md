---
layout: post
title: "orctor: retries and failure thresholds"
description: "How orctor decides when to try again and when to give up: one owner for retries, exponential backoff with jitter, which errors are worth retrying, and why one failed health check is not enough."
series: "Building an orchestrator in Go"
part: 5
reading: 4
---

orctor had two opposite problems with failure.

- **It never gave up.** A send to a dead worker went back on the queue and was tried again every second, forever.
- **It gave up too fast.** One failed health check restarted a healthy container. I saw it happen: a single "connection refused" from a Docker Desktop port blip.

Both are the same question asked at different levels: **is this failure going to last?**

Code: [commit c0fc198](https://github.com/theaveasso/Orctor/commit/c0fc198) (retries), [commit def0c3c](https://github.com/theaveasso/Orctor/commit/def0c3c) (thresholds)

## 1. Retries have exactly one owner

Before, the retry decision lived in three places: `sendStart` re-queued on two different errors, and `sendStop` on a third. Adding backoff meant moving that decision into `SendWork`. My first version moved it but left the old calls in place, so every failure was queued **twice**: 1 copy, then 2, then 4. That's a thundering herd, created by the orchestrator against its own worker.

Now `sendStart` and `sendStop` only report errors. `SendWork` alone decides: drop, retry later, or give up after 5 attempts. The attempt count and the "not before" time live in a manager-only wrapper around the event, so none of it leaks into the API the worker sees.

## 2. Backoff: double, cap, and check before you multiply

```go
func Backoff(attempt int, base, max time.Duration) time.Duration {
	if attempt <= 0 {
		return base // a bad input still waits: never retry instantly
	}
	d := base
	for range attempt - 1 {
		if d >= max {
			return max // stop before doubling, so attempt 100 can't overflow
		}
		d *= 2
	}
	return min(d, max)
}
```

`time.Duration` is an `int64` of nanoseconds. Doubling 1 s about 35 times goes past it and wraps around to a **negative** wait, which means retrying in a tight loop. Checking against `max` *before* each doubling makes that impossible. The table test has a row for `attempt: 100` for exactly this reason.

The actual wait is **full jitter**: a random duration in `[0, backoff]`. Without it, every task that failed at the same moment retries at the same moment, and the waves never break up. `Jitter` takes its random source as a parameter, so tests pass a fixed function and get an exact answer.

The trade-off: full jitter can pick 0, an instant retry. "Equal jitter" (half fixed, half random) always waits at least half. With a 1 s base I accepted the occasional fast retry in exchange for the best spread.

## 3. Retry only what could change

One question decides every case: **if I send the exact same request later, could the answer be different?**

| Failure | Retry? | Why |
|---|---|---|
| connection refused, timeout | yes | the worker never answered; it may be back |
| 5xx | yes | the worker had trouble; it may recover |
| 4xx | no | the request itself is wrong |
| stop for a task no worker owns | no | nothing will ever change on our side |

The last row was a real bug. "No worker has it" is our own error, not an HTTP status, so the generic check classified it as "no answer" and retried it. It's now a sentinel (`errNoOwner`) checked before anything else.

## 4. A health check needs a streak, not a single failure

A task is restarted after **3 failed checks in a row**, the same default as a Kubernetes probe's `failureThreshold`. That gives two counters with different lifetimes:

| Counter | Counts | Reset |
|---|---|---|
| health failures | failed checks for **this container** | on a passing check, and on restart |
| `RestartCount` | restarts for **this task** | never; stop after 3 |

Resetting on restart matters: otherwise the new container inherits a count of 3 and is killed after its first bad check.

The counter is a map keyed by task ID. The subtle part was cleanup. The health loop has five exits (gave up, healthy, not running, below threshold, restart), and every one has to leave the map right, or stopped tasks leave entries behind forever. Deleting the key *is* the reset, since a missing key reads as 0. The counter is its own small type with its own lock, so it never shares the manager's mutex.

## In practice

One real worker, one address that refuses connections, a healthy echo server and one whose health check always returns 500:

```
manager: send task 34261975 to localhost:5599: connection refused
manager: sent task 34261975 to localhost:5555
manager: task 34261975 unhealthy (1/3): GET :32769/healthfail: server replied 500
manager: task 34261975 unhealthy (2/3): GET :32769/healthfail: server replied 500
manager: task 34261975 unhealthy (3/3): GET :32769/healthfail: server replied 500
manager: restarted task 34261975 on localhost:5555 (restart 1 of 3)
manager: task 34261975 unhealthy (1/3): GET :32771/healthfail: server replied 500
```

The healthy tasks ran the whole time with 0 restarts.

The first two lines hide a weakness. The retry reached the live worker only because round-robin moved on to the next node. With no live node left, or less lucky ordering, it would have tried the dead worker 5 times and dropped the task.

## What I'd change next

- **A circuit breaker per worker.** After a few failures, stop scheduling onto that worker for a while instead of hoping retries land elsewhere.
- **Never drop work silently.** Kubernetes keeps an unschedulable pod Pending and retries whenever the cluster changes. orctor logs "giving up" and forgets the task. It should stay visible with a reason.
- **Restart backoff.** Three restarts, then nothing. `CrashLoopBackOff` waits 10 s, 20 s, 40 s… up to 5 minutes, using the same `Backoff` function.
