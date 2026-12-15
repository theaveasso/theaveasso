---
layout: post
title: "Building orctor, part 7: an API for the manager"
description: "Users can now talk to orctor with curl. Part 7: the manager gets its own HTTP API, stops go to the worker that actually runs the task, and settings load from flags, env vars and .env."
series: "Building an orchestrator in Go"
part: 7
reading: 7
---

In [part 6]({{ '/blog/orctor-manager/' | relative_url }}) the manager could pick workers and send them tasks. But the tasks were hardcoded in `main.go`.

Now users send them over HTTP. The worker API stays behind the manager.

The code is on [GitHub](https://github.com/theaveasso/Orctor).

## Two APIs, two audiences

```
 user ──curl──▶ Manager API :5556 ──▶ Worker API :5555 ──▶ Docker
```

| API | Who calls it |
|---|---|
| Manager `:5556` | users |
| Worker `:5555` | the manager only |

Users never pick a worker. They don't even need to know workers exist.

Real systems split it the same way. In Kubernetes, you talk to the API server. The kubelet on each node has its own API, but it's for the control plane, not for you.

## The routes

Same three as the worker:

| Method | Route | Does |
|---|---|---|
| `POST` | `/tasks` | start a task |
| `GET` | `/tasks` | list all tasks |
| `DELETE` | `/tasks/{taskID}` | stop a task |

```go
func (a *Api) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /tasks", a.startTask)
	mux.HandleFunc("GET /tasks", a.getTasks)
	mux.HandleFunc("DELETE /tasks/{taskID}", a.deleteTask)
	return mux
}
```

## Starting a task: the user sends only what matters

A user shouldn't have to invent UUIDs. This is a full, valid request:

```json
{"Task": {"Image": "strm/helloworld-http"}}
```

The manager fills in the rest:

```go
if te.Task.Image == "" {
	httpjson.Error(w, http.StatusBadRequest, "task needs an image")
	return
}
if te.ID == uuid.Nil {
	te.ID = uuid.New()
}
if te.Task.ID == uuid.Nil {
	te.Task.ID = uuid.New()
}
if te.Task.Name == "" {
	te.Task.Name = "orctor-" + te.Task.ID.String()[:8]
}
te.State = task.Running // what the user wants
te.Timestamp = time.Now().UTC()
```

`uuid.Nil` is the all-zero UUID. That's what you get when the field is missing from the JSON.

The generated name uses part of the ID, so two tasks can't collide on a container name.

## Shared helpers, not copy-paste

Both APIs need the same three things: read JSON strictly, write JSON, write an error. They now live in one small package:

```go
// Decode reads one JSON value from the request body, strictly.
func Decode(w http.ResponseWriter, r *http.Request, v any) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxBody) // 1 MB
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	return d.Decode(v)
}
```

Moving it out found a bug. The worker's handler was calling `Decode` and **ignoring the error**. A bad body still queued an empty task. Now it's a 400.

What did **not** move: parsing the `{taskID}` from the path. `httpjson` handles JSON bodies, and URL paths are a different job. It's 4 lines in 2 places, so I'll extract it if a third copy appears.

## Decision: a stop goes to the worker that has the task

This is the important one.

A start can go to **any** worker. Round robin is fine.

A stop only makes sense on **one** worker: the one running the container. Send it round robin with two workers, and half your stops go to a worker that has never heard of the task.

The manager already knows the answer. It has kept `TaskWorkerMap` since part 6. So `SendWork` now splits:

```go
func (m *Manager) SendWork(ctx context.Context) error {
	m.mu.Lock()
	te, ok := m.Pending.Dequeue()
	m.mu.Unlock()
	if !ok {
		return nil
	}
	if te.State == task.Completed {
		return m.sendStop(ctx, te)
	}
	return m.sendStart(ctx, te)
}
```

And the stop looks up its worker:

```go
func (m *Manager) sendStop(ctx context.Context, te task.TaskEvent) error {
	m.mu.Lock()
	worker, ok := m.TaskWorkerMap[te.Task.ID]
	m.mu.Unlock()
	if !ok {
		return fmt.Errorf("manager stop task %s: no worker has it", te.Task.ID)
	}

	if err := m.deleteTask(ctx, worker, te.Task.ID); err != nil {
		if !errors.Is(err, errRejected) {
			m.AddTask(te) // worker down: try again later
		}
		return fmt.Errorf("manager stop task %s on %s: %w", te.Task.ID, worker, err)
	}
	// ...
}
```

Three small decisions inside:

- **It calls the worker's `DELETE`.** The worker already checks that the task exists and that the state change is allowed. The manager doesn't repeat those rules.
- **"No worker has it" is not retried.** A task only gets a worker after a successful start. Waiting won't change that.
- **It doesn't mark the task Completed itself.** `UpdateTasks` brings back Completed once the worker has really removed the container. The manager reports what's true, not what it hopes.

A test with two fake workers checks it: start two tasks, stop the second one twice. Both stops land on the second worker, and none on the first.

## Settings: flags, env vars, `.env`

`main.go` used to read `os.Getenv` inline. That's how a copy-paste bug slipped in: the manager address read `ORCTOR_WORKER_ADDR`, so both servers fought over the same port.

Now one package loads everything, once, at startup:

```go
type Config struct {
	Worker  Worker  // Name, Addr
	Manager Manager // Addr, Workers, UpdateEvery
}
```

**Priority, highest first:**

```
flags  >  real env vars  >  .env file  >  defaults
```

| Where it runs | Where the settings come from |
|---|---|
| Laptop | a `.env` file (git-ignored, copy from `.env.example`) |
| Docker | `--env-file` or `environment:` |
| systemd | `EnvironmentFile=` |
| Kubernetes | ConfigMap and Secret |

The `.env` file is optional, and it **never overrides** a variable that's already set. In production, the platform stays in charge.

Three rules make it solid:

- **Check everything before starting.** A bad address fails right away, with a clear message.
- **Report all problems at once.** `errors.Join` lists every typo in one run, so you don't fix one per restart.
- **Only `main` loads config.** `manager` and `worker` take plain values like `[]string` and `time.Duration`. Their tests never touch env vars.

```
$ go run ./cmd -worker-addr 5555 -manager-addr 5555
config: worker address "5555": address 5555: missing port in address
manager address "5555": address 5555: missing port in address
worker and manager both listen on 5555
```

`Load` takes `args` and uses its own `flag.NewFlagSet`, not the global `flag`. That's what lets a test pass fake flags and check that a flag beats an env var, which beats `.env`.

## A shutdown bug

```go
if err := srv.ListenAndServe(); err != nil {
	log.Fatal(err)
}
```

`Shutdown` makes `ListenAndServe` return `http.ErrServerClosed`. That's the **normal** result. With this code, stopping the first server killed the whole program before the second one could shut down cleanly.

The fix is to treat that one error as success:

```go
if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
	log.Fatalf("%s API: %v", name, err)
}
```

## Running it

```powershell
go run ./cmd
curl.exe -X POST localhost:5556/tasks -d '{\"Task\":{\"Image\":\"strm/helloworld-http\"}}'
curl.exe localhost:5556/tasks
curl.exe -X DELETE localhost:5556/tasks/<id>
```

Real output, trimmed:

```
manager API on http://localhost:5556
worker API on http://localhost:5555
manager: sent task 36cc26b6-... to localhost:5555
docker pulled strm/helloworld-http in 2.068s
task 36cc26b6-... running in container d0a88b651a5a
manager: sent stop for task 36cc26b6-... to localhost:5555
task 36cc26b6-... stopped, container d0a88b651a5a removed
```

What the user sees from the manager:

| Request | Answer |
|---|---|
| `POST` with an unknown field | 400 `unknown field "Nope"` |
| `POST` with no image | 400 `task needs an image` |
| `POST` with an image | 201, with ID and name filled in |
| `GET` a few seconds later | State 2 (Running) |
| `DELETE` a made-up ID | 404 |
| `DELETE` the real one | 204, then State 3 with a FinishTime |

## What's still missing

- **Failed tasks stay failed.** Nothing restarts them yet.
- **Round robin is blind.** It ignores the worker metrics from part 5.
- **Everything is in memory.** Restart the manager and it forgets every task.

## Next

Failures: what the manager should do when a task dies.
