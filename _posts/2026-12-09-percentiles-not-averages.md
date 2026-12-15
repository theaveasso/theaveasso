---
layout: post
title: "Building a database from scratch: measure with percentiles, not averages"
description: "I'm reading Designing Data-Intensive Applications and building a key-value store alongside it. Part 1: the interface every engine will share, an in-memory store, and why latency is measured in percentiles."
series: "Building a database from scratch"
part: 1
reading: 4
---

I'm reading *Designing Data-Intensive Applications* (DDIA) and building a small key-value store, **YAD**, as I go. Each part of this series covers one chapter: what it says, and what I built from it. The code is on [GitHub](https://github.com/theaveasso/YAD).

## What chapter 1 says

- **A reliable system keeps working even when part of it fails.** Faults will happen; the goal is that users don't notice them.
- **Measure performance with percentiles, not averages.** Users experience individual requests, not the mean of all of them.

## What I built

**One interface for every engine.** Everything in YAD, from this in-memory version to the distributed one later, implements the same five methods:

```go
type Store interface {
	Get(key []byte) ([]byte, error)
	Put(key, value []byte) error
	Delete(key []byte) error
	Scan(start, end []byte) ([]KV, error) // keys in [start, end), in order
	Close() error
}
```

- **An in-memory store.** A Go map protected by a mutex, so concurrent callers can't corrupt it.
- **A latency histogram** that reports percentiles.
- **A command-line shell**, built with an AI assistant, that runs every operation in the interface and prints how long each one took.

## Percentiles vs the average

Take five requests that took **1, 1, 2, 2 and 100 ms**:

| Metric | Value | What it tells you |
|---|---|---|
| Average | 21.2 ms | Nothing true: no request took 21 ms |
| p50 | 2 ms | The typical request |
| p99 | 100 ms | The worst experience a user had |

- **p50 is the median**, the middle request once they're sorted. It is not the same as the average: one slow request pulls the average up but leaves the median alone.
- **p99 is the worst user experience.** It's the number the average hides.

## Trying it

```
$ go run ./cmd/yad --engine mem
> put user:1 alice
OK  (0s)
> get user:1
alice  (0s)
> del user:2
OK  (0s)
> scan user: user;
user:1 = alice
user:3 = carol
2 keys  (0s)
> stats
put   count=3      p50=0s         p99=0s         max=0s
get   count=2      p50=0s         p99=0s         max=0s
```

Every operation shows `0s`: an in-memory write is faster than the Windows timer can measure. That changes in the next part, when data goes to disk.

## Update: benchmarking the whole cluster

Much later, the project got benchmarks of the full three-node cluster, driven through its Go client. They found the biggest slowdown in the whole project: [Raft](../raft-kill-the-leader/) waited for a 10 ms timer before sending a new entry, and again before applying it.

| Per operation | Before | After |
|---|---|---|
| Write | 20.8 ms | **9.2 ms** |
| 8 writes in parallel | 7.2 ms | **4.3 ms** |
| Read-modify-write transaction | 41.6 ms | **31.3 ms** |

An honest footnote, given this post: Go's benchmark tool reports the **average** per operation, exactly the number I warned about above. It's fine for "before vs after on the same machine". For what users actually feel, the cluster's dashboard shows p50 and p99.

## Next

Chapter 3: storage engines. I'll start with the simplest database possible, an append-only log, then replace it with an LSM tree that survives a crash.
