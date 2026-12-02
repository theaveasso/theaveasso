---
layout: post
title: "Accept now, finish later: long requests as a state machine"
description: "When a request waits on slow work, return right away with a job id, do the work in the background, and track every job through clear states. Then make sure no job gets stuck."
series: "Scaling a web app, step by step"
part: 3
reading: 8
---

After [part 2]({{ '/blog/requests-getting-slower/' | relative_url }}) the database is fast again, but some requests are still slow. Not because of a bad query: the work itself takes time. Generating a report, transcoding a video, or charging a card through a payment provider that sometimes takes 20 seconds to answer.

Holding the HTTP request open for that is fragile:

- **Timeouts.** Load balancers, proxies and mobile networks all give up eventually (an AWS Application Load Balancer's idle timeout is 60 seconds by default). The user sees an error even though the work may have finished.
- **Retries cause duplicates.** The user, or the client library, tries again and the work runs twice.
- **Releases cut it off.** A server that is shutting down must either wait for the slow request or drop it.

I saw the first problem directly at Everlast: large video uploads through the browser kept timing out. The fix there was to move the slow part off the server entirely, into a desktop app that transcodes locally ([details here]({{ '/projects/everlast/' | relative_url }})). For work that has to happen on the server, the general pattern is below.

## The pattern: save, answer, then work

{% include diagram.html name="blog3-async" alt="A client posts to the API, which saves a pending job, puts it on a queue and returns 202 with an id. A worker takes the job, calls a slow service and marks the job done or failed. A reconciler that runs every few minutes checks stuck jobs against the slow service. The slow service can also call back with a webhook." caption="The request takes milliseconds. The slow part happens in the background, and every step is recorded." %}

1. **Save first.** The API writes a row for the job with status `pending` and gets an id.
2. **Answer straight away.** Return `202 Accepted` with the id, and a URL where the client can check progress.
3. **Queue the work.** Put the job id on a queue (SQS, RabbitMQ, or a Redis-based queue).
4. **A worker does it.** It takes the id from the queue, does the slow work and records the result.
5. **The client finds out** by polling `GET /jobs/{id}`, or by receiving a webhook from you when the job finishes.

```ts
app.post("/reports", async (req) => {
  const job = await db.jobs.insert({ type: "report", status: "pending", input: req.body });
  await queue.send({ jobId: job.id });
  return json({ id: job.id, status: "pending", check: `/jobs/${job.id}` }, 202);
});
```

## Make the states explicit

A job is a small **state machine**. Write the allowed states and moves down, and refuse anything else:

```
pending ──▶ processing ──▶ succeeded
                 │
                 └──────▶ failed ──▶ pending   (retry, up to N times)
```

The worker moves a job forward with a **conditional update**, so that two workers can never both claim the same job:

```sql
UPDATE jobs SET status = 'processing', started_at = NOW()
WHERE id = $1 AND status = 'pending';
-- 1 row updated: this worker owns the job. 0 rows: someone else has it, skip.
```

Queues deliver messages **at least once**, so the same job id will sometimes arrive twice. The conditional update makes that harmless, and so does the idempotency idea from [part 1]({{ '/blog/from-one-server-to-aws/' | relative_url }}). When the slow step calls an outside provider, pass your job id as its idempotency key too, so a retry never charges twice.

## Don't lose jobs between steps

There is a gap in step 1 to 3: the API saves the row, then crashes before putting the message on the queue. The job sits at `pending` forever.

Two ways to close it:

- **Outbox:** in the same database transaction as the job row, also insert an "outbox" row. A small process reads the outbox and publishes to the queue. The job and the message are saved together or not at all.
- **Reconciliation:** accept that things will sometimes be missed, and sweep for them.

## The reconciler: the part people skip

Webhooks get lost. Workers crash halfway. Providers have outages. So something has to look for jobs that are stuck, and fix them. A **reconciler** is a scheduled job, every few minutes, that:

1. Finds jobs that have been in `pending` or `processing` for longer than they should be.
2. For each, asks the source of truth what really happened, for example by calling the payment provider's "get payment" API with your job id.
3. Moves the job to the right state, re-queues it, or alerts a person after too many attempts.

With a reconciler, a lost webhook means a delay of a few minutes, not a customer who paid and never got their order.

## Webhooks from a provider

When the slow service calls you back with a webhook, treat it like any other input from the internet:

- **Check the signature.** Providers sign the payload with a shared secret (usually an HMAC); reject anything that does not verify. I used the same idea at Everlast for HMAC-signed referral tracking links.
- **Expect duplicates and wrong order.** Apply the change with the same conditional update, so a late or repeated webhook cannot move a job backwards.
- **Answer fast.** Save the event, return `200`, and process it in the background.

## What it costs

The app now has a queue, workers, a reconciler and more states to test, and the user sees "processing" instead of an instant answer. That is worth it for work that is slow, or depends on someone else's system. For a request that takes 200 ms, keep it simple and synchronous.

Next: [inside one Node.js server: keeping the event loop free]({{ '/blog/nodejs-event-loop/' | relative_url }}).
