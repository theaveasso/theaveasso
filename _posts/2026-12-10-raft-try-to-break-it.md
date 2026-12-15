---
layout: post
title: "Building a database from scratch: crash it, lie to it, then check every answer"
description: "Hardening a from-scratch Raft in Go: saving state before speaking, snapshots, applying retried writes once, and a linearizability checker that verifies every history while a nemesis partitions the network and crashes nodes."
series: "Building a database from scratch"
part: 4
reading: 10
---

**The result first:**

- **A node can crash at any moment and come back without forgetting anything.** Kill all 3 processes after 100 writes, start them again, and all 100 are still there.
- **The log no longer grows forever.** Nodes take snapshots, and a node that fell far behind catches up from a snapshot.
- **A retried write is applied once**, even when the first attempt's reply was lost.
- **A checker verified every answer.** 5 servers, 5 clients and a network that drops 10% of messages, while a "nemesis" splits the cluster and crashes nodes for 10 seconds. **5 runs out of 5: every history was correct.** When I deliberately broke the server, the checker caught it on the first attempt, every time.

| What I did to the cluster | What happened |
|---|---|
| Kill all 3 processes after 100 writes | Restarted from disk, all 100 readable |
| Docker: stop all 3 containers, start them again | `color=blue` still there |
| Stop a follower, write 30 keys, start it | It caught up; with one other node down, it and the leader still served all 30 |
| 10 s of partitions, crashes and 10% message loss | Every history linearizable (230–891 operations per run) |
| Let any server answer reads from its own copy (on purpose) | Checker: **illegal** |

