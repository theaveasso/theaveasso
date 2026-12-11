---
layout: post
title: "Building a database from scratch: whisper before you shout"
description: "Fixing a real bug found in Docker: a Raft node that was cut off kept raising its term and knocked out a healthy leader when it came back. Pre-vote, explained, with the before-and-after numbers."
series: "Building a database from scratch"
part: 5
reading: 5
---

**The result first:**

- **A Raft node that is cut off no longer knocks out a healthy leader when it comes back.**
- In a test that cuts a follower off for 1.5 seconds, its term used to climb from 1 to 6. **Now it stays at 1, and the leader keeps its job.**
- The Docker restart from [Part 4](../raft-try-to-break-it/) that pushed the term from 17 to 23 and replaced the leader: **now the term stays put, 3 restarts out of 3.**

| What I did (3 containers in Docker) | Before | After |
|---|---|---|
| Stop a follower, start it again | Term 17 → 23, leader replaced for no reason | Term stays 1, same leader |
| Stop the leader | New leader | New leader in term 2 (still works) |
| Start the old leader again | — | Rejoins as a follower, no extra election |

The code is on [GitHub](https://github.com/theaveasso/YAD). As before, I wrote the core of it with an AI assistant coaching me through it: test first, then the code.

## The bug

In Raft, an election starts with a node announcing "I'm running for term 7." It raises its term **before** anyone answers, and saves it to disk. A term never goes back down.

Now put a node alone in a room. Maybe the network split, or, as in my Docker test, a container restarted and its network took a second to come up. It hears no leader, so it starts an election. Nobody answers. It times out and tries again with term 8, then 9, then 10.

{% include note.html number="1" text="Diego Ongaro's PhD thesis, section 9.6, calls this a *disruptive server* and proposes pre-vote as the fix." %}
When it can finally talk again, its term is the biggest in the cluster. Raft has one rule for that: **whoever has the bigger term wins the argument.** The healthy leader sees the big number and steps down. The cluster runs a whole election for nothing.

Nothing is lost, because terms exist precisely to make this safe. But for a moment there's no leader, and every write waits.

## The fix: ask before you announce

**Pre-vote** splits an election into a whisper and a shout.

1. **Whisper:** "If I ran for term 7, would you vote for me?" Nobody changes anything. Nothing is saved.
2. **Shout:** only if a majority whispers back yes does the node raise its term and run the real election.

A node alone in a room gets no answers to its whisper, so it never shouts, so its term never grows.

The other half is how a node answers a whisper. It says **no** if any of these is true:

- it is the leader itself;
- it heard from a leader in the last 150 ms, so there's already a boss;
- the asking node's log is behind its own.

The second rule is what makes a healthy cluster ignore the returning node: the followers get a heartbeat from the leader every 50 ms, so they all say no.

```go
func (node *Node) grantPreVote(args RequestVoteArgs) bool {
	if node.role == Leader || node.heardFromLeaderRecently() {
		return false
	}
	return args.Term > node.currentTerm && node.candidateLogUpToDate(args)
}
```

## The fix is mostly deleting lines

Pre-vote turned out to be the real election with every line that changes state removed: no "I'm a candidate", no `term++`, no "I vote for myself", no save to disk.

| Real election | Pre-vote |
|---|---|
| Become a candidate | — |
| `term++` and save it | — |
| Ask for votes for `term` | Ask for votes for `term + 1`, marked as a pre-vote |
| Majority → become leader | Majority → **now** run the real election |

Two details were easy to get wrong:

- **The world can change while you wait.** By the time a majority says yes, another node may already have won and sent me a newer term. Before shouting, the node checks that it still isn't the leader and that its term hasn't moved.
- **The callback runs with the node's lock held**, and the real election takes the same lock. Calling it directly would make the node wait for itself forever. It has to start in a new goroutine.

## How I know it works

A test reproduces the Docker bug in memory: elect a leader, cut one follower off for 1.5 seconds, reconnect it. Before the fix, the follower's term climbed to 6 or 8 and the leader was replaced. After the fix, the follower's term doesn't move, and the leader is still the leader in the same term.

Then I re-ran the Docker demo that found the bug: restart a follower three times, restart the leader once. The numbers are in the table at the top.

## Try it

The diagram on [my homepage](../../#work) is now a small simulation of the same rules, including pre-vote. Crash three of the five nodes and watch: the two survivors whisper to each other, but two yeses out of five is not a majority, so nobody shouts and their terms stay put.

## Next

As promised in Part 4: a local Kubernetes cluster built with infrastructure-as-code, one pod per node, and dashboards for what's happening inside.
