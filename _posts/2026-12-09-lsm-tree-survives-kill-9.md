---
layout: post
title: "Building a database from scratch: an LSM tree that survives kill -9"
description: "Chapter 3 of Designing Data-Intensive Applications, built in Go: a write-ahead log, a skiplist, sorted files with bloom filters, and compaction. Reads got 167 times faster than an append-only log, and a real kill -9 test recovered every acknowledged write."
series: "Building a database from scratch"
part: 2
reading: 7
---

**The result first:**

- Reads are **about 167 times faster** than the simplest possible database.
- A test that kills the database process mid-write recovered **3001 of 3001** acknowledged writes, 5 runs out of 5.

| 10,000 keys, fsync off | Append-only log | LSM tree |
|---|---|---|
| Read (`Get`) | 417 µs | **2.5 µs** |
| Write (`Put`) | **1.7 µs** | 37 µs |

The rest of this post is how that works. The code is on [GitHub](https://github.com/theaveasso/YAD). I wrote the core pieces with an AI assistant coaching me through each one.

## Step 1: the simplest database

Chapter 3 opens with a database made of two shell functions: append a line to write, scan the file to read. I built it first, in Go.

- **Writes are fast.** One append.
- **Reads get slower forever.** Every read scans the whole file, and the file only grows.

That's the 417 µs above. Everything after this is about making reads fast without giving up too much on writes.

## Step 2: the LSM tree

An LSM tree (log-structured merge tree) buffers writes in memory, then writes them to disk as **sorted files that never change**.

```mermaid
flowchart TD
    put["Put(key, value)"] --> wal["WAL on disk<br/>survives crashes"]
    wal --> mem["Memtable<br/>sorted, in memory"]
    mem -- "full" --> sst["SSTable file<br/>sorted, never changes"]
    sst -- "4 files" --> compact["Compaction<br/>merge into 1 file"]
```

| Piece | Job |
|---|---|
| **Write-ahead log (WAL)** | Every write goes to disk first, so a crash can't lose it |
| **Memtable** | A skiplist: keeps keys sorted in memory |
| **SSTable** | A sorted file on disk, with an index and a bloom filter |
| **Bloom filter** | Answers "definitely not in this file" without reading it |
| **Compaction** | Merges files so a read checks a few, not hundreds |

## Why reads got fast

Looking up a key in a file takes three moves:

```mermaid
flowchart LR
    get["Get(key)"] --> bloom{"Bloom filter:<br/>in this file?"}
    bloom -- "definitely not" --> skip["Skip the file<br/>no disk read"]
    bloom -- "maybe" --> index["Binary search<br/>sparse index"]
    index --> block["Scan one block<br/>at most 16 entries"]
```

1. **Ask the bloom filter.** About 12 KB of bits per 10,000 keys. If it says "no", skip the file. No disk read.
2. **Binary search a sparse index.** The index keeps every 16th key in memory, so this finds the right 16-key block.
3. **Scan that block.** At most 16 entries, and because the file is sorted, stop as soon as you pass the key.

## Why writes got slower

Compaction. Every 4 flushes, my engine merges **all** the files into one, which means it rewrites all the data again and again. That's called **write amplification**, and it grows with the size of the database. Real engines like RocksDB use *leveled* compaction to rewrite only a small slice each time. It's on my list.

## Deleting is writing

An append-only system can't erase anything, so a delete is a new record called a **tombstone**: "this key is dead as of now".

- A read that hits a tombstone must **stop**. An older file may still hold the old value.
- Compaction can drop tombstones **only when it merges every file**. Drop one too early and an older file's value comes back to life.

## Surviving a crash

The test kills the database process for real (no clean shutdown) in the middle of writing, flushing and compacting, then reopens it and checks every write it had confirmed.

Two things make that work:

- **A checksum on every WAL record.** A crash can leave the last record half-written. The checksum tells replay to stop there, and that record was never confirmed to anyone.
- **Doing things in a safe order.** Write the new file, then switch the file list (the MANIFEST) to point at it, then delete the old files. A crash between any two steps leaves the data in the old files or the new one, never neither.

## What a code review caught

After the tests passed, a review found three real problems:

- **A failed write could hide later writes.** If the disk filled up mid-write, the next "successful" writes landed after a half-written record, where crash recovery would silently drop them. Now one failed write stops all writes.
- **Compaction made the bloom filter useless.** It was sized for about 4,000 keys while holding about 20,000: 66% false positives. Now it's sized from the files being merged.
- **The crash test never crashed at the interesting moments.** It wrote too little to trigger a flush or compaction. Now it triggers them constantly.

Each fix started with a test that failed first.

## Update: the cluster turned the WAL's sync off

Every WAL write ends by asking the disk to promise the bytes are safe (`fsync`). For a lone engine, that's the whole point. Once this engine sat under [Raft](../raft-kill-the-leader/), it stopped mattering: Raft writes every command to its own file first, and each time a node starts it **rebuilds the engine from Raft** anyway. Nothing the engine's WAL saved is ever read back.

So the cluster now opens the engine with sync off; a lone engine still syncs by default. A single write got 13% faster, and parallel writes 60% faster.

The first time I measured, turning sync off changed **nothing**: a write took 20.7 ms either way. Raft was waiting for a 10 ms timer before doing anything, and that hid every other cost. Fix the slowest step first, then measure again.

## Next

Chapters 5 and 9: replication and consensus. Three copies of this database on three nodes, kept in sync with Raft, and then kill the leader.
