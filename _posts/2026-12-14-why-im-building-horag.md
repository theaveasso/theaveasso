---
layout: post
title: "Building a RAG study assistant: why I'm building HOrag"
description: "I'm reading Hands-On RAG for Production and building a local study assistant for backend engineering alongside it. Part 1: what it will do, why I write the core myself instead of using LangChain, and how I'll know if it works."
series: "Building a RAG study assistant"
part: 1
reading: 5
---

I'm reading *Hands-On RAG for Production* (O'Reilly) and building a project alongside it: **HOrag**, a study assistant for people learning backend engineering. Each part of this series covers one milestone: what the book says, what I built, and what didn't work. The code is on [GitHub](https://github.com/theaveasso/HO-RAG).

## What it will do

RAG (retrieval-augmented generation) means: before a language model answers, find the passages that are relevant to the question and put them in the prompt. The model answers from those passages, not from memory, and can point to them.

HOrag runs on the learner's own machine and has three features, built in this order:

- **Ask.** Ask a backend or system design question, get an answer with **citations** to the exact passages it came from.
- **Practice.** The tool sets a problem, gives hints that get stronger without giving the answer away, and reviews your solution: approach, complexity, bugs, trade-offs.
- **Explore.** Browse system design concepts and how they connect: load balancer → consistent hashing → sharding → replication.

It uses the learner's own API key (OpenAI, Anthropic, Gemini, …) or a free local model through Ollama. Nothing is hosted by me.

## Why another "chat with your docs"?

Most RAG demos look the same: upload a PDF, get a chat box, and the answers look plausible. You can't tell whether they're right. That's the failure I want to avoid, so the project has three rules:

- **Every answer shows its sources.** If a citation doesn't support the sentence it's attached to, that's a bug.
- **Quality is measured, not eyeballed.** Right after the first working version of Ask, I build an evaluation set of about 50 questions, including some the sources *can't* answer, and score retrieval and answers on every change. Every later improvement (hybrid search, reranking) has to show up in that score table or it doesn't count.
- **It doesn't ship other people's content.** The repo ships a *list* of sources with their licenses; the learner's machine downloads them. The main corpus is [system-design-primer](https://github.com/donnemartin/system-design-primer) (CC BY 4.0), so anyone can reproduce my results.

## Why I write the core myself

The fast way to build this is LangChain or LlamaIndex: a working demo in an afternoon. I'm not doing that, for two reasons:

- **The decisions are the interesting part.** How big is a chunk? Do headings stay attached to text? Why did retrieval miss this passage? A framework makes those choices for you, and when an answer is wrong you're debugging someone else's defaults.
- **I want to be able to explain every line.** This is my first RAG project. If I can't say why a chunk boundary is where it is, I haven't learned it.

So I split the work with my AI coding agent:

| I write (the core) | The agent writes (the surroundings) |
|---|---|
| Parsing, chunking, embedding, retrieval | Project layout, CLI, configuration |
| Hybrid search and reranking | Downloading sources, file handling |
| Prompt assembly and citations | UI plumbing |
| Evaluation metrics, hint and review prompts | Test fixtures |

For each core piece, the agent writes only the function signature, a docstring pointing to the book pages, and the **tests** the function must pass. The body is `raise NotImplementedError`, and I write it until the tests go green. Then the agent reviews my code and points to the problem and the book section; it doesn't paste the fix.

A few small libraries do the parts that aren't the point of the exercise: PyMuPDF for reading PDFs, sentence-transformers for local embeddings, LanceDB as an on-disk vector store, LiteLLM as one interface over every model provider.

## The plan

Each milestone maps to a chapter and ends in something that runs:

| # | Milestone | Done when |
|---|---|---|
| M0 | Parse a PDF and a Markdown repo into clean sections | Output inspected, junk handled |
| M1 | Chunk, embed, store in LanceDB | Nearest chunks for a query |
| M2 | Ask v1 on the command line | A cited answer |
| M3 | Evaluation set and metrics | One command prints a score table |
| M4 | Hybrid search and reranking | A table of variants vs scores |
| M5 | Source list, onboarding, your own sources | Fresh machine → working Ask |
| M6 | Local web UI | Click a citation, see the passage |
| M7 | Practice: problems, hints, reviews | Solve a problem with hints |
| M8 | Explore: concept graph | Browse a concept and its neighbours |

Evaluation (M3) comes earlier than in the book on purpose: I'd rather measure from the second milestone on than add a score table at the end and guess what helped.

## Where it stands

M0 is almost done. `horag parse` turns the RAG book's PDF and a Markdown repo into sections with their source, page and heading path. Even this "boring" step had traps: a `# comment` inside a bash code block looks exactly like a Markdown heading, and a file saved on Windows starts with an invisible byte-order mark. Both are covered by tests now.

## Next

Part 2: document parsing. What the book says about turning PDFs and Markdown into clean text, what I found when I parsed the real sources, and what I'll fix before chunking.
