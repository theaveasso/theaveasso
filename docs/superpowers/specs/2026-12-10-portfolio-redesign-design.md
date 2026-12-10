# Portfolio redesign: the technical-paper look

*Date: 2026-12-10 · Site: Jekyll on GitHub Pages, `baseurl: /theaveasso`*

## Intent

The site reads like a generic Jekyll portfolio: every project gets the same weight, the strongest recent work (YAD, the from-scratch database) only appears as blog links near the bottom, section headings are small grey all-caps labels, and the homepage carries its own inline CSS that has drifted from `assets/site.css`.

The goal is a site that reads like a senior engineer's: calm and text-led, a few flagship stories told as problem → decision → result, each backed by one hard number shown right next to it, and one diagram per flagship that is shaped like that story.

**Who it's for:** people deciding, in under a minute, whether my work in platform/infrastructure is worth a closer look; secondarily, full-stack and C++/graphics readers.

## Decisions already made

| Decision | Choice |
|---|---|
| What the page leads with | Platform and infrastructure. Flagships: YAD, the media centre, zero-downtime deploys. Graphics stays, lower and shorter. |
| Diagrams | Each diagram is shaped like its story (not one generic box-and-arrow style). Media centre = the journey of one file. Deploys = a timeline of live traffic moving from the old version to the new one. |
| Visual direction | "Technical paper": serif text like a well-typeset paper; numbers sit in the margin as side notes next to the paragraph they prove. |
| Scope | The whole site in one style: homepage, blog index, posts, the Everlast case study. One stylesheet. Stay on Jekyll. |

## Goals

1. A visitor sees who I am, what I build, and the three flagship stories with their numbers without scrolling far.
2. One stylesheet (`assets/site.css`) for every page; the homepage has no inline `<style>`.
3. Margin notes work on the homepage and in posts, and collapse gracefully on narrow screens.
4. Three hand-drawn inline SVG diagrams for the flagships.
5. Existing posts render correctly with **no edits to their Markdown**, including their Mermaid diagrams and PNG diagrams.

## Non-goals

- The interactive Raft demo (separate project later). The YAD story reserves a spot for it: for now a static three-node diagram.
- Rewriting post content or the Everlast case study text.
- Changing any URL.
- Leaving Jekyll, or adding plugins GitHub Pages doesn't support.

## Anti-goals (a failure even if it "works")

- Rounded cards, grids of identical boxes, shadows, gradient washes.
- The current chip-and-arrow "pipeline" strips.
- Monospace "stack" lines and tags under every project; tracked all-caps labels; `→` appended to links; middle-dot meta strings as decoration.
- Scroll-triggered fade-ins or hover animations on everything.
- A homepage that looks different from the posts.

## Visual system

### Colour

| Name | Light | Dark | Use |
|---|---|---|---|
| paper | `#FBFBF9` | `#15171A` | background |
| ink | `#1B1F24` | `#E6E4DF` | text |
| graphite | `#5A6069` | `#9AA0A8` | secondary text, margin-note body |
| rule | `#D9DCE0` | `#2C3036` | hairlines, note rule, table lines |
| ink blue | `#2B4C9B` | `#8FA8E8` | links, margin-note numbers, the main diagram line |
| deploy green | `#2C7A4B` | `#6FC08F` | diagrams only: the "new version" in the deploy timeline |

Dark mode follows `prefers-color-scheme`, as today. Contrast of every text colour on paper must meet WCAG AA.

### Type

- **Newsreader** (Google Fonts, optical sizes, weights 400/500/600, plus 400 italic) for everything: headings, body, margin notes. One family; hierarchy comes from size and weight.
- **JetBrains Mono** 400 for code only (inline `code` and `pre`). Nothing else is set in mono.
- Body 18px/1.6 on desktop (17px mobile). Scale from body: notes 14px, h3 21px, h2 26px, page h1 36–40px, name on the homepage the same as h1 (no giant hero type).
- Old-style figures in running text (`font-variant-numeric: oldstyle-nums`), lining figures in margin-note numbers and tables.
- Line length: text column max ≈ 66ch.

### Layout and the margin-note system

- One left-aligned text column (≈ 640px) with a margin column (≈ 180px) to its right, gap ≈ 40px. Total content width ≈ 860px, left-aligned within a centred container.
- **Margin note**: a big number (ink blue, ~24px, weight 500) over a short graphite description (14px), with a 1px rule on its left. It aligns with the top of the paragraph it belongs to.
- Below ~1000px wide there is no margin column: a note becomes a compact inline block directly after its paragraph (number and description on one line where it fits), keeping the left rule.
- Headings are real headings: h2 for page sections in ink at 26px, not small labels.
- Section separation by space, with an occasional full-width hairline (`rule`) between major homepage sections only.
- Diagrams span the text column (not the margin) and may extend into the margin on wide screens.

### Authoring margin notes

- Homepage: plain HTML in `index.html`.
- Posts: a new include, `{% include note.html number="205 ms" text="from killing the leader to a new one" %}`, placed right after the paragraph it belongs to. Documented in `WRITING.md`. Existing posts don't need it.

