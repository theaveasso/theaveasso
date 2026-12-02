---
layout: post
title: "Inside one Node.js server: keep the event loop free"
description: "Node.js handles thousands of connections on one thread, as long as nothing blocks that thread. How to run independent work at the same time, handle partial failures, and move CPU-heavy work to worker threads."
series: "Scaling a web app, step by step"
part: 4
reading: 7
---

The first three parts were about the system around the app. This one is about the code inside a single Node.js server, because a server that wastes its time scales badly no matter how many copies you run.

## One thread runs your JavaScript

Node.js runs all your JavaScript on **one thread**, the event loop. It stays fast because waiting is handed off: while a database query or an HTTP call is in flight, the thread serves other requests, and comes back when the answer arrives.

That gives two rules:

1. **Waiting is cheap.** Run independent waits at the same time.
2. **Computing is expensive.** Any long CPU work on the main thread blocks every other request on that server.

## Run independent work at the same time

A common slow pattern is awaiting things one after another when they don't depend on each other:

```ts
// About 300 ms: each call waits for the one before it
const user = await getUser(id);           // 100 ms
const orders = await getOrders(id);       // 100 ms
const prefs = await getPreferences(id);   // 100 ms
```

```ts
// About 100 ms: all three run at once
const [user, orders, prefs] = await Promise.all([
  getUser(id),
  getOrders(id),
  getPreferences(id),
]);
```

### Promise.all or Promise.allSettled?

- **`Promise.all`** rejects as soon as one promise fails. Use it when you need every result: no user, no page. Note that the other calls keep running; their results are just ignored.
- **`Promise.allSettled`** waits for all of them and tells you which succeeded. Use it when partial results are fine, like a dashboard where one broken widget should not blank the whole page.

```ts
const results = await Promise.allSettled([getSales(), getTraffic(), getSignups()]);
const widgets = results.map((r) =>
  r.status === "fulfilled" ? r.value : { error: "unavailable" }
);
```

Add a timeout to anything that calls another service, so one slow dependency can't hold the request forever:

```ts
const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
```

### Don't start 10,000 promises at once

`Promise.all` over a huge list starts everything at the same moment: 10,000 database queries or HTTP calls, which can exhaust the connection pool or get you rate-limited. Limit how many run at once:

```ts
async function mapWithLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;                     // safe: JavaScript runs one line at a time
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

await mapWithLimit(userIds, 10, sendWelcomeEmail);   // at most 10 at a time
```

Libraries such as `p-limit` do the same thing.

## Move CPU-heavy work off the main thread

Resizing images, parsing a large file, hashing, building a big PDF: these are computation, not waiting, and while they run, the event loop is stuck. Every other user on that server waits too.

Options, from smallest to largest:

1. **Break it up.** Process a big array in chunks and yield between chunks (`await new Promise(setImmediate)`), so other requests get a turn.
2. **Worker threads.** `node:worker_threads` runs JavaScript on another thread with its own event loop. Use a pool (for example `piscina`) rather than starting a new thread per request.
3. **A separate service or queue.** If the work is heavy or slow, it should not be inside a request at all; that is the pattern from [part 3]({{ '/blog/accept-now-finish-later/' | relative_url }}).

```ts
// main.ts
import { Worker } from "node:worker_threads";

function resizeInWorker(input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./resize-worker.js", import.meta.url), { workerData: input });
    worker.once("message", resolve);
    worker.once("error", reject);
  });
}
```

```ts
// resize-worker.ts
import { parentPort, workerData } from "node:worker_threads";
parentPort!.postMessage(resize(workerData));   // runs off the main thread
```

Some built-in work, such as file system calls, `crypto.pbkdf2` and compression, already runs on libuv's thread pool, which has 4 threads by default (`UV_THREADPOOL_SIZE`). Under heavy load of those calls, that pool can become the bottleneck too.

## Measure the event loop

You can't fix what you can't see. Node has a built-in histogram of event loop delay:

```ts
import { monitorEventLoopDelay } from "node:perf_hooks";

const h = monitorEventLoopDelay({ resolution: 20 });
h.enable();
setInterval(() => {
  console.log({ p99ms: h.percentile(99) / 1e6 });   // values are in nanoseconds
  h.reset();
}, 10_000);
```

If the p99 delay climbs above a few tens of milliseconds, something is blocking the thread. Export it as a metric next to request latency, and alert on it.

## Summary

| Situation | Use |
|---|---|
| Independent waits | `Promise.all` |
| Partial results are fine | `Promise.allSettled` |
| Calling another service | a timeout (`AbortSignal.timeout`) |
| A long list of calls | a concurrency limit |
| CPU-heavy work | worker threads, or a queue and worker |
| "Is something blocking?" | `monitorEventLoopDelay` |

That ends the first series. The full path: [stateless servers]({{ '/blog/from-one-server-to-aws/' | relative_url }}), [a faster database]({{ '/blog/requests-getting-slower/' | relative_url }}), [slow work in the background]({{ '/blog/accept-now-finish-later/' | relative_url }}), and a free event loop.
