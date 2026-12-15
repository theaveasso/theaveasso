---
layout: post
title: "Building orctor, part 6: the manager"
description: "orctor now has a brain. Part 6: the manager picks a worker round robin, sends it tasks over HTTP, and polls workers for the real state. Plus which errors to retry, and why the manager saves a task only after the worker says yes."
series: "Building an orchestrator in Go"
part: 6
reading: 7
---

Parts 2 to 5 built the **worker**: it runs containers, takes tasks over HTTP, and reports how busy it is.

But users shouldn't talk to workers. They'd have to know how many there are, and pick one. That's the **manager's** job.

The code is on [GitHub](https://github.com/theaveasso/Orctor).

## What the manager does

Four jobs:

1. **Take** tasks from users.
2. **Pick** a worker for each one.
3. **Send** the task to that worker (`POST /tasks`).
4. **Check** every worker for what's really happening (`GET /tasks`).

```
 user ──task──▶ Manager ──POST /tasks──▶ Worker ──▶ Docker
                   ▲                        │
                   └──── GET /tasks ────────┘
```

The manager never touches Docker. It only talks to workers.

## The struct

```go
type Manager struct {
	mu         sync.Mutex
	client     *http.Client
	nextWorker int

	Pending       queue.Queue[task.TaskEvent]
	TaskDb        map[uuid.UUID]*task.Task
	EventDb       map[uuid.UUID]*task.TaskEvent
	Workers       []string // "host:port" of each worker API
	WorkerTaskMap map[string][]uuid.UUID
	TaskWorkerMap map[uuid.UUID]string
}
```

- **Pending:** tasks waiting to be sent.
- **TaskDb:** every task the manager has sent, and what it believes their state is.
- **EventDb:** the original requests, with when they came in.
- **WorkerTaskMap / TaskWorkerMap:** which worker has which task, both ways.

## Picking a worker: round robin

The simplest fair rule: take turns. Worker 0, 1, 2, then back to 0.

```go
// selectWorker picks the next worker, round robin.
// Caller must hold m.mu.
func (m *Manager) selectWorker() (string, error) {
	if len(m.Workers) == 0 {
		return "", ErrNoWorkers
	}

	worker := m.Workers[m.nextWorker%len(m.Workers)]
	m.nextWorker++
	return worker, nil
}
```

`%` (remainder) does the wrapping. With 3 workers: `0%3=0`, `1%3=1`, `2%3=2`, `3%3=0`...

It ignores how busy each worker is. That's fine for now. The metrics from part 5 are there for a smarter scheduler later.

## Sending a task

```go
func (m *Manager) SendWork(ctx context.Context) error {
	m.mu.Lock()
	taskEvent, ok := m.Pending.Dequeue()
	if !ok {
		m.mu.Unlock()
		return nil
	}
	worker, err := m.selectWorker()
	m.mu.Unlock()
	if err != nil {
		m.AddTask(taskEvent) // put it back
		return err
	}

	taskEvent.Task.State = task.Scheduled
	if err := m.postTask(ctx, worker, taskEvent); err != nil {
		if !errors.Is(err, errRejected) {
			m.AddTask(taskEvent) // worker down: try again later
		}
		return fmt.Errorf("manager send task %s to %s: %w", taskEvent.ID, worker, err)
	}

	m.mu.Lock()
	t := taskEvent.Task
	m.TaskDb[t.ID] = &t
	m.EventDb[taskEvent.ID] = &taskEvent
	m.WorkerTaskMap[worker] = append(m.WorkerTaskMap[worker], t.ID)
	m.TaskWorkerMap[t.ID] = worker
	m.mu.Unlock()

	return nil
}
```

Same lock pattern as the worker: lock to take from the queue, **unlock before the network call**, lock again to save. A slow worker never freezes the manager.

### Decision 1: save only after the worker says yes

The manager writes to `TaskDb` **after** the worker answers 201. Not before.

If it saved first and the send then failed, the manager would believe a worker has a task that no worker ever received. Its view of the world would be wrong from the start.

### Decision 2: which errors to retry

Not every failure is the same:

| What happened | Meaning | Retry? |
|---|---|---|
| Can't connect | The worker never saw the task | **Yes**, put it back on the queue |
| Worker answers 400 | The worker read it and said no | **No**, sending it again gets the same no |

Retrying a 400 would loop forever. So `postTask` marks "the worker said no" with a sentinel error:

```go
var errRejected = errors.New("worker rejected task")

// inside postTask
if resp.StatusCode != http.StatusCreated {
	var e struct {
		Error string `json:"error"`
	}
	json.NewDecoder(resp.Body).Decode(&e)
	return fmt.Errorf("%w: %s: %s", errRejected, resp.Status, e.Error)
}
```

`%w` wraps it, and the caller checks with `errors.Is(err, errRejected)`. Same trick as `ErrInvalidTransition` in the worker.

### A bug I wrote: errors that say "success"

My first `postTask` had this:

```go
resp, err := m.client.Do(req)
if err != nil {
	return nil   // should be: return err
}
```

If the worker was down, `postTask` said "all good". The manager saved the task as sent. It was never retried. The task just vanished.

It compiles and looks fine at a glance. That's what makes `return nil` in an error branch so easy to miss.

### Small but important: timeouts and closing bodies

```go
client: &http.Client{Timeout: 10 * time.Second},
```

The default Go HTTP client has **no timeout**. If a worker hangs, the manager hangs with it, forever. 10 seconds is the most a worker can stall it.

And every response gets `defer resp.Body.Close()`. Without it, connections leak, a few at a time, until the manager can't open any more.

## Checking what's real

A 201 only means "the worker queued it". The image might not exist. The disk might be full. The manager has to ask.

```go
func (m *Manager) UpdateTasks(ctx context.Context) {
	for _, w := range m.Workers {
		tasks, err := m.getTasks(ctx, w)
		if err != nil {
			log.Printf("manager: update from %s: %v", w, err)
			continue
		}

		m.mu.Lock()
		for _, t := range tasks {
			mt, ok := m.TaskDb[t.ID]
			if !ok {
				continue // not one of ours
			}
			mt.State = t.State
			mt.StartTime = t.StartTime
			mt.FinishTime = t.FinishTime
			mt.ContainerID = t.ContainerID
		}
		m.mu.Unlock()
	}
}
```

The worker is the source of truth. The manager just copies what it says.

Two `continue`s, on purpose:

- **One worker is down?** Skip it, check the others. Don't give up on the whole cluster.
- **A task the manager doesn't know?** Skip that one task, keep going through the rest.

This is the same "wanted vs have" idea from the worker, one level up. The manager's `TaskDb` is what it believes. The workers know what's true.

## Running it

For now, one process runs a worker **and** a manager. The manager gets three tasks at startup, then two loops run:

```go
func runManager(ctx context.Context, m *manager.Manager) {
	send := time.NewTicker(time.Second)
	update := time.NewTicker(time.Second)
	defer send.Stop()
	defer update.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-send.C:
			if err := m.SendWork(ctx); err != nil {
				log.Printf("manager: %v", err)
			}
		case <-update.C:
			m.UpdateTasks(ctx)
			for _, t := range m.GetTasks() {
				log.Printf("manager: task %s %s", t.ID, t.State)
			}
		}
	}
}
```

Real output, trimmed:

```
worker API on http://localhost:5555
manager: sent task e16c13c9-... to localhost:5555
manager: task e16c13c9-... Scheduled
manager: sent task 44964cfd-... to localhost:5555
manager: sent task c96ab92b-... to localhost:5555
docker pulled strm/helloworld-http in 2.068s
task e16c13c9-... running in container 691fca6aafb9
task 44964cfd-... running in container 175014e3656c
task c96ab92b-... running in container 9ecb96e69d26
manager: task 44964cfd-... Running
manager: task c96ab92b-... Running
manager: task e16c13c9-... Running
```

You can see the two views meet. The manager says **Scheduled** right after sending. A few seconds later, after the worker starts the containers, `UpdateTasks` brings back **Running**.

```
$ docker ps
orctor-2-c96ab92b   Up 4 seconds   0.0.0.0:32779->80/tcp
orctor-1-44964cfd   Up 6 seconds   0.0.0.0:32778->80/tcp
orctor-0-e16c13c9   Up 8 seconds   0.0.0.0:32777->80/tcp
```

Each container name ends with part of its task ID. In part 3, fixed names crashed into each other. Now they can't.

## Testing it without a real worker

Go's `httptest` package can run a fake worker in the test itself. Five checks, all under the race detector:

1. Round robin goes `a b c a b c`. No workers gives `ErrNoWorkers`.
2. A 201 lands in `TaskDb`, and the next update brings back Running.
3. A worker that's down: the task goes back on the queue, nothing is saved.
4. A worker that says 400: the task is **not** retried, nothing is saved.
5. 120 calls at once to add, send, update and list: no race.

## What's still missing

- **Users can't reach the manager.** Tasks are hardcoded in `main.go`. The manager needs its own API.
- **Failed tasks just stay failed.** A rejected task is only logged. Restarting failures comes later.
- **Round robin is blind.** It doesn't look at the metrics yet.

## Next

An **API for the manager**, so users can submit and stop tasks with curl instead of editing `main.go`.
