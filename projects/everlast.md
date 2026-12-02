---
layout: default
title: "Everlast: a streaming platform end to end"
description: "The media pipeline, releases with no downtime, and the analytics warehouse behind a video and music service used by about 6,000 people a day."
permalink: /projects/everlast/
---
<article class="prose" markdown="1">
<header class="posthead">
<div class="where">Everlast · Oct 2025 – Oct 2026 · primary engineer</div>
<h1>A streaming platform, end to end</h1>
<p class="lede">I was the main engineer behind a video and music streaming service used by about 6,000 people a day: on-demand content and 24/7 live channels. I worked directly with company leadership to decide what to build, then built it and kept it running.</p>
</header>

## 1. From source file to viewer

{% include diagram.html name="everlast-media" alt="The content team's source files go through an Electron upload app with FFmpeg on their own computer, as HLS, into SeaweedFS storage on our servers; OvenMediaEngine turns files into 24/7 channels; a CDN delivers the streams to the MacCMS web front end and to viewers" %}

**The problem.** Big video files were uploaded through the browser and nginx, and kept timing out. The servers had old spinning disks, so transcoding on them was slow, and one overloaded legacy server sat in the middle of everything.

**What I did.** I worked with the content operations team to redesign the workflow. I built a desktop app in Electron that transcodes on the content team's own machine with FFmpeg and uploads straight to SeaweedFS storage. OvenMediaEngine turns the on-demand library into channels that run around the clock, and a CDN delivers everything to viewers. The front end is MacCMS, which I set up and hosted myself; I had never used it before and ended up knowing it inside out.

<p class="result">Uploads no longer pass through nginx, and transcoding load came off the servers.</p>

## 2. Releases with no downtime

{% include diagram.html name="everlast-release" alt="A developer pushes to GitLab CI, which builds an image into Harbor; on Google Cloud, Dokploy pulls the image and tells Traefik to switch traffic from the live blue version to the new green version" %}

**The problem.** Five Google Cloud instances, 40+ containers and several projects, with releases that had to happen during the day without interrupting viewers.

**What I did.** Every merge runs a GitLab CI pipeline (about five minutes) that builds a container image and publishes it to Harbor. Dokploy deploys it next to the running version, and Traefik moves traffic to the new version only once it is healthy: a blue-green release. Services shut down gracefully, finishing in-flight requests before they exit, and queued jobs pick up again after a release. Traefik also handles domain-based routing and HTTPS certificates.

<p class="result">1,300+ changes shipped to production this way, with no major outages.</p>

I am rebuilding this setup from scratch as an open project, so I can show every piece.

## 3. An analytics warehouse

{% include diagram.html name="everlast-data" alt="Fifteen MySQL production databases send changes through RabbitMQ into ClickHouse, which holds 62 million rows; Metabase dashboards on top serve the business team" %}

**The problem.** The old BI system couldn't keep up, and heavy reports competed with production traffic.

**What I did.** I replaced it with a ClickHouse warehouse fed from all 15 production MySQL databases through RabbitMQ, with checks that the data actually arrived, Metabase dashboards for the business, and runbooks for whoever maintains it next.

<p class="result">62M+ rows available for reporting, without touching production databases.</p>

## Also built

- **Conversational automation** across Telegram, WhatsApp and Messenger, for media discovery, customer engagement and marketing.
- **AI-powered media workflows** for subtitle translation and processing content metadata.
- **Multi-domain routing and attribution** that keeps the referral source through user registration, with HMAC-signed tracking.

## How I worked

Each feature started with a short design doc and a plan, agreed with leadership. I built most of the product code with AI coding agents and reviewed everything they produced for architecture, coupling and correctness before it shipped.

**Stack:** TypeScript · FFmpeg · HLS · OvenMediaEngine · SeaweedFS · Electron · MacCMS · Docker · Dokploy · Traefik · GitLab CI · Harbor · Google Cloud · Prometheus · Sentry · MySQL · RabbitMQ · ClickHouse · Metabase

</article>
