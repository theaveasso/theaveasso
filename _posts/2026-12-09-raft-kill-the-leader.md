---
layout: post
title: "Building a database from scratch: three copies with Raft, then kill the leader"
description: "Chapters 5 and 9 of Designing Data-Intensive Applications, built in Go: Raft leader election, log replication and commit, from scratch. Three nodes keep the same data, and killing the leader elects a new one in about 205 ms without losing a write."
series: "Building a database from scratch"
part: 3
reading: 9
---

**The result first:**

- Three nodes keep the same data, kept in sync by **Raft**, written from scratch in Go with no consensus library.
- **Kill the leader, and a new one is elected in about 205 ms.** Every acknowledged write is still there.
- A write sent to a leader that has been **cut off from the others never reports success**.

| Event (3 nodes in Docker) | What happened |
|---|---|
| Cluster starts | Node 2 elected leader |
| Write `color=blue` to node 0 | `421`: "not the leader, try `localhost:8002`" |
| Write `color=blue` to node 2 | `204`: stored on a majority |
| `docker compose stop node2` | Node 1 elected leader in under a second |
| Read `color` from node 1 | `blue` |

The code is on [GitHub](https://github.com/theaveasso/YAD). As in the earlier parts, I wrote the core of each piece with an AI assistant coaching me through it: test first, then the code.

## The problem

[Part 2](../lsm-tree-survives-kill-9/) built a storage engine that survives a crash. But if the machine is gone, so is the data. Chapter 5's answer is **replication**: keep copies on several machines.

The easy version: one **leader** accepts writes and forwards them to **followers**. The hard version is what happens when the leader dies:

- Who notices?
- Who becomes the new leader, and how does everyone agree?
- What if the old leader was only cut off, not dead, and keeps accepting writes? Two leaders taking writes is called **split brain**, and it corrupts data.

Chapter 9 calls this **consensus**: getting several machines to agree on something, even when messages are lost, late or out of order. Raft is a consensus algorithm designed to be understandable. Its paper fits the core rules on one page (Figure 2), and that page is what I implemented.

## The one idea: majorities overlap

With 3 nodes, a majority is 2. **Any two groups of 2 out of 3 share at least one node.**

Raft uses that overlap twice:

1. **A write counts as committed only once a majority has it.**
2. **A node becomes leader only with votes from a majority.**

So every possible new leader got a vote from at least one node that holds every committed write. If that node refuses to vote for anyone missing those writes, **no committed write can be lost in a failover**. That's the whole safety argument in two lines.

## Step 1: elections

```mermaid
sequenceDiagram
    participant A as Node A (timer rang)
    participant B as Node B
    participant C as Node C
    Note over A: term 1 → 2, votes for itself
    A->>B: Vote for me? (term 2, my log ends at 5 @ term 1)
    A->>C: Vote for me? (term 2, my log ends at 5 @ term 1)
    B-->>A: yes → 2 of 3, A is leader
    A->>B: heartbeat
    A->>C: heartbeat
    Note over B,C: timers reset, no election
```

- **Every follower has a random timer** (150–300 ms). A message from the leader resets it. If it rings, nobody is leading, so the follower runs for leader.
- **Random, so elections don't tie forever.** One node usually rings first and wins before the others wake up.
- **Terms are a clock.** Each election increases the term, and every message carries one. **Seeing a bigger term means "I'm out of date"**, so the node steps down to follower. That's how a replaced leader finds out.
- **A node votes once per term**, and only for a candidate whose log is **at least as up to date as its own**: compare the last entry's term first, and only if those are equal, compare length. That rule is what makes the overlap argument above work.

The leader then sends a **heartbeat every 50 ms**, so no timer rings while it's alive.

## Step 2: copying the log

Every write becomes an entry in a **log**: entry 1, entry 2, and so on, each tagged with the term it was created in. The leader sends new entries with one extra piece of information:

> "Before these entries, you should have entry 7, from term 4."

If the follower doesn't, it says no, and the leader **steps back one entry** and tries again, until they find the last entry they agree on. Then the follower deletes everything after that point and copies the leader's entries.

```mermaid
sequenceDiagram
    participant L as Leader (log terms: 1 1 3 3)
    participant F as Follower (log terms: 1 1 2 2 2)
    L->>F: you should have entry 4 @ term 3
    F-->>L: no
    L->>F: you should have entry 3 @ term 3
    F-->>L: no
    L->>F: you should have entry 2 @ term 1, here are [3, 3]
    Note over F: match: delete 3–5, append → 1 1 3 3
    F-->>L: yes
```

That check keeps a simple promise: **if two logs agree on an entry, they agree on everything before it.** The follower's term-2 entries were never committed, so throwing them away is safe.

## Step 3: committed, then applied

- **Committed:** the leader counts how many nodes have each entry. Once it's on a majority, it's committed: it will never be lost.
- **Applied:** every node feeds committed entries, in order, to its own copy of the storage engine from Part 2.

**Same commands, same order, on every node → every copy ends up identical**, without any node ever copying another's database. That's called a **replicated state machine**.

There's one subtle rule (Figure 8 in the paper): **a leader never marks an entry from an older term as committed just by counting copies.** Such an entry can still be overwritten after another failover. The leader commits an entry from its own term, and the older ones become committed with it. I had a test for exactly this case before writing the code.

## Step 4: a database on top

Raft only moves bytes around. A small layer turns it into a key-value store:

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server (leader)
    participant R as Raft
    participant DB as Storage engine (every node)
    C->>S: PUT color=blue
    S->>R: add to log → entry 7
    Note over S: client waits on entry 7
    R->>R: copy to a majority, commit
    R->>S: entry 7 is committed
    S->>DB: put color=blue
    S-->>C: 204 OK
```

Two details I didn't expect:

- **Each request carries a random ID.** If a leader loses its job after adding my write as entry 7, a different command may end up at entry 7. When entry 7 is applied, the server checks the ID: not mine, so it answers "not the leader" instead of a false "OK".
- **Reads go through the log too.** A leader that has been cut off still *thinks* it's leader. If it answered reads from its own copy, it could return stale data. Sending reads through the log means a cut-off leader's read never commits, so it times out instead of returning stale data. That makes reads **linearizable** (Chapter 9): once a write is acknowledged, every later read sees it. It costs one round trip per read; faster safe reads come later.

## Step 5: real machines

All the Raft code talks to other nodes through a small interface with two methods: `RequestVote` and `AppendEntries`. Two implementations:

- **In tests:** a fake network inside one process that can cut any node off, or split the cluster into groups, instantly. Elections and failovers run in milliseconds and are repeatable.
- **For real:** Go's `net/rpc` over TCP.

Switching from one to the other needed **no change at all** to the Raft code. On top of that sits a small HTTP API (`GET` / `PUT` / `DELETE /kv/{key}`), a client that follows "the leader is over there" redirects, a server binary, and a Docker Compose file for 3 nodes.

The end-to-end test starts 3 real server processes, writes 100 keys, **kills the leader process**, waits for a new leader, and reads all 100 keys back. It measured **about 205 ms** from the kill to a new leader, roughly one election timeout, as the timing settings predict.

## What the tests caught

Everything ran under Go's **race detector**, which flags two goroutines touching the same memory without a lock. Raft is full of goroutines, so it earned its place:

- **A bug from the first milestone.** The in-memory store read its map **without a lock**. It never mattered with one goroutine. Raft added a second one, and the race detector flagged it immediately. Fixed, plus a concurrency test that every storage engine now runs.
- **A deadlock of my own.** I called a function that takes a lock from code that already held it. Go's mutex isn't reentrant, so the node waited for itself forever. The symptom was a test that simply stopped making progress.
- **A vote rule that was too strict.** My "is your log up to date?" check also required the longer log when the candidate's last term was newer. No test covered "newer term, shorter log", so the whole suite passed. I found it while writing the notes for this post. It can't break safety, because refusing a vote is always safe, but it can block the only node allowed to win. Now there's a test, and the fix is one pair of parentheses.

The last one is the lesson I'll keep: **a passing test suite only proves the cases someone thought of.**

## Update: two things I changed later

**A new leader now appends an empty entry.** The Figure 8 rule above has a cost I didn't see for months: until a new leader commits something of its own term, it can't finish what its predecessor started. It showed up much later, when shards were moving between groups. One group's leader committed "delete this shard" with one follower, answered "done", and crashed before the followers heard that it was committed. The new leader had the entry but wasn't allowed to commit it by counting copies. The group was idle, so nothing new was ever proposed, and the shard stayed half-moved forever. A test failed about 1 run in 6 to 25. The fix is the one from the paper: a new leader immediately appends an empty entry of its own term, and committing that commits everything before it. A safety rule had quietly created a liveness hole.

**Raft stopped waiting for its ticker.** Both the "send new entries" loop and the "apply committed entries" loop ran every 10 ms, which is really every ~15.6 ms on Windows. Benchmarks of the whole cluster showed a single write taking 20.8 ms, mostly spent waiting for ticks. Now a proposal or a commit wakes the loop at once. A write takes 9.2 ms.

## What's missing on purpose

- **Raft's own state lives in memory.** A restarted node comes back empty. Saving the term, the vote and the log to disk is next.
- **The log grows forever.** Snapshots fix that.
- **Fault testing is only "cut" and "heal".** Next: dropped, delayed and reordered messages, and a checker that verifies every history of concurrent reads and writes is linearizable.

## Next

Making Raft survive restarts: persistence, snapshots, and trying hard to break it.
