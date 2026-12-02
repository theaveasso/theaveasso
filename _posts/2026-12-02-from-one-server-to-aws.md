---
layout: post
title: "From one server to AWS: making the app stateless"
description: "Move off a single on-premises server, then handle traffic spikes with a load balancer and auto scaling. The hard part is not the servers, it is making the app safe to run on many of them."
series: "Scaling a web app, step by step"
part: 1
reading: 8
---

This series follows one imaginary web app as it grows, and the decision I would make at each step. It is a typical path, not a story about one company. Where I have done something in production, I say so.

## Day one: everything on one server

The app, the database and the uploaded files all live on one machine in an office or a rented rack.

{% include diagram.html name="blog1-before" alt="Users reach one on-premises server that runs a Node.js app, a MySQL database and a local disk for uploads" %}

This is a good way to start. It is cheap, easy to understand, and one person can run it. The problems arrive together:

- **One machine is a single point of failure.** A dead disk or a power cut takes everything down.
- **It cannot grow sideways.** You can buy a bigger machine, but only up to a point, and every upgrade is downtime.
- **Backups and patching are your job,** and they are the jobs that get skipped.
- **Releases are risky,** because the only copy of the app is the one serving users.

## Step 1: move each piece to the service built for it

Instead of copying the whole machine to the cloud, split it into its parts:

| Piece | Before | After | Why |
|---|---|---|---|
| App | process on the server | **EC2** instances | you can run more than one |
| Database | MySQL on the same disk | **RDS** | backups, patching and failover are managed |
| Uploads and static files | local disk | **S3** | storage that every app server can reach |
| Delivery | straight from the server | **CloudFront** in front of S3 | files are served from a location near the user |

Moving files to S3 matters more than it looks. As long as uploads sit on one server's disk, you can never add a second server, because the second one would not have the files.

## Step 2: traffic spikes

A marketing email goes out and traffic triples for an hour. One app server is not enough, and buying a bigger one for a single hour is a waste.

The answer is to run several identical app servers and put a load balancer in front:

- An **Application Load Balancer** receives every request and spreads it across healthy instances. It checks each instance's health endpoint and stops sending traffic to one that fails.
- An **Auto Scaling group** adds instances when load goes up (for example, CPU above 60% or requests per instance above a target) and removes them when it falls. Put the instances in at least two availability zones, so losing one data centre does not take the app down.

{% include diagram.html name="blog1-aws" alt="AWS diagram: users reach CloudFront, which serves static paths from S3 and sends API paths to a load balancer in a public subnet; the load balancer forwards to EC2 instances in an Auto Scaling group in a private subnet, which use RDS for data and ElastiCache for sessions" caption="Static files come from the edge. Any app server can answer any request." %}

## The real work: making the app stateless

The servers are the easy part. The hard part is that the code was written for one machine, and quietly depends on it. With a load balancer, two requests from the same user can land on two different servers, and a server can be removed at any moment. So nothing important can live only inside one server.

Things to move out of the app server:

1. **Sessions.** If sessions are stored in the process's memory, a user is logged out whenever the next request lands on a different server. Store them in Redis (ElastiCache), or use signed tokens that any server can check.
2. **Uploaded files.** Write them to S3, never to local disk.
3. **Scheduled jobs.** A cron job inside the app now runs once per server. With five servers, the daily email goes out five times. Run scheduled work in one place, or take a lock first.
4. **In-memory caches and counters.** Each server has its own copy, so they disagree. Shared state goes in Redis or the database.
5. **Configuration.** Read it from environment variables, so every server built from the same image behaves the same.

A useful test: if you can kill any one app server at any moment without a user noticing, the app is stateless enough.

Removing servers safely also needs **graceful shutdown**: when an instance is told to stop, it stops taking new requests, finishes the ones in progress, then exits. I set this up at Everlast so that releases and scale-downs never cut off a request in the middle; [that project is here]({{ '/projects/everlast/' | relative_url }}).

## Idempotency: the same request twice must be safe

Once there are load balancers, timeouts and retries, **the same request will sometimes arrive twice**. A user double-clicks "Pay". A mobile app retries after a timeout, even though the first attempt actually succeeded. A load balancer retries on another server.

For reads, that is harmless. For anything that creates or charges, it is a bug: two orders, two payments.

The fix is an **idempotency key**. The client generates a unique id for each action, such as a UUID created when the checkout page opens, and sends it with the request. The server records the key with the result, and if the same key comes again it returns the stored result instead of doing the work twice.

```sql
CREATE TABLE idempotency_keys (
  key         VARCHAR(64) PRIMARY KEY,
  status      VARCHAR(16) NOT NULL,   -- 'in_progress' or 'done'
  response    JSON,
  created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

```ts
async function createOrder(req: Request) {
  const key = req.headers.get("Idempotency-Key");
  if (!key) return json({ error: "Idempotency-Key header required" }, 400);

  // The primary key makes this insert succeed for exactly one request.
  const claimed = await db.tryInsert("idempotency_keys", { key, status: "in_progress" });
  if (!claimed) {
    const row = await db.get("idempotency_keys", key);
    return row.status === "done"
      ? json(row.response, 200)                       // same answer as the first time
      : json({ error: "still processing" }, 409);     // the first attempt is still running
  }

  const order = await placeOrder(req);
  await db.update("idempotency_keys", key, { status: "done", response: order });
  return json(order, 201);
}
```

The unique constraint does the real work: two copies of the request can arrive at the same moment on two different servers, and only one insert succeeds. Clean out old keys after a day or so.

## What it costs

- **More moving parts.** A load balancer, a cache and a managed database each need monitoring and cost money.
- **Network hops.** Sessions in Redis add a few milliseconds to every request.
- **Discipline.** Every new feature has to stay stateless. One developer writing a file to local disk brings the old problem back.

It is worth it once one server is the limit, or once an hour of downtime costs more than the extra services. Before that, the single server is fine.

Next: [the app is up, but requests are getting slower]({{ '/blog/requests-getting-slower/' | relative_url }}).
