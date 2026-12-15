---
layout: post
title: "Building orctor, part 4: an HTTP API for the worker"
description: "orctor's worker now takes tasks over HTTP. Part 4: three routes with Go's standard router, why handlers only queue work, and the lock I got wrong twice before the race detector was happy."
series: "Building an orchestrator in Go"
part: 4
reading: 7
---

In [part 3]({{ '/blog/orctor-worker/' | relative_url }}) the worker could start and stop tasks. But only from `main.go`, by hand.

The manager will run on a different machine. So the worker needs an **API**: a way to send it tasks over the network.

The code is on [GitHub](https://github.com/theaveasso/Orctor).

## Three routes

| Method | Route | Does | Returns |
|---|---|---|---|
| `POST` | `/tasks` | Queue a task to start | 201 + the task |
| `GET` | `/tasks` | List every task the worker knows | 200 + the list |
| `DELETE` | `/tasks/{taskID}` | Queue a task to stop | 204, no body |

Why 201 and not 200? 200 means "OK". 201 means "OK, and I created something". It's more precise.

## No router library needed

Since Go 1.22, the standard `http.ServeMux` understands methods and path parameters:

```go
func (a *Api) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /tasks", a.startTask)
	mux.HandleFunc("GET /tasks", a.getTasks)
	mux.HandleFunc("DELETE /tasks/{taskID}", a.deleteTask)
	return mux
}
```

Inside a handler, `r.PathValue("taskID")` gives you the ID from the URL. That's all a router library used to be for.

## Handlers only queue

This is the most important design choice in this part.

The handlers **never call Docker**. They only put work on the queue. A separate loop does the work:

```go
func runTasks(ctx context.Context, w *worker.Worker) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if err := w.RunTask(ctx); err != nil {
				log.Printf("run task: %v", err)
			}
		}
	}
}
```

Why split it?

- **Fast responses.** A first image pull took 49 seconds in part 3. Nobody wants an HTTP request to hang that long.
- **One place does the work.** Every start and stop goes through `RunTask`, with its state checks.
- **Same idea as before.** The API writes what's **wanted**. The loop makes it **real**.

## Starting a task

The body is a `TaskEvent`: a wrapper around the task.

```json
{
  "ID": "266592cd-960d-4091-981c-8c25c44b1018",
  "State": 2,
  "Task": {
    "ID": "21b23589-5d2d-4731-b5c9-a97e9832d021",
    "State": 1,
    "Name": "orctor-api-1",
    "Image": "strm/helloworld-http"
  }
}
```

Notice `Name` and `Image` sit right inside `Task`, with no `"Config": {...}` level. `Task` embeds `Config`, and Go's JSON package flattens embedded structs, the same way Go promotes their fields.

```go
func (a *Api) startTask(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20) // 1 MB max
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()

	var taskEvent task.TaskEvent
	if err := d.Decode(&taskEvent); err != nil {
		writeError(w, http.StatusBadRequest, "bad task event: "+err.Error())
		return
	}

	a.Worker.AddTask(taskEvent.Task)
	writeJSON(w, http.StatusCreated, taskEvent.Task)
}
```

Two small guards:

- **`MaxBytesReader`** stops someone from sending a huge body.
- **`DisallowUnknownFields`** turns a typo like `"Imgae"` into a 400, instead of silently ignoring it.

## Stopping a task

```go
func (a *Api) deleteTask(w http.ResponseWriter, r *http.Request) {
	id, err := uuid.Parse(r.PathValue("taskID"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "taskID is not a UUID")
		return
	}

	t, ok := a.Worker.GetTask(id)
	if !ok {
		writeError(w, http.StatusNotFound, "no such task")
		return
	}

	t.State = task.Completed
	a.Worker.AddTask(t)
	w.WriteHeader(http.StatusNoContent)
}
```

Two things here:

**1. `GetTask` returns a copy.** The handler sets `State = Completed` on its copy and queues it. If it changed the worker's stored task instead, the worker would think it's already Completed. Then `RunTask` would reject Completed → Completed as an invalid move.

**2. Every error path needs `return`.** My first version had no `return` after the 404. It sent the 404, then kept going: it queued an empty task and tried to send a 204 on top. Go warns about that with `superfluous response.WriteHeader call`.

## The hard part: two goroutines, one worker

Now two things touch the worker at the same time:

| Goroutine | Touches |
|---|---|
| HTTP handlers | the queue (add), Db (read) |
| the task loop | the queue (take), Db (write) |

A Go map can't be read and written at the same time. If it happens, the program crashes with `concurrent map read and map write`, and you can't recover from it.

The fix is a lock:

```go
type Worker struct {
	mu sync.Mutex // guards Queue and Db
	// ...
}
```

The rule: **every** access to `Queue` or `Db` takes the lock. Reads too.

### Mistake 1: locking only some places

My first try locked `GetTask` and `GetTasks`. But `AddTask`, `StartTask` and `StopTask` still wrote without it.

A lock only protects anything if everyone uses it. Half a lock is no lock.

The fix was a tiny helper, used for every write:

```go
func (w *Worker) save(t task.Task) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.Db[t.ID] = &t
}
```

### Mistake 2: returning while holding the lock

`RunTask` can't hold the lock the whole time. If it did, a 49-second image pull would freeze the whole API. So it locks only the start, and unlocks before calling Docker:

```go
w.mu.Lock()
queued, ok := w.Queue.Dequeue()
if !ok {
	w.mu.Unlock() // I forgot this line at first
	return nil
}

persisted, seen := w.Db[queued.ID]
if !seen {
	persisted = &queued
	w.Db[queued.ID] = persisted
}
current := *persisted // copy while locked
w.mu.Unlock()

// ... now talk to Docker, no lock held
```

Without that first `Unlock`, the first empty tick holds the lock forever. One second later, the whole worker freezes. Every request waits forever.

The tests didn't catch it. The empty-queue test calls `RunTask` once and never touches the worker again.

**Rule I'm keeping:** with a manual `Lock()`, every `return` before the `Unlock()` needs its own `Unlock()`. If the whole function can hold the lock, just use `defer`.

### Checking it with the race detector

Go has a built-in race detector. I ran 150 goroutines calling `AddTask`, `GetTasks` and `RunTask` all at once, with `go test -race`.

It found a race on the first run. Not in the worker, though: in the **test's fake runtime**, which had no lock of its own. With a locked fake, the run was clean.

## Running it

Start the worker:

```
go run ./cmd
```

Then, from another terminal:

```
$ curl localhost:5555/tasks
[]

$ curl -X POST -H "Content-Type: application/json" --data-binary @examples/task.json localhost:5555/tasks
{"Name":"orctor-api-1","Image":"strm/helloworld-http", ... ,"State":1}       # 201

$ curl localhost:5555/tasks
[{"Name":"orctor-api-1", ... ,"State":2,"StartTime":"2026-12-15T06:44:50Z"}]  # Running

$ curl -X DELETE localhost:5555/tasks/00000000-0000-0000-0000-000000000001
{"error":"no such task"}                                                       # 404

$ curl -X DELETE localhost:5555/tasks/21b23589-5d2d-4731-b5c9-a97e9832d021
                                                                               # 204

$ curl localhost:5555/tasks
[{ ... ,"State":3,"StartTime":"...","FinishTime":"2026-12-15T06:44:59Z"}]      # Completed
```

And the worker's log:

```
worker API on http://localhost:5555
worker-api: queued task orctor-api-1 21b23589-...
docker pulling strm/helloworld-http
docker pulled strm/helloworld-http in 1.99s
task 21b23589-... running in container 804956d93dae
worker-api: queued stop for task 21b23589-...
task 21b23589-... stopped, container 804956d93dae removed
```

A small touch: `FinishTime` only appears once the task is stopped. The time fields use `json:",omitzero"` (Go 1.24+), so an unset time is left out, not shown as `0001-01-01T00:00:00Z`.

## What happens on Ctrl+C

The worker shuts down its HTTP server. The containers **keep running**.

That's on purpose. The orchestrator is the control plane. The containers are the workload. Restarting or upgrading the worker shouldn't take your apps down. Kubernetes and Nomad work the same way.

The catch: orctor keeps its task list in memory. After a restart, it forgets those containers. Fixing that comes later, when the worker gets a real database.

## Next

The manager will need to pick a worker for each task. To pick well, it needs to know how busy each worker is. Next part: **metrics**, like CPU, memory and disk, exposed on this same API.
