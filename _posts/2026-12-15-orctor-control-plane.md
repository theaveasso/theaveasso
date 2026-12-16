---
layout: post
title: "orctor: the control plane"
description: "orctor's manager drives workers over HTTP: which failures to retry, why stops can't be round-robin, why the manager trusts workers over itself, and where this design differs from Kubernetes."
series: "Building an orchestrator in Go"
part: 3
reading: 5
---

orctor now has two HTTP APIs. Users talk to the manager; the manager talks to workers.

```
 user ──▶ Manager :5556 ──POST/DELETE /tasks──▶ Worker :5555 ──▶ Docker
                ▲                                   │
                └──────── GET /tasks (poll) ────────┘
```

| API | Caller | Routes |
|---|---|---|
| Manager | users | `POST /tasks`, `GET /tasks`, `DELETE /tasks/{id}` |
| Worker | the manager only | the same three, plus `GET /stats` |

A user sends only `{"Task":{"Image":"nginx"}}`. The manager fills in the IDs and a collision-free container name.

Code: [internal/manager](https://github.com/theaveasso/Orctor/tree/main/internal/manager)

## 1. Record only what the worker accepted

The manager writes a task into its state **after** the worker returns 201, never before. If it recorded first and the send then failed, it would believe a worker owns a task that no worker has ever seen. That's a wrong view of the cluster from the very first step.

## 2. Classify failures before retrying

Not every failure means the same thing:

| What happened | What it means | Action |
|---|---|---|
| Connection error or timeout | the worker never saw the task | requeue it |
| Worker replies 4xx | the worker saw it and said no | don't retry |

Retrying a rejection is an infinite loop. A sentinel error carries the distinction up to the caller:

```go
var errRejected = errors.New("worker rejected task")

if err := m.postTask(ctx, worker, te); err != nil {
	if !errors.Is(err, errRejected) {
		m.AddTask(te) // transient: try again later
	}
	return err
}
```

The worst bug in this layer was the opposite mistake: an early `return nil` in the connection-error branch. A dead worker looked like a success, so the task was recorded as sent and never retried. It compiled cleanly and looked fine at a glance.

## 3. Starts are placement; stops are routing

A start can go to **any** worker, so round-robin is fine for now. A stop has exactly **one** valid destination: the worker that runs the container. Send stops round-robin across two workers, and half of them go to a worker that has never seen the task.

The manager already records ownership when a start succeeds, so stops are routed by lookup:

```go
func (m *Manager) SendWork(ctx context.Context) error {
	// ... dequeue te ...
	if te.State == task.Completed {
		return m.sendStop(ctx, te) // TaskWorkerMap[te.Task.ID]
	}
	return m.sendStart(ctx, te) // selectWorker(): round-robin
}
```

A stop for a task with no owner fails without being requeued. Ownership only exists after a successful start, so waiting can't fix it. I checked this against two fake workers, using `httptest`: every stop landed on the owner.

## 4. Workers are the source of truth

A 201 only means "queued". The image might not exist, or the disk might be full. So the manager polls every worker and **overwrites** its own view with what the worker reports. It never marks a task Completed on its own; it waits for the worker to report it.

One unreachable worker is skipped, not fatal. A task the manager doesn't know is ignored, not a reason to abort the loop.

## 5. The boring parts that matter

- **Every HTTP call has a timeout.** Go's default client has none, so one hung worker would freeze the manager forever.
- **No lock is held across a network call.** The same rule as in the worker.
- **`/stats` collects in its own goroutine.** A slow image pull can't make metrics go stale. (On the first sample, CPU usage reads 0 because it needs two samples to compute a delta.)
- **Settings load once, and are validated together:** flags > environment > `.env` > defaults. All errors are reported in one run using `errors.Join`. Only `main` reads the environment; packages receive plain values.
- **`http.ErrServerClosed` is success.** Treating it as fatal killed the process before the second server could shut down cleanly.

## Where this differs from Kubernetes

orctor **pushes** work to workers and **polls** them for state. Kubernetes reverses both directions. The kubelet **watches** the API server for pods assigned to its node, and **pushes** status updates back. Nothing calls the kubelet to start a pod.

That gives Kubernetes three things orctor lacks:
- Workers only need outbound connectivity, which works through NAT and firewalls.
- State changes arrive the moment they happen, instead of once per poll interval.
- There's a single source of truth in place of two views that can drift apart.

Push-and-poll is simpler, and it's the right first version. Once the core is done, the plan is to move manager–worker traffic to gRPC with a streaming watch.

## Running it

```
manager API on http://localhost:5556
worker API on http://localhost:5555
manager: sent task 36cc26b6 to localhost:5555
task 36cc26b6 running in container d0a88b651a5a
manager: sent stop for task 36cc26b6 to localhost:5555
task 36cc26b6 stopped, container d0a88b651a5a removed
```

**Next:** [when tasks die]({{ '/blog/orctor-when-tasks-die/' | relative_url }}): health checks and restarts.
