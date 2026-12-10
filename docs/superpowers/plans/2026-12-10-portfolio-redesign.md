# Portfolio redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild the whole site in the approved "technical paper" look: one stylesheet, margin notes, story-shaped SVG diagrams, and a restructured homepage.

**Architecture:** Jekyll on GitHub Pages (legacy build from `main`). `assets/site.css` becomes the only stylesheet; `index.html` moves onto the `default` layout; a `note.html` include provides margin notes; Liquid generates the writing lists from `site.posts`.

**Tech Stack:** Jekyll (GitHub Pages whitelist only), Liquid, HTML, CSS, inline SVG, Google Fonts (Newsreader, JetBrains Mono), Mermaid 11 (already loaded by `post.html`).

**Spec:** `docs/superpowers/specs/2026-12-10-portfolio-redesign-design.md`

## Global Constraints

- No Jekyll plugins; Liquid only. Every internal link through `relative_url` (baseurl `/theaveasso`).
- No URL changes. Existing post Markdown is not edited.
- Palette, type and anti-goals exactly as in the spec. No mono outside code; no all-caps labels; no cards, chips, shadows or gradients.
- Dark mode via `prefers-color-scheme`. Responsive to 360px. Visible focus.
- No new factual claims; numbers only from the current site or the YAD journal.

## Review Focus

1. **A Liquid error breaks the whole Pages build** (the old site stays up, but nothing updates): after push, check `gh api repos/theaveasso/theaveasso/pages/builds/latest` reports `built`.
2. **Margin notes on narrow screens:** at 375px a note must sit under its paragraph, not overlap text or overflow sideways.
3. **Dark mode diagrams:** SVG text and lines must use CSS variables, or they vanish on the dark background.
4. **Existing posts:** Mermaid diagrams, PNG diagrams, tables, code blocks and the series list still render in Parts 1–4 of both series.
5. **Homepage copy button and email** still work after moving to the layout.

---

### Task 1: Shared stylesheet, layouts and includes

**Files:**
- Rewrite: `assets/site.css`
- Modify: `_layouts/default.html` (fonts, top bar "Work" → `/#work`, "Writing" → `/blog/`), `_layouts/post.html` (series line, Mermaid `theme: "base"` + palette variables, Newsreader)
- Create: `_includes/note.html` (params `number`, `text`)
- Modify: `blog/index.html` (group by series, sorted by part; descriptions)
- Modify: `WRITING.md` (document the note include)

- [ ] **Step 1:** write the CSS tokens (light + dark) and base type from the spec; `.page` grid with text column ≈ 640px + margin column ≈ 180px at ≥1000px; `.note` placed in the margin column aligned with the preceding paragraph, inline block below 1000px.
- [ ] **Step 2:** update layouts and includes as listed.
- [ ] **Step 3: Verify** by reading every page's HTML for leftover classes (`where`, `stack`, `pipe`, `tag`) and checking each still has a style or was removed.

### Task 2: Homepage

**Files:**
- Rewrite: `index.html` (front matter `layout: default`, no inline `<style>`)

- [ ] **Step 1:** header, YAD section (own h2, personal project, notes 205 ms and 3,000+, static three-node SVG), Everlast h2 with role and dates, h3 stories: media centre (journey-of-a-file SVG, note ~6,000), deploys (traffic timeline SVG, note 1,300+, scale sentence), uploads, warehouse (note 62M+). Every tool name from today's page appears in text or a diagram label.
- [ ] **Step 2:** C++ and graphics list; Writing generated with Liquid (series name once, part titles with the series prefix removed); How I work; Earlier; footer; copy-email script.
- [ ] **Step 3: Verify** every number and tool name against the old `index.html` (git show HEAD:index.html).

### Task 3: Publish and check

- [ ] **Step 1: Commit** `Redesign: technical-paper look across the site` and push to `main`.
- [ ] **Step 2:** `gh api repos/theaveasso/theaveasso/pages/builds/latest --jq .status,.error.message` → `built`, no error.
- [ ] **Step 3:** open the live homepage, one post with Mermaid, the blog index and the case study at desktop and 375px width, light and dark; fix anything in Review Focus and push again.
