---
layout: post
title: "Building a RAG study assistant: parsing a PDF and a Markdown repo"
description: "Part 2: turning a 500-page PDF book and the system-design-primer repo into clean text sections. Two parsers, one cleaner, and the bug that doubled my data without any error."
series: "Building a RAG study assistant"
part: 2
reading: 6
---

**The result first:**

- **One command, two kinds of source.** `horag parse` turns a PDF book or a folder of Markdown into **sections**: clean text plus where it came from (source, license, page, heading path), saved one per line as JSONL.
- **The RAG book:** 524 sections, one per page, each with its chapter path from the table of contents.
- **system-design-primer:** 357 sections, one per heading.
- **Both parse in under a second.**
- **The biggest problem wasn't in the parser.** A wrong exclude pattern let in translated copies of every file, and nothing failed.

The code is on [GitHub](https://github.com/theaveasso/HO-RAG). Part 1 explains [why I'm building this]({{ '/blog/why-im-building-horag/' | relative_url }}).

## What the book says

Chapter 2 of *Hands-On RAG for Production* starts before any AI: you have to get text out of your documents first.

- **Every format is its own problem.** A PDF stores letters at positions on a page, not paragraphs. Markdown is plain text but full of markup. Scanned PDFs have no text at all and need OCR.
- **Keep the metadata.** Where a passage came from (file, page, heading) is what lets the answer cite it later. Throw it away here and you can't get it back.
- **Headings are natural boundaries.** A section under one heading is usually about one thing, which is what you want a chunk to be.

## Every section knows where it came from

Both parsers produce the same record:

```python
@dataclass(slots=True, kw_only=True, frozen=True)
class Section:
    source: Source            # name, url, license, attribution
    text: str
    heading: str = ""         # "2. The Base RAG Stack > Document Parsing"
    page: int | None = None   # PDFs only
    path: str = ""            # file inside a repo, e.g. "solutions/mint/README.md"
```

The license and attribution travel with every section, so every answer can credit its source, all the way to the screen.

## One cleaner for both

Before a section is saved, its text goes through `clean_text`. Each rule fixes something I'd otherwise find later in a search result:

- **Windows line endings** (`\r\n`) become `\n`.
- **Invisible characters** are removed: null bytes, soft hyphens, zero-width spaces. They look like nothing but make two equal words different.
- **Unicode is normalized**, so `é` typed as one character and `é` typed as `e` plus an accent become the same text.
- **Trailing spaces and runs of blank lines** are trimmed.
- **Indentation is kept.** Code in Python or YAML means something different without it.

## The PDF: one section per page

PyMuPDF reads the page text and the book's table of contents, a list of `[level, title, page]` rows. Walking the pages in order, every row that starts on or before the current page updates the heading path. A level-2 heading replaces everything at level 2 and below:

```python
current_headings = current_headings[: level - 1] + [title]
```

So page 69 becomes `2. The Base RAG Stack > Document Parsing > Extracting Text from Various File Formats`. Pages with no text (images, blank pages) are skipped.

## Markdown: a `#` is not always a heading

In Markdown, `## Caching` is a heading. But this is not:

````markdown
```bash
# install the dependencies
pip install redis
```
````

That's a comment inside a code block. A parser that splits on every line starting with `#` cuts this code block in half and invents a heading called "install the dependencies". So the parser tracks whether it's inside a code block, and inside one, nothing is a heading.

Two details make it harder than it looks:

- **A code block closes only with its own marker.** Docs that show Markdown examples wrap them in four backticks so they can contain three. If any ```` ``` ```` toggled the block, the inner one would close it early.
- **Files saved on Windows** start with an invisible byte-order mark and use `\r\n`. Without care, the first heading in the file is `﻿# Title` and isn't recognized. Reading with `encoding="utf-8-sig"` drops the mark.

Each of these has a test, because each one fails silently: you get sections, just wrong ones.

## The bug that doubled my data

The primer repo includes translations: `README-ja.md`, `README-zh-Hans.md`, and so on. I don't want them, so I parsed with `--exclude "README-*.md"`. The command finished, printed a section count, no errors.

{% include note.html number="578 → 357" text="sections after fixing one exclude pattern" %}
Looking at the sections, about 20,000 of the characters were Chinese. The pattern is matched against the file's path inside the repo, and the translated solutions live in subfolders: `solutions/system_design/mint/README-zh-Hans.md`. That path doesn't start with `README-`, so it didn't match. Every solution was in the data twice.

The fix was one character, `*README-*.md`. I also dropped `TRANSLATIONS.md`, `CONTRIBUTING.md` and the `.github` folder, which are about the project, not about system design.

The lesson: **a count is not a check.** The only way I found this was by reading random sections.

## What I found by reading the output

I printed 10 random sections from each source and some counts. The two sources fail in opposite ways.

**The primer has good structure but noisy markup:**

- **HTML image blocks** at the top of many sections: `<p align="center"><img src="images/...">`.
- **Sections that are only links**, like "Source(s) and further reading", and the same "Refer to the security section" line in every solution. They look related to many questions and answer none.
- **Very uneven sizes:** half the sections are under 316 characters, 80 are under 80, and 10 are over 4,000.

**The book has clean words but lost its structure:**

- **The Index is 46 pages of keywords.** It will match many searches and explain nothing.
- **Tables come out one cell per line.** Table 9-2 is a column of fragments: `Standard`, `RAG (vector`, `search)`, …
- **Code samples break at the printed line ends**, and paragraphs are cut where the page ends.

None of this is fixed yet. These are the inputs to the next step: one chunking method probably won't suit both sources.

## Next

Chunking and embedding. How big should a chunk be, what to do with tables and link lists, and storing the vectors in LanceDB so I can finally search them.
