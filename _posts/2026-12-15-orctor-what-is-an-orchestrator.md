---
layout: post
title: "Building orctor, part 1: what an orchestrator is, and the first skeleton"
description: "I'm building orctor, a small container orchestrator, from scratch in Go. Part 1: the parts every orchestrator has, the first Go skeleton, and why I wrote my own queue instead of using a library."
series: "Building an orchestrator in Go"
part: 1
reading: 6
---

I'm building a container orchestrator from scratch in Go. I call it **orctor**.

Think of it as a tiny Kubernetes. It won't be production ready. That's on purpose. The goal is to understand how these systems work inside, by writing every part myself.

I'm using *Build an Orchestrator in Go (From Scratch)* by Tim Boring as a guide. The code is on [GitHub](https://github.com/theaveasso/Orctor).

## Why build one?

Kubernetes is over 2 million lines of code. I'm not going to learn it by reading all of that.

A small version is different. orctor aims for under 3,000 lines. Small enough to hold in my head. Big enough to have every real part.

## What is an orchestrator?

An orchestrator runs your containers for you. You say "run this". It decides where, starts it, and restarts it if it dies.

Quick history of how we got here:

1. **One app, one server.** Every app had its own machines and its own install scripts. Lots of waste.
2. **Virtual machines.** Many VMs on one machine. Better, but each app still needed a full OS.
3. **Containers + orchestrators.** Many apps share one OS. One tool runs them all.

One thing that clicked for me: **a container is not a small VM.** It has no kernel of its own. It's just a normal process that Linux keeps separate (with namespaces) and limits (with cgroups).

## The parts

Every orchestrator has the same parts. Only the names change.

- **Task** — one container. The smallest piece of work.
- **Job** — a group of tasks. orctor skips this and only uses tasks.
- **Scheduler** — picks which machine runs a task.
- **Manager** — the brain. You talk to it. It tracks every task.
- **Worker** — the muscle. It runs the containers.

How they connect:

```
   you
    │  start / stop / status
    ▼
 Manager ──uses──▶ Scheduler
    │      ▲
    │      │ metrics
    ▼      │
 Worker  Worker  Worker   (as many as you want)
```

Same idea in the big systems:

| System | Manager | Worker |
|---|---|---|
| Kubernetes | control plane | kubelet |
| Nomad | server | client |
| Google Borg | BorgMaster | Borglet |

## How the scheduler picks

Three steps. Think of buying a car with $10,000:

1. **Feasibility** — which workers *can* run it? (Which cars are under $10,000?)
2. **Scoring** — rate each one. (Fuel, safety, colour.)
3. **Picking** — take the best. (Buy it.)

Step 2 is where all the smart stuff lives. I'll start simple (round-robin) and do a smarter one later.

## The first code

Today was just the skeleton. Structs and empty methods. No logic yet.

```
orctor/
├── cmd/main.go
└── internal/
    ├── task/       Task, State, TaskEvent
    ├── manager/    Manager
    ├── worker/     Worker
    ├── scheduler/  Scheduler interface
    ├── node/       Node (a machine)
    └── queue/      my own queue
```

### Task

A task has an ID, an image to run, how much memory and disk it needs, and a state:

```go
type State int

const (
	Pending State = iota
	Scheduled
	Running
	Completed
	Failed
)
```

Every task moves through these states. Later chapters decide which moves are allowed.

### Manager and worker

Both hold a **queue** of tasks:

- The manager's queue: tasks waiting to be sent to a worker.
- The worker's queue: tasks waiting to start.

```go
type Worker struct {
	Name      string
	Queue     queue.Queue[task.Task]
	Db        map[uuid.UUID]*task.Task
	TaskCount int
}
```

### Scheduler

Just an interface for now. The three steps from above:

```go
type Scheduler interface {
	SelectCandidateNodes()
	Score()
	Pick()
}
```

## Why I wrote my own queue

The book uses a queue library. I swapped it for my own. Three reasons:

1. **The library is old.** Last update in 2013.
2. **It isn't typed.** It hands back `interface{}`, so every read needs a cast. Get the cast wrong and it crashes at runtime.
3. **It's tiny.** With Go generics, my own version is about 20 lines.

Here's the part that does the work:

```go
func (q *Queue[T]) Dequeue() (v T, ok bool) {
	if len(q.items) == 0 {
		return v, false
	}

	v = q.items[0]

	var zero T
	q.items[0] = zero // let the GC free it

	q.items = q.items[1:]
	return v, true
}
```

Two small things I learned:

- **Return `ok` instead of panicking.** An empty queue is normal. The worker just has nothing to do. Same pattern as reading a Go map.
- **Clear the old slot.** `items[1:]` doesn't free anything. The old item is still in memory. If it's a pointer, the garbage collector can never clean it up. Setting it to zero fixes that.

Now `Dequeue()` returns a real `task.Task`. If I mix up types, the compiler catches it, not production.

## What I'm leaving out

To keep it small, orctor skips:

- **Running more than one manager.** That needs consensus, like Raft. I've built Raft before for my database: [three copies with Raft, then kill the leader]({{ '/blog/raft-kill-the-leader/' | relative_url }}). For now orctor keeps one manager. If it dies, workers keep running their tasks, but no new tasks get in. Fine for learning.
- Service discovery, load balancing, and security.

## Next

Part 2: make a task actually run. That means talking to Docker from Go: start a container, stop it, check on it.
