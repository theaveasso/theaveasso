---
layout: post
title: "orctor: a container orchestrator from scratch"
description: "Why I'm building orctor, a small container orchestrator in Go: the architecture, the one idea every orchestrator is built on, and what I'm deliberately leaving out."
series: "Building an orchestrator in Go"
part: 1
reading: 3
---

I'm building **orctor**, a small container orchestrator in Go. It's a Kubernetes in miniature, aiming for under 3,000 lines.

I'm not trying to replace anything. Kubernetes is over 2 million lines, so you don't learn how it works by reading it. You learn it by building the smallest thing that has every real part, and running into the same problems.

Code: [github.com/theaveasso/Orctor](https://github.com/theaveasso/Orctor)

## Architecture

```
 user ──HTTP──▶ Manager ──HTTP──▶ Worker ──▶ Docker
                  │  ▲               │
          scheduler  └─── state ─────┘
```

| orctor | Kubernetes | Nomad |
|---|---|---|
| Manager | control plane (API server, scheduler, controllers) | server |
| Worker | kubelet | client |
| Task | pod (roughly) | task |

- **The manager** owns decisions: where a task runs, and what the cluster *should* look like.
- **The worker** owns execution: it runs containers and reports what's *actually* happening.

Neither one does the other's job.

## The one idea

Every orchestrator is built from control loops:

> Store the **desired** state. Observe the **actual** state. Act to close the gap. Repeat.

orctor has this at two levels:
- The **worker** reconciles its queue (desired) against its own record of containers (actual).
- The **manager** reconciles what it has scheduled against what the workers report.

Most of the interesting bugs live in the gap between those two views.

A task's lifecycle is a small state machine. Every move is checked against an explicit table, so an invalid move like `Completed → Running` is rejected:

```
Pending → Scheduled → Running → Completed
              └─────────┴─────→ Failed
```

## Deliberately out of scope

- **Highly available manager.** That needs consensus. I've built Raft before ([three replicas, then kill the leader]({{ '/blog/raft-kill-the-leader/' | relative_url }})), so orctor runs one manager. If it dies, running containers keep running; only new work stops.
- **Persistence, auth, service discovery, networking.** Each is a project of its own.

## The series

1. **This post:** what and why
2. [The worker]({{ '/blog/orctor-worker/' | relative_url }}): running containers, and the reconcile loop
3. [The control plane]({{ '/blog/orctor-control-plane/' | relative_url }}): manager, APIs and scheduling over HTTP
4. [When tasks die]({{ '/blog/orctor-when-tasks-die/' | relative_url }}): health checks, restarts, and timing bugs
5. [Retries and failure thresholds]({{ '/blog/orctor-retries-and-thresholds/' | relative_url }}): when to try again, and when to give up
