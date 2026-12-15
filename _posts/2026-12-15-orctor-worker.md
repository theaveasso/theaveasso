---
layout: post
title: "orctor: the worker"
description: "The orctor worker: a narrow runtime interface over Docker, idempotent stops, an explicit state machine, and a reconcile loop that never holds a lock across I/O."
series: "Building an orchestrator in Go"
part: 2
reading: 4
---

The worker has one job: make the containers on its machine match what it has been asked for. This post covers the four decisions that shape it.

Code: [internal/worker](https://github.com/theaveasso/Orctor/tree/main/internal/worker), [internal/runtime](https://github.com/theaveasso/Orctor/tree/main/internal/runtime)

## 1. A narrow runtime seam

The worker never imports Docker. It depends on three methods:

```go
type Runtime interface {
	Run(ctx context.Context, cfg task.Config) (containerID string, err error)
	Stop(ctx context.Context, containerID string) error
	Inspect(ctx context.Context, containerID string) (task.State, error)
}
```

This buys two things. Worker logic is tested against a fake runtime: no Docker, and it runs under `-race`. And containerd or Podman would be one new package, with the worker unchanged.

The Docker implementation is where the platform quirks stay contained:
- An image pull isn't finished until its stream is read to the end.
- An empty restart policy has to be sent as `"no"`.
- CPU limits are in nano-CPUs.
- If start fails after create, `Run` still returns the container ID, so the caller can clean up.

## 2. Stop is idempotent

```go
if _, err := d.client.ContainerStop(ctx, id, client.ContainerStopOptions{}); err != nil {
	if cerrdefs.IsNotFound(err) {
		return nil // already gone: the goal is reached
	}
	return fmt.Errorf("docker stop %s: %w", id, err)
}
```

Over a network, the manager can't tell "the stop failed" from "the stop worked but the reply was lost". So it retries, and every retry has to be safe. Treating NotFound as success is what makes it safe.

`Inspect` follows the same rule: translate to a small, closed set of states, and refuse to guess. An exit code of 0 with `OOMKilled` is a **Failed** task. A Docker state orctor doesn't know is an **error**, never a default.

## 3. Desired vs actual, with explicit transitions

```go
type Worker struct {
	mu    sync.Mutex
	Queue queue.Queue[task.Task]   // desired: "put task X in state S"
	Db    map[uuid.UUID]*task.Task // actual: what this worker has done
	// ...
}
```

Each loop iteration takes one request, compares it with what the worker knows, checks the move against the transition table, and acts:

```go
if !task.ValidStateTransition(current.State, queued.State) {
	return fmt.Errorf("task %s: %s -> %s: %w", queued.ID, current.State, queued.State, ErrInvalidTransition)
}
switch queued.State {
case task.Scheduled:
	return w.StartTask(ctx, queued)
case task.Completed:
	return w.StopTask(ctx, current) // the worker's copy has the container ID
}
```

That last line is a design point: a stop request carries only a task ID. Only the worker knows which container that task maps to, so the stop has to use the worker's own record, not the request.

A failed stop leaves the task in its old state on purpose. That way it's retried, and it isn't marked Completed while the container is still running.

## 4. Never hold a lock across I/O

The worker's API handlers, the run loop and the stats collector all touch `Db` at the same time. The rules:
- Lock every access.
- Copy data out instead of sharing pointers.
- **Release the lock before calling Docker.**

```go
w.mu.Lock()
queued, ok := w.Queue.Dequeue()
// ... look up, copy into current ...
w.mu.Unlock()

w.StartTask(ctx, queued) // may take a minute to pull an image
```

If the lock were held during a 49-second image pull, every `GET /tasks` would hang for 49 seconds. Getting this wrong showed up twice during the build: once as a deadlock (an early return that skipped `Unlock`), and once as a hang (a helper locking a mutex its caller already held). The worker's tests now run under `-race` as a matter of course.

## Running it

```
docker pulling strm/helloworld-http
docker pulled strm/helloworld-http in 2.505s
task b879ef30 running in container a112859bfbe2
task b879ef30 stopped, container a112859bfbe2 removed
```

Containers are named `orctor-<task-id-prefix>`. Fixed names collide as soon as two tasks run at once.

**Next:** [the control plane]({{ '/blog/orctor-control-plane/' | relative_url }}), where the manager drives many of these workers over HTTP.
