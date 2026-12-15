---
layout: post
title: "Building orctor, part 5: worker metrics"
description: "orctor's worker now reports CPU, memory, disk and running tasks on GET /stats. Part 5: picking a metrics library that works off Linux, two easy-to-miss bugs in hand-rolled metrics, and a lock that waited on itself."
series: "Building an orchestrator in Go"
part: 5
reading: 5
---

In [part 4]({{ '/blog/orctor-worker-api/' | relative_url }}) the worker got an HTTP API. Now it reports **how busy it is**.

Why? Soon the manager has to pick a worker for each new task. To pick well, it needs to know which worker has room.

The code is on [GitHub](https://github.com/theaveasso/Orctor).

## What to measure

A task asks for CPU, memory and disk. So the worker reports the same three, plus how many tasks it's running:

| Metric | Why the manager cares |
|---|---|
| CPU % | Is this machine already busy? |
| Memory: total, available | Will the task's memory fit? |
| Disk: total, free | Is there room for the image? |
| Running tasks | A simple "how loaded" number |

## Picking a library

On Linux, all of this lives in `/proc`: plain text files like `/proc/meminfo` and `/proc/stat`. A small library can read them.

But I'm on Windows. There's no `/proc` here, so a `/proc` reader returns nothing.

I used **[gopsutil](https://github.com/shirou/gopsutil)** instead. Same metrics, but it works on Windows, Linux and macOS. On Windows it gets them from the OS, not from files.

Quick check on my machine before writing any real code:

| Metric | Works on Windows? |
|---|---|
| Memory | ✅ |
| Disk | ✅ |
| CPU % | ✅ |
| Load average | ❌ always 0 (Windows doesn't have one) |

So load average is out.

## Our own struct, not the library's

```go
// Stats is one snapshot of a worker machine. Sizes are bytes.
type Stats struct {
	MemTotal        uint64
	MemAvailable    uint64
	MemUsedPercent  float64
	DiskTotal       uint64
	DiskFree        uint64
	DiskUsedPercent float64
	CPUPercent      float64
	TaskCount       int
	CollectedAt     time.Time
}
```

Why not just return gopsutil's types?

- **The manager only knows orctor types.** If I swap the library, nothing outside `stats` changes.
- **Flat and simple.** Easy to read as JSON, easy to compare.

Same idea as the runtime interface in part 2: keep outside libraries at the edge.

## Getting the numbers

```go
func Get(ctx context.Context) (Stats, error) {
	m, err := mem.VirtualMemoryWithContext(ctx)
	if err != nil {
		return Stats{}, fmt.Errorf("stats-memory: %w", err)
	}

	d, err := disk.UsageWithContext(ctx, "/")
	if err != nil {
		return Stats{}, fmt.Errorf("stats-disk: %w", err)
	}

	c, err := cpu.PercentWithContext(ctx, 0, false)
	if err != nil {
		return Stats{}, fmt.Errorf("stats-cpu: %w", err)
	}

	return Stats{
		MemTotal:        m.Total,
		MemAvailable:    m.Available,
		MemUsedPercent:  m.UsedPercent,
		DiskTotal:       d.Total,
		DiskFree:        d.Free,
		DiskUsedPercent: d.UsedPercent,
		CPUPercent:      c[0],
		CollectedAt:     time.Now().UTC(),
	}, nil
}
```

## Two easy bugs when you do it by hand

While reading how to compute these from `/proc` directly, I noticed two traps. Worth knowing even if a library handles them.

**1. Integer percent is always 0.**

```go
used := available / total * 100   // uint64 math
```

`available / total` is something like `0.44`. With integers, that rounds down to `0`. Then `0 * 100` is still `0`. You need floats, or multiply first.

**2. CPU since boot is not CPU now.**

`/proc/stat` counts CPU time **since the machine started**. Compute a percent from one reading and you get the average since boot. A machine that's been idle for a week but is busy right now still looks idle.

To get "now", you need **two** readings and use the difference. That's what `cpu.Percent` does.

That also explains something I saw: the very first snapshot says `CPUPercent: 0`. I pass interval `0`, which means "since the last call". On the first call there is no last call. From the second snapshot on, it's real.

## Collecting every 15 seconds

The worker collects in the background, same shape as the task loop:

```go
func (w *Worker) CollectStats(ctx context.Context) {
	tick := time.NewTicker(15 * time.Second)
	defer tick.Stop()
	for {
		s, err := stats.Get(ctx)
		if err != nil {
			log.Printf("collect stats: %v", err)
		} else {
			w.mu.Lock()
			s.TaskCount = w.runningTasks()
			w.stats = s
			w.mu.Unlock()
		}

		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
```

Two small choices:

- **Collect first, then wait.** `/stats` has data right away, not after 15 seconds.
- **Count tasks from Db.** A separate counter field could drift. Counting Running tasks in `Db` can't.

The API just hands out the last snapshot:

```go
mux.HandleFunc("GET /stats", a.getStats)

func (a *Api) getStats(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, a.Worker.GetStats())
}
```

## The hang: a lock that waited on itself

My first version froze the whole worker. Every request hung.

The cause was `runningTasks`. It took the lock:

```go
func (w *Worker) runningTasks() int {
	w.mu.Lock()          // ← the bug
	defer w.mu.Unlock()
	// ...
}
```

But `CollectStats` calls it **while already holding** that lock:

1. `CollectStats` locks.
2. It calls `runningTasks`.
3. `runningTasks` tries to lock. It waits for step 1 to unlock.
4. Step 1 is waiting for `runningTasks` to return. Forever.

A Go `sync.Mutex` can't be locked twice, not even by the same goroutine. And because the collector held the lock while stuck, every API request queued up behind it.

The fix: the helper doesn't lock. It says so instead:

```go
// runningTasks counts Running tasks in Db.
// Caller must hold w.mu.
func (w *Worker) runningTasks() int {
	var count int
	for _, t := range w.Db {
		if t.State == task.Running {
			count++
		}
	}
	return count
}
```

**Rule I'm keeping:** a helper that's only called with the lock held must not lock again. Write "caller must hold" in its comment.

That's my third lock lesson in two parts:

1. Lock **every** access, not just some.
2. Unlock on **every** return path.
3. Never lock **twice**.

## Running it

```
$ curl localhost:5555/stats
{
  "MemTotal": 34028752896,
  "MemAvailable": 14336876544,
  "MemUsedPercent": 57,
  "DiskTotal": 475688595456,
  "DiskFree": 47194742784,
  "DiskUsedPercent": 90.07,
  "CPUPercent": 0,
  "TaskCount": 0,
  "CollectedAt": "2026-12-15T07:08:30Z"
}
```

Long numbers, on purpose. These are bytes. The manager will do math with them: "does a 512 MB task fit in 14.3 GB available?" It can't subtract `"14.3 GB"`. Making it readable is a job for whatever shows it to a human.

One surprise: on Windows, the disk path `"/"` means **the current drive**. I ran this from `D:`, so these are D:'s numbers. Run it from `C:` and you'd get different ones.

## Next

The worker side is done. It can run tasks, take them over HTTP, and say how busy it is.

Next comes the other half: the **manager**. It takes tasks from users, picks a worker, sends the task over this API, and keeps track of everything.