The code is on [GitHub](https://github.com/theaveasso/YAD). As in the earlier parts, I wrote the core of each piece with an AI assistant coaching me through it: test first, then the code.

## The problem

[Part 3](../raft-kill-the-leader/) built Raft: three nodes that agree on a log and survive losing the leader. But it assumed a kind world:

- **Nodes only die; they never come back.** A restarted node came back empty.
- **Messages either arrive or the link is cut cleanly.** Real networks lose messages, delay them for seconds, and deliver them out of order.
- **I checked the cases I thought of.** And Part 3 ended with a bug that no test of mine had thought of.

Chapter 9 of *Designing Data-Intensive Applications* is strict about this: an algorithm is only correct if it survives **every** combination of failures in its model. So this part is about making Raft survive the real model, and then **checking**, not hoping.

## Step 1: write it down, then say it

A node can lose power at any instant and come back **with its disk but without its memory**. Raft's paper marks three things that must survive:

| What | What goes wrong if it's lost |
|---|---|
| The current **term** | The node could go back to an old term and obey a dead leader |
| Who it **voted for** | It could vote for A, crash, restart, and vote for B **in the same election**: two leaders |
| The **log** | An entry counted as "on a majority" could vanish, and a committed write would be lost |

The rule that makes this work is one sentence: **save to disk before any message that depends on the change leaves the node.** If I vote and crash before saving, the candidate already counted my vote, but I don't remember giving it.

Saving itself has to survive a crash halfway through. The state goes to a temporary file, which is flushed to disk and then **renamed** over the real one. A rename is all or nothing, so after a crash the file holds either the old version or the new one, never half of each.

My first version saved inside the loop that appends entries: correct, but it rewrote the whole log once **per entry**. "Save before replying" says *when the reply leaves*, not *after every line*.

## Step 2: a network that lies

Part 3's test network could only cut and heal links. I wrapped it in one that, for every message:

- delays it by up to 27 ms, and sometimes by up to 2 seconds;
- drops 10% of messages: half the time the **request** is lost, half the time the **reply**.

The lost reply is the nasty one. The follower **did** append the entries, but the leader never hears about it and sends them again. So every handler must be safe to run twice with the same message. Late messages from a leader that has since been replaced still arrive, and terms make the node reject them.

All of Raft's tests now also run on this network, including the tricky "Figure 8" scenario from the paper and long runs of random leader changes.

## Step 3: snapshots

Every write adds a log entry, forever. A restarted node would replay every write since the cluster was born.

The fix is the obvious one, with fiddly details. Instead of keeping 10,000 entries, take a **photo of the database** as it looks after entry 9,000, keep the photo, and throw entries 1–9,000 away. To rebuild, load the photo and replay from 9,001.

```mermaid
sequenceDiagram
    participant L as Leader (log starts at 901, photo of 1–900)
    participant F as Follower (has up to 50)
    L->>F: you should have entry 900…
    F-->>L: no
    Note over L: entry 51 is gone, only the photo is left
    L->>F: InstallSnapshot(photo up to 900, term 4)
    Note over F: replace database with the photo,<br/>keep any entries after 900 that still match
    F-->>L: ok
    L->>F: entries 901…
```

What made this harder than it sounds:

- **Every index moved.** The log in memory no longer starts at entry 1. I first replaced every direct `log[i]` with small helpers (`termAt`, `entryAt`, `lastIndex`) while the photo was always empty and every test stayed green. Only then did snapshots start moving the starting point.
- **A new message type.** A follower that is too far behind gets the whole photo instead of entries the leader no longer has.
- **Two fields of the same type, side by side.** Twice I put an *index* where a *term* belonged. Both are plain integers, so the compiler couldn't help; tests at the snapshot boundary caught both.
- *Update: a big photo never arrived.* Sending a photo had a flat 200 ms deadline, and the leader started a fresh send on every 50 ms heartbeat. A follower needing a 40 MB photo could never catch up: every send was cut off, with more piling up behind it. Now the deadline grows with the photo's size (assuming a slow 10 MB/s link), and only one photo is on its way to a follower at a time.

## Step 4: apply each write once

A client sends `PUT x=1`. The leader commits it, but the reply is lost. The client retries, and the write is committed **again**. Between the two copies, another client may have written `x=2`, which the retry silently overwrites.

The fix:

- Each client picks a random **client ID** and numbers its requests 1, 2, 3, …; a retry reuses the same number.
- Each server remembers the highest number it has applied for each client. A write with a number it has already seen is skipped, but still answered "OK", because it **did** happen.
- Reads are never skipped: reading twice changes nothing.
- That table goes into the snapshot too. Otherwise a node rebuilt from a photo would forget which requests it had seen.

## Step 5: check every answer

### Why tests weren't enough

Part 3 ended with a vote rule that was wrong for a case nobody had thought of. Every test passed. Writing more hand-picked cases doesn't fix that: the problem is the hand-picking.

So I went the other way: let random clients hammer the cluster while things break, **record everything**, and afterwards ask one question about the whole recording.

### Linearizability, like you're five

Five kids play with **one** toy box. Each writes down when they **started** and when they **finished**:

```
Alice: put x=1   started 0,  finished 10
Bob:   get x     started 20, finished 30   → saw "empty"
```

Alice finished before Bob started, so in any one-at-a-time order Alice goes first, and Bob **must** see 1. He saw "empty", so this history is **impossible** on one box. That's a stale read.

When two actions overlap in time, either order is allowed. A system is **linearizable** if, for every recording, some one-at-a-time order exists that respects real time and gives exactly the answers everyone saw.

### The checker

The checker searches for that order:
1. Pick an operation that could go next.
2. Replay it on one imaginary box.
3. If the answer matches what the client saw, go deeper; if not, undo and try another.

Two tricks keep it fast:
- **It remembers dead ends.** "These operations done + the box looks like this" failed once, so it's never explored again.
- **It checks each key separately**, because operations on different keys can't affect each other. A 1,000-operation history checks in well under a second.

A write whose reply never came is allowed to take effect **any time after it started, or never**, because that's honestly all the client knows.

The rules of one box were mine to write, and they fit in a table:

| Operation | Allowed? | Box afterwards |
|---|---|---|
| put v | always | holds v |
| delete | always | empty |
| get → saw v | only if the box holds v | unchanged |

Only a read can make a history illegal; writes only show their effect through later reads.

My first version accepted **everything**. In Go, an empty `case "get":` doesn't fall through to the next case, so the check under it never ran. Seven "this history must be rejected" tests failed at once. **A checker that always says yes is useless, and those tests prove this one isn't.**

### The nemesis

The full test runs 5 servers on the lying network, with snapshots happening constantly. 5 clients loop on random reads, writes and deletes over 5 keys, with unique values so every read is traceable. Every 300–800 ms a **nemesis** does one of:
- split the cluster into two random groups;
- heal the network;
- crash a node;
- restart the crashed nodes.

After 10 seconds everything is healed and the whole recording goes to the checker.

**5 runs out of 5: linearizable**, 230 to 891 operations each. It found no bugs.

### Proving the test can fail

A green test means something only if it can go red. So I added a deliberately broken mode: **any server answers reads from its own copy**, without going through the log. That's a real and common mistake ("reads are cheap, let the followers answer").

The first version of that test **passed 5 times in a row**: the checker never saw a stale read. The reason was my client. It only switches server after an error, so it stays on the leader and almost never reads from a follower that is behind. Once reads went to a random replica, like a load-balanced client, the checker flagged the broken server **on the first attempt, every run**.

That's the lesson I'll keep from this part: **a checker is only as good as the histories you feed it.** A test can only find bugs that its workload has a chance to trigger.

## Step 6: real processes, real disks

The server binary now saves Raft's state next to the storage engine's files. Two new end-to-end tests run real processes and kill them with no warning:

- **Restart everything:** write 100 keys, kill all 3 processes, start them again on the same folders, and read all 100 back.
- **Restart a follower:** kill it, write 100 more keys without it, and bring it back. It catches up, and the data is still all there after the other two are restarted as well.

In Docker, stopping and starting all three containers kept `color=blue`. The term went from 1 to 2: the nodes **remembered** the old term and held a new election above it, instead of starting over at 1.

### One thing Docker taught me

When I restarted a single container, the term jumped from 17 to 23. For about a second after it started, the container couldn't reach anyone. It kept timing out and starting elections **on its own**: term 18, 19, … 22. When the network came up, its big term forced the healthy leader to step down for one more election.

Nothing was lost, since that's exactly the situation terms are designed for, but the leader was replaced for no reason. The standard fix is **pre-vote**: before raising its term, a node asks "would you vote for me?", and a cut-off node gets no answers and leaves its term alone. It's on the list. *Update: it's done, see [Part 5](../raft-pre-vote/).*

## What's missing on purpose

- **The members are fixed.** Adding or removing a node safely is its own algorithm.
- **No pre-vote** (see above). *Update: fixed in [Part 5](../raft-pre-vote/).*
- **Every read still goes through the log.** That's correct but costs a round trip. Faster safe reads are the next optimization, and the nemesis test is ready to check them.
- **Snapshots are sent as one message** and built by scanning the whole database. Fine for megabytes, not for gigabytes. *Update: tens of megabytes now get through; see Step 3.*

## Next

Taking it out of `docker compose`: a local Kubernetes cluster built with infrastructure-as-code, one pod per node, and dashboards for what's happening inside.
