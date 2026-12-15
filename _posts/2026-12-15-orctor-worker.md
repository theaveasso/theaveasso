---
layout: post
title: "Building orctor, part 3: the worker"
description: "orctor's worker now takes tasks off a queue and starts or stops their containers. Part 3: desired state vs current state, a small state table, RunTask in four blocks, and testing it all without Docker."
series: "Building an orchestrator in Go"
part: 3
reading: 6
---

In [part 2]({{ '/blog/orctor-docker-runtime/' | relative_url }}) orctor learned to run a container. Now the **worker** uses that to do its job: take tasks, start them, stop them.

The code is on [GitHub](https://github.com/theaveasso/Orctor).

## The idea: wanted vs have

The worker keeps two things:

- **Queue** = what the manager **wants**. "Put task X in state S."
- **Db** = what the worker **has**. Every task it has seen, and its current state.

```go
type Worker struct {
	Name      string
	Queue     queue.Queue[task.Task]   // wanted
	Db        map[uuid.UUID]*task.Task // have
	TaskCount int
	Runtime   runtime.Runtime
}
```

The worker's job is to close the gap between the two. One task at a time.

This is a tiny version of how Kubernetes works. You say what you want. A loop keeps making it true.

## Which moves are allowed

A task can't jump anywhere it likes. A finished task shouldn't start again. A running task shouldn't go back to pending.

So there's a table of allowed moves:

```go
var transitions = map[State][]State{
	Pending:   {Scheduled},
	Scheduled: {Scheduled, Running, Failed},
	Running:   {Running, Completed, Failed},
	Completed: {},
	Failed:    {},
}

func ValidStateTransition(src, dst State) bool {
	return slices.Contains(transitions[src], dst)
}
```

One row looks odd: **Scheduled → Scheduled**. It's needed.

The first time the worker sees a task, it saves the queued copy into Db. Now both copies say Scheduled. Without that row, every new task would be rejected.

## Start and stop

Two small helpers. Both talk to the runtime, never to Docker directly.

**StartTask:** run the container, save the result.

- Worked → state is **Running**, save the container ID.
- Failed → state is **Failed**. Still save the container ID if there is one, so it can be cleaned up.

**StopTask:** stop the container, then mark the task **Completed**.

- If the stop fails, the task keeps its old state. That way it can be retried.
- If I marked it Completed anyway, the worker would think the container is gone while it's still running.

## RunTask, in four blocks

This is the heart of the worker. It was also the hardest function so far for me: four ideas meet in one place. Split into blocks, each one is small.

**1. Get a task, or stop.**

```go
queued, ok := w.Queue.Dequeue()
if !ok {
	return nil // nothing to do
}
```

**2. Find what we already know about it.**

```go
persisted, seen := w.Db[queued.ID]
if !seen {
	persisted = &queued
	w.Db[queued.ID] = persisted
}
```

**3. Is this move allowed?**

```go
if !task.ValidStateTransition(persisted.State, queued.State) {
	return fmt.Errorf("worker task %s: %s -> %s: %w",
		queued.ID, persisted.State, queued.State, ErrInvalidTransition)
}
```

**4. Do it.**

```go
switch queued.State {
case task.Scheduled:
	return w.StartTask(ctx, queued)
case task.Completed:
	return w.StopTask(ctx, *persisted)
default:
	return fmt.Errorf("worker task %s: don't know how to reach %s", queued.ID, queued.State)
}
```

Every block can leave early with `return`. The happy path is whatever's left at the bottom.

### The one design question

Look at the stop case: `StopTask(ctx, *persisted)`, not `queued`.

A stop request from the manager just says "stop task X". It doesn't know the container ID. Only the worker knows that, in its Db. So the stop has to use the worker's own copy.

## A Go thing I learned: `v, ok := m[key]`

A map lookup can return two values:

```go
persisted, seen := w.Db[queued.ID]
```

- Key is there → the value, and `true`.
- Key is missing → the zero value (here `nil`), and `false`.

Why not just check the value? Because "missing" and "stored a zero" look the same:

```go
counts := map[string]int{"a": 0}
counts["a"] // 0, stored
counts["b"] // 0, missing!
```

The same `, ok` shape shows up in three places in Go: map lookups, type assertions, and channel receives. My queue's `Dequeue()` uses it too. "Nothing there" is a normal answer, not an error.

## Testing without Docker

This is where the runtime interface from part 2 pays off. The tests use a fake:

```go
type fakeRuntime struct {
	runErr  error
	runs    []task.Config
	stopped []string
}

func (f *fakeRuntime) Run(_ context.Context, cfg task.Config) (string, error) {
	f.runs = append(f.runs, cfg)
	if f.runErr != nil {
		return "", f.runErr
	}
	return "container-1", nil
}
```

It records what the worker asked for. Five tests, no Docker needed:

1. Empty queue does nothing.
2. A new Scheduled task starts and ends up Running.
3. A Completed task stops **the container the worker already knows**.
4. An invalid move (Running → Pending) is rejected, and the runtime is never called.
5. A failed start is recorded as Failed.

Test 3 is the one that checks the design question above.

## Running it for real

A small demo in `cmd/main.go`: start a web server, wait 30 seconds, stop it.

```
starting task b879ef30-a5ef-42e2-a079-b84f6d6a14b1
docker pulling strm/helloworld-http
docker pulled strm/helloworld-http in 2.505s
task b879ef30-... running in container a112859bfbe2
running for 30s (Ctrl+C to stop early)
stopping task b879ef30-...
task b879ef30-... stopped, container a112859bfbe2 removed
```

While it runs, `docker ps` shows the port, and the page says `Hello from a112859bfbe2`.

## Three small lessons from running it

**1. Silence looks like a hang.**
The very first run sat for 49 seconds with no output. It was downloading the image. Now the runtime logs one line before the pull and one after, with the time. Later runs say `pulled in 2.5s`, so I know right away if a slow start is the download or something else.

**2. Ctrl+C still has to clean up.**
Stopping early cancels the main context. If the stop used that same context, it would fail instantly and leave the container running. So the stop uses a fresh `context.Background()`.

**3. Fixed names collide.**
The demo names its container `orctor-test-1`. Two runs at the same time failed with "name already in use". Real orchestrators add a random suffix, like Kubernetes' `web-7d9f8c-x2k4p`. orctor will do the same, using part of the task ID.

## Next

Right now I call `AddTask` and `RunTask` by hand in `main.go`. Next, the worker gets an **HTTP API**, so the manager can send it tasks over the network.
