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

5. Link to another post with `{{ '/blog/short-title/' | relative_url }}`.
6. Push to `main`. GitHub Pages rebuilds the site in a minute or two.

Preview locally with `jekyll serve` and open http://localhost:4000/theaveasso/.
