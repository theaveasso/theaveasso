---
layout: post
title: "Requests are getting slower: indexes, read replicas, then partitioning"
description: "When response times creep up, work from the cheapest fix to the most expensive: measure, fix the query, add an index, then split reads from writes, and only then split the data."
series: "Scaling a web app, step by step"
part: 2
reading: 8
---

The app from [part 1]({{ '/blog/from-one-server-to-aws/' | relative_url }}) now runs on several stateless servers behind a load balancer. Adding app servers is easy now, so the bottleneck moves to the one thing every server shares: the database.

The rule for this whole post is: **fix the cheapest thing first.** Each step below is more work and more risk than the one before it.

## Step 0: measure before changing anything

"The app is slow" is not something you can fix. Find out which endpoint is slow and which query inside it:

- Request timing per endpoint (an APM tool, or a log line with the duration).
- The database's **slow query log** (MySQL's `slow_query_log`, or `pg_stat_statements` in PostgreSQL).
- `EXPLAIN` on the worst query, to see how the database actually runs it.

Very often the problem is one query, called a lot.

## Step 1: fix the query and add the missing index

Without an index, the database reads every row in the table to find the few you want. That is fast with a thousand rows and painful with ten million.

```sql
EXPLAIN SELECT id, total FROM orders
WHERE customer_id = 42 AND status = 'paid'
ORDER BY created_at DESC LIMIT 20;
-- type: ALL, rows: 9,800,000   <- a full table scan
```

An index on the columns in the `WHERE`, in the right order, followed by the `ORDER BY` column, lets the database jump straight to the rows:

```sql
CREATE INDEX idx_orders_customer_status_created
  ON orders (customer_id, status, created_at);
-- EXPLAIN now: type: ref, rows: 20
```

Some rules I follow:

- **Column order matters.** An index on `(customer_id, status, created_at)` helps queries that filter on `customer_id` first. It does not help a query that filters only on `status`.
- **Indexes are not free.** Every insert and update has to update every index on the table, so add the ones your slow queries need, not one per column.
- **Check the query itself too.** Common culprits are N+1 queries (one query per item in a list), `SELECT *` on wide tables, and `OFFSET 100000` pagination. For the last one, paginate by the last id you saw instead (`WHERE id < ?`).

A cache such as Redis in front of a hot, rarely changing read is the other cheap win, as long as you have a clear rule for when the cached copy goes stale.

## Step 2: read-heavy? Add a read replica

Most apps read far more than they write: product pages, feeds, dashboards. If the database is busy mostly with reads, add **read replicas**: copies of the database that receive every change from the primary and answer read queries.

{% include diagram.html name="blog2-replica" alt="App servers send inserts and updates to the RDS primary and select queries to a read replica, which receives an asynchronous copy of every change from the primary" caption="Writes go to the primary. Reads are spread across replicas." %}

The app now needs two connections, one for writes and one for reads. I implemented this split on Amazon Aurora at VTech and took it to production.

The catch is **replication lag.** The copy is asynchronous, so a replica can be a moment behind. If a user saves their profile and the next page reads it from a replica, they may see the old version and think the save failed. The usual rule: **right after a user writes something, read it back from the primary** (for that user, for a few seconds), and send everything else to replicas.

## Step 3: write-heavy? Partition, then shard

Replicas do not help with writes: every write still goes to the one primary. When the writes themselves are too many, you have to split the data.

**First, try a bigger primary.** Moving to a larger instance is boring, and boring is good. Do this before anything below.

**Partitioning** splits one large table into pieces inside the same database, for example one partition per month of `orders`. Queries for recent orders only touch recent partitions, indexes stay small, and deleting old data becomes dropping a partition instead of a huge `DELETE`. Nothing in the app has to change.

**Sharding** splits the data across several separate databases, for example by `customer_id`. Each database holds some of the customers and takes only their writes. This is the only option that scales writes without limit, and it is expensive:

- Every query must know which shard to go to, so the shard key has to appear in almost every query.
- Queries across shards, such as "top products across all customers", become hard.
- One very large customer can overload a shard, and moving data between shards is a project of its own.

I would shard only when partitioning and the biggest instance size are both exhausted, and I would choose the shard key from how the data is actually queried.

## One more option: move the heavy reports out

Sometimes the database is slow because of a few large reports, not user traffic. Analytics queries scan millions of rows and hurt everyone else. At Everlast I moved reporting into a **ClickHouse** warehouse fed from 15 MySQL databases, so the business could run heavy queries on 62M+ rows without touching production.

## Summary

| Symptom | First try | Then |
|---|---|---|
| One slow query | `EXPLAIN`, fix the query, add an index | cache the result |
| Many reads | read replicas | caching |
| Many writes | bigger primary | partitioning, then sharding |
| Heavy reports | a separate analytics database | |

Next: [some requests are slow because the work itself is slow]({{ '/blog/accept-now-finish-later/' | relative_url }}).
