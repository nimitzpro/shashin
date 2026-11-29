# しゃしん (shashin) by alex

A zero-build photography portfolio and Markdown journal written with modern HTML5, CSS, and native ES Modules (`<script type="module">`)—no `npm` and no build step.

## Local Preview

ES modules and `fetch()` require an HTTP server (opening `index.html` over `file://` will hit CORS restrictions). From this directory, run:

```sh
python3 -m http.server 8000
```

Then open <http://localhost:8000>.

## Adding a Photograph

1. Export a web-sized JPEG (sRGB, ~1200–2400px on the long edge) into `photos/`.
2. Run the zero-dependency sync script to add new photos to `data/photos.json` (ordered newest-first by EXIF date) and turn embedded GPS tags into place names:
   ```sh
   python3 scripts/update_photos.py
   ```
   *(Pass `--no-geocode` to skip network lookups, or `--refresh-locations` to re-query place names.)*
3. Edit `data/photos.json` whenever you want to add or customize `title`, `desc`, `location`, `tags`, or optional `"silver"` / `"gold"` stars (the gallery sorts highest-rated first by default):
   ```json
   [
     "DSCF4926.jpeg",
     { "file": "DSCF4905.jpeg", "title": "Night Bridge", "tags": ["Night", "UCC"], "star": "gold" }
   ]
   ```
4. Camera, lens, focal length, aperture, shutter speed, ISO, and capture date/time are read automatically in the browser from each JPEG's EXIF header (`js/exif.js`).

## Adding a Journal Post

1. Scaffold a new Markdown post in `posts/` and immediately sync `data/posts.json` and `feed.xml`:
   ```sh
   python3 scripts/update_posts.py --new "Post Title"
   ```
   *(Shorthand `-n`; optional flags: `--date YYYY-MM-DD`, `--summary "..."`, `--slug custom-slug`.)*
2. Edit the generated `posts/<slug>.md` file. Posts use YAML frontmatter:
   ```md
   ---
   title: Post Title
   date: 2026-11-29
   ---

   Your opening paragraph is used as the post summary unless `summary:` is set in frontmatter.

   ![Optional caption](photos/DSCF4926.jpeg)
   ```
   *(Standalone images on their own line automatically render as lazy-loaded `<figure>` blocks with `<figcaption>` from the image title or alt text.)*
3. Sync any frontmatter edits or manually added/removed `posts/*.md` files:
   ```sh
   python3 scripts/update_posts.py
   ```
   *(Pass `--refresh-summaries` to regenerate summaries from the first prose paragraph when `summary:` is omitted in frontmatter, or `--site-url https://yourdomain.com/` once to replace `https://example.com/` in `feed.xml`—subsequent runs preserve your domain.)*

## Third-Party Libraries

The Markdown journal bundles pinned, unmodified ES modules downloaded directly from GitHub under `js/vendor/`:

- **[marked](https://github.com/markedjs/marked) (`v8.0.1`, MIT)**: [js/vendor/marked.esm.js](js/vendor/marked.esm.js) from <https://raw.githubusercontent.com/markedjs/marked/v8.0.1/lib/marked.esm.js>
- **[DOMPurify](https://github.com/cure53/DOMPurify) (`v3.5.0`, Apache-2.0 / MPL-2.0)**: [js/vendor/purify.es.mjs](js/vendor/purify.es.mjs) from <https://raw.githubusercontent.com/cure53/DOMPurify/3.5.0/dist/purify.es.mjs> (lazy-loaded only as a fallback when `Element.prototype.setHTML` is unavailable)

## Deployment

Push the directory directly to any static host—GitHub Pages, Cloudflare Pages, Netlify, or an S3/R2 bucket. No build command is needed.
