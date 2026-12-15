---
layout: post
title: "Building a database from scratch: one command, three pods"
description: "Moving my Raft key-value store from docker compose to a Kubernetes cluster built entirely from code: OpenTofu, Helm, Prometheus and Grafana. Deleting the leader pod loses nothing, and a dashboard that looked 60 times slower than the real failover."
series: "Building a database from scratch"
part: 6
reading: 6
---

**The result first:**

- **`make up` builds everything from code** in about 3½ minutes: a Kubernetes cluster, Prometheus and Grafana, and my database as 3 pods with a disk each. `make down` removes all of it.
- **Deleting the leader pod loses nothing.** A test writes 100 keys, deletes the leader, writes 100 more *while it's gone*, then reads every one back: **200 out of 200, 3 runs out of 3.**
- **The new leader takes over in under half a second** (I measured 0.46 s). The dashboard first told me 30 seconds; that story is below.

<figure class="diagram">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="{{ '/assets/yad/leader-failover-still.png' | relative_url }}">
    <img src="{{ '/assets/yad/leader-failover.gif' | relative_url }}" alt="A Grafana dashboard while the leader pod is deleted. The top panel shows yad-1 as leader, then yad-2 from the next 5-second step. The term goes from 10 to 11 once. Requests per second stay around 1.5 throughout and the commit index keeps rising on all three pods." loading="lazy">
  </picture>
  <figcaption>Recorded while a script sends reads and writes. yad-1 is deleted; yad-2 takes over, the term goes up by exactly one, and the requests never stop.</figcaption>
</figure>

The code is on [GitHub](https://github.com/theaveasso/YAD). As before, I wrote the core pieces myself with an AI assistant coaching me, test first.

## What changed from docker compose

Kubernetes needed surprisingly little from the database itself. Three small pieces of Go:

| Piece | Why Kubernetes needed it |
|---|---|
| **"Which node am I?" from the pod name** | Kubernetes names the pods `yad-0`, `yad-1`, `yad-2` and keeps the name and the disk when a pod is recreated. So a pod reads its node ID from its own hostname. |
| **Followers forward writes to the leader** | `localhost:8080` reaches a random pod. Before, a follower answered "go to the leader at `yad-1.yad:8000`", an address that only exists inside the cluster. Now the follower carries the request over itself. |
| **A `/metrics` page** | Prometheus reads plain text. The project uses only Go's standard library, so I wrote the format by hand, including a latency histogram. |

The rest is configuration, and two settings did most of the work:

- **`publishNotReadyAddresses`**: a pod only counts as ready once there's a leader, and there's only a leader once pods can find each other by name. By default a name only exists for ready pods, so the three would wait for each other forever.
- **`podManagementPolicy: Parallel`**: by default Kubernetes starts `yad-1` only after `yad-0` is ready, which never happens with one node out of three.

## Infrastructure as code, with a chicken and an egg

Everything is OpenTofu: the kind cluster, Prometheus and Grafana from a Helm chart, and my own Helm chart for the database. OpenTofu keeps its memory of what it built in a state file, and I wanted that in S3, on [Floci](https://github.com/floci-io/floci), a local AWS emulator. But the S3 bucket is itself something OpenTofu creates. So there are two stages: a tiny one with local state that only creates the bucket, then the real one that stores its state in that bucket.

A second `plan` after `make up` says **No changes**, which is how I know the code really describes what's running.

## Bugs the tests caught

**One copied line made writes vanish.** When a follower forwards a write, it has to copy two headers: the client ID and the request number. Together they're how the leader recognises a retry and doesn't apply it twice. I copy-pasted the line and wrote the request number into the client ID header. The leader saw "client 1, request 0", decided it had already applied that one, and dropped the write without an error. A test that sends a write through a follower and reads it back caught it.

**Keys with `?` in them were saved under the wrong name.** A final review of the whole milestone found this one. A key like `a?b` travels in the URL as `a%3Fb`. Go hands the server the *decoded* path, `/kv/a?b`, and I built the leader's URL from that. The leader then read it as key `a` plus a query string, saved the value under `a`, and answered "OK". `#` cut the key short and `/` gave a 404. The fix was one call that keeps the encoding (`RequestURI()` instead of `Path`), and a test with all three characters.

## "It took 30 seconds to get a new leader"

That's what I saw the first time I deleted the leader with the dashboard open. Raft is meant to fail over in well under a second, so something was wrong. I checked each step from the pods to the screen:

| Where I looked | New leader after |
|---|---|
| Asking each pod directly, every 200 ms | **0.46 s** |
| Prometheus, which reads the pods every 5 s | 6 s |
| The Grafana dashboard | about 30 s |

The database was fine. Grafana's data source had a default saying "data arrives every 30 seconds", so it drew the leader panel in 30-second blocks. Setting the panels to 5-second steps fixed it; the recording above is after the fix.

The lesson: a dashboard can only show what its slowest setting allows. **Before believing a graph, measure the same event one layer down.**

*Update: the dashboard now looks one layer down by itself.* The first metrics answered "how slow are requests?" but not "where does the time go?". `/metrics` now also shows Raft's side (log entries since the last snapshot, the size of its state, and the time spent writing that state on every write) and the storage engine's (memtable size, number and size of files, flushes and compactions). The dashboard has six new panels for them.

## Keeping it safe on a laptop

- **No credentials in the code.** The Grafana password and the emulator's login come from a `.env` file that git ignores. Change the password there and `make up` restarts Grafana with the new one.
- **Everything listens on `127.0.0.1` only.** Docker's default is every network interface, which on café Wi-Fi would let anyone read the OpenTofu state, including the cluster's admin key.

## Next

Each pod's disk survives a restart, but not a lost disk. Next, the nodes back up their snapshots to S3, and the test gets harsher: wipe a node's disk completely and watch it rebuild itself from the backup.

After that comes [Chaos Mesh](https://chaos-mesh.org/). So far I delete pods politely: Kubernetes tells them to stop, and they close their connections. Chaos Mesh cuts the network and kills pods without warning.
