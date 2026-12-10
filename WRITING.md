# Writing a new blog post

1. Add a file to `_posts/` named `YYYY-MM-DD-short-title.md`.
2. Start it with this header:

   ```yaml
   ---
   layout: post
   title: "Your title"
   description: "One or two sentences for the blog list and search results."
   series: "Scaling a web app, step by step"   # optional
   part: 5                                     # optional, order inside the series
   reading: 6                                  # optional, minutes
   ---
   ```

3. Write the body in Markdown. Code blocks with a language (```ts, ```sql) get highlighted.
4. To add a diagram, put `name.png` and `name-dark.png` in `assets/diagrams/`, then write:

   ```liquid
   {% include diagram.html name="name" alt="What the diagram shows, in one sentence" caption="Optional caption" %}
   ```

5. To put a number in the margin next to a paragraph, write this **just before** that paragraph:

   ```liquid
   {% include note.html number="205 ms" text="from killing the leader to a new leader" %}
   ```

   On wide screens it sits in the margin beside the paragraph; on phones it shows just above it. Use it for the one number that proves the paragraph, not for decoration.

6. Link to another post with `{{ '/blog/short-title/' | relative_url }}`.
7. Push to `main`. GitHub Pages rebuilds the site in a minute or two.

Preview locally with `jekyll serve` and open http://localhost:4000/theaveasso/.