## Homepage content (top to bottom)

1. **Header.** Name (h1). One lead paragraph: *"I build and run the systems behind products: media pipelines, deployments that don't take the site down, and lately a distributed database written from scratch."* A plain contact line: availability, location and time zone, remote, languages; email with the existing copy button; GitHub, LinkedIn, Writing. Wording of facts unchanged from today.
2. **YAD: "A database from scratch, checked under chaos."** Its own h2, clearly a personal project (the opening sentence says so, with the year). 2–3 short paragraphs: what it is (Go, own Raft, LSM storage), how it's tested (nemesis + linearizability checker), what broke along the way. Notes: **205 ms** leader failover; **3,000+** operations checked under partitions and crashes, none illegal. Static three-node Raft diagram (the future demo's spot). Links: the four-part series, GitHub repo.
**Production work at Everlast, 2025–2026** is one h2 with the role ("primary engineer") in its first sentence; the media centre, deploys and More work sit under it as h3 stories, so job work and the personal project are never confused. *(Builder-check call.)*

3. **Media centre: "The media centre behind a streaming service."** Story as today, tightened. Note: **~6,000** viewers a day. Diagram: the journey of one file (upload app → transcode + encrypt → storage → scheduled into a 24/7 channel → CDN → viewers). Link: the Everlast case study.
4. **Deploys: "Deploys with no downtime."** Story as today. Note: **1,300+** commits shipped this way, no major outages. Diagram: traffic timeline, old version (blue) handing over to new (green) with no gap; marks for `git push`, CI ~5 min, the switch, queued jobs resuming.
5. **More work.** Uploads that stopped timing out; the analytics warehouse (note: **62M+** rows from 15 MySQL sources). Two short paragraphs, no diagrams.
6. **C++ and graphics.** Vulkan renderer (in progress), jagfx, the Unreal multiplayer prototype: one or two sentences each, as a simple list.
7. **Writing.** Each series name once, as a heading line with its one-sentence description, then its parts in order with the series prefix removed from the titles. Generated with Liquid from `site.posts` grouped by `series` and sorted by `part`, so new posts appear automatically.
8. **How I work.** Today's paragraph.
9. **Earlier.** Dated list of previous roles, today's text.
10. **Footer.** Today's "looking for…" line and contact links.

All factual claims and numbers come from the current site or the YAD journal; no new claims.

### Technology names *(builder-check call)*

The stack lines go, but the names stay: each tool is named where it does something in the story text (for example "transcoded with FFmpeg into encrypted HLS") or as a label in its diagram. Scale facts such as "5 GCP instances, edge servers, 40+ containers" become a sentence in the deploys story. No tool from today's page is dropped.

## Other pages

- **Default layout**: top bar becomes name (home link) left, "Work" and "Writing" right; serif, not mono. "Work" goes to the homepage work section (`/#work`), "Writing" to `/blog/`. The Everlast case study keeps its URL and is linked from the media and deploy stories. *(Builder-check call.)* Footer unchanged in content.
- **Posts**: paper look; title in h1 size; series name above it in graphite italic (not mono); date and reading time below in graphite. "In this series" box becomes a plain list under a normal h2. Code blocks keep syntax colours, re-tuned to the palette. Tables use `rule` lines and normal-case headers.
- **Mermaid**: initialise with `theme: "base"` and `themeVariables` from the palette (paper background, ink text, rule lines, ink blue for primary), in both light and dark, and `fontFamily: "Newsreader"`.
- **PNG diagrams** (`_includes/diagram.html`): unchanged markup; style the frame with `rule` and no rounded heavy border.
- **Blog index**: list of posts grouped the same way as the homepage Writing section (series first, then standalone posts if any), with descriptions.
- **Everlast case study**: same layout as posts; no content changes.

## Constraints

- GitHub Pages' built-in Jekyll: no custom plugins; Liquid only.
- All links through `relative_url` (baseurl `/theaveasso`).
- Fonts from Google Fonts with `display=swap`; the page must remain readable before they load.
- Responsive down to 360px wide; visible keyboard focus on every link and button; respects `prefers-reduced-motion` (there is no motion planned).
- SVG diagrams inline, with `role="img"` and an `aria-label` describing what they show; text in them uses the site font and palette variables (so they follow dark mode).

## Approaches considered

| Approach | Trade-off | Picked? |
|---|---|---|
| 1. Whole site in one style, inside Jekyll | Biggest change; the site becomes one consistent thing | **Yes** |
| 2. Homepage only | Faster, but posts would look like a different site, which is the drift being fixed | No |
| 3. Move to Astro or Hugo | A migration with no visible gain for this design | No |

## Left to the builder

- Exact spacing values, the precise type scale steps around the numbers above, and breakpoints within the stated ranges.
- The drawing details of the three SVG diagrams, within the shapes described.
- How the margin column is implemented (CSS grid on each section, or floats), as long as notes align with their paragraph and collapse as described.
- Liquid details for grouping series and stripping the series prefix.
- Light copy-editing of the homepage stories to fit the new layout, without changing facts or numbers.
