#!/usr/bin/env python3
"""Scaffold Markdown journal posts and sync `posts/` into `data/posts.json` and `feed.xml`.

Uses only the Python standard library to keep the portfolio zero-dependency.
"""

from __future__ import annotations

import argparse
from datetime import date, datetime, timezone
import email.utils
import json
from pathlib import Path
import re
import sys
import urllib.parse
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape

ROOT_DIR = Path(__file__).resolve().parent.parent
POSTS_DIR = ROOT_DIR / "posts"
DATA_PATH = ROOT_DIR / "data" / "posts.json"
FEED_PATH = ROOT_DIR / "feed.xml"

STARTER_BODY = "Write your story here."
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
FRONTMATTER_RE = re.compile(r"^---\n(?:(.*?)\n)?---\n?", re.DOTALL)
SAFE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")
BLOCK_START_RE = re.compile(r"^(?:```|#{1,6}\s|-{3,}$|\*{3,}$|>|[-*]\s+|\d+\.\s+|!\[[^\]]*\]\([^)]+\)$)")

DEFAULT_CHANNEL = {
    "title": "しゃしん (shashin) by alex",
    "site_url": "https://example.com/",
    "description": "Photography journal and updates.",
    "language": "en-us",
}


def slugify(title: str, fallback_date: str) -> str:
    """Convert a post title into a URL-safe lowercase slug."""
    slug = re.sub(r"[^a-z0-9]+", "-", title.casefold()).strip("-")
    return slug or f"post-{fallback_date}"


def _strip_outer_quotes(raw_value: str) -> str:
    value = raw_value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        inner = value[1:-1]
        if value[0] == '"':
            inner = inner.replace('\\"', '"').replace("\\\\", "\\")
        else:
            inner = inner.replace("''", "'")
        return inner.strip()
    return value


def _format_yaml_value(value: str) -> str:
    needs_quotes = (
        not value
        or value != value.strip()
        or ": " in value
        or value.startswith(("#", "-", "*", "'", '"', "[", "{", "&", "!", "|", ">", "%", "@"))
        or " #" in value
    )
    return f'"{escaped}"' if needs_quotes else value


def _is_truthy_yaml(value: str) -> bool:
    return value.strip().lower() in {"true", "yes", "1", "on"}


def parse_markdown_post(post_path: Path) -> tuple[dict[str, str], str]:
    """Read a Markdown post and return `(frontmatter_dict, body_text)`."""
    raw_text = post_path.read_text(encoding="utf-8").replace("\r\n", "\n")
    frontmatter: dict[str, str] = {}
    body = raw_text

    match = FRONTMATTER_RE.match(raw_text)
    if match:
        raw_header = match.group(1) or ""
        body = raw_text[match.end() :]
        for line in raw_header.splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or ":" not in stripped:
                continue
            key, val = stripped.split(":", 1)
            frontmatter[key.strip().lower()] = _strip_outer_quotes(val)

    return frontmatter, body


def _strip_inline_markdown(text: str) -> str:
    cleaned = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
    cleaned = re.sub(r"\*\*([^*]+)\*\*", r"\1", cleaned)
    cleaned = re.sub(r"\*([^*]+)\*", r"\1", cleaned)
    cleaned = re.sub(r"`([^`]+)`", r"\1", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip()


def extract_summary_from_body(body: str, max_len: int = 200) -> str:
    """Extract a clean plain-text summary from the first prose paragraph."""
    lines = body.splitlines()
    paragraph_lines: list[str] = []
    in_code_fence = False

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("```"):
            if paragraph_lines:
                break
            in_code_fence = not in_code_fence
            continue
        if in_code_fence:
            continue
        if not stripped:
            if paragraph_lines:
                break
            continue
        if BLOCK_START_RE.match(stripped):
            if paragraph_lines:
                break
            continue
        paragraph_lines.append(stripped)

    summary = _strip_inline_markdown(" ".join(paragraph_lines))
    if len(summary) <= max_len:
        return summary

    clipped = summary[: max_len - 1].rsplit(" ", 1)[0].rstrip(" ,;:-")
    return f"{clipped or summary[: max_len - 1]}…"


def extract_heading_title(body: str) -> str | None:
    """Return the first Markdown heading in `body`, if any."""
    for line in body.splitlines():
        match = re.match(r"^#{1,6}\s+(.+)$", line.strip())
        if match:
            return match.group(1).strip()
    return None


def _is_valid_iso_date(value: str) -> bool:
    if not ISO_DATE_RE.match(value):
        return False
    try:
        datetime.strptime(value, "%Y-%m-%d")
        return True
    except ValueError:
        return False


def format_rss_date(iso_date: str) -> str:
    """Format `YYYY-MM-DD` as an RFC 2822 GMT timestamp matching `feed.xml`."""
    try:
        parsed = datetime.strptime(iso_date, "%Y-%m-%d")
        dt = datetime(parsed.year, parsed.month, parsed.day, 8, 0, tzinfo=timezone.utc)
    except ValueError:
        dt = datetime.now(timezone.utc)
    return email.utils.format_datetime(dt, usegmt=True)


def _normalize_site_url(url: str) -> str:
    cleaned = url.strip() or DEFAULT_CHANNEL["site_url"]
    return cleaned if cleaned.endswith("/") else f"{cleaned}/"


def read_feed_channel_meta(site_url_override: str | None) -> dict[str, str]:
    """Preserve channel metadata from `feed.xml` if present, applying any override."""
    meta = dict(DEFAULT_CHANNEL)
    if FEED_PATH.exists():
        try:
            tree = ET.parse(FEED_PATH)
            channel = tree.getroot().find("channel")
            if channel is not None:
                for xml_tag, meta_key in (
                    ("title", "title"),
                    ("link", "site_url"),
                    ("description", "description"),
                    ("language", "language"),
                ):
                    text = (channel.findtext(xml_tag) or "").strip()
                    if text:
                        meta[meta_key] = text
        except ET.ParseError as err:
            print(f"  warning: could not parse existing {FEED_PATH.name} ({err}); using defaults.", file=sys.stderr)

    if site_url_override:
        meta["site_url"] = site_url_override
    meta["site_url"] = _normalize_site_url(meta["site_url"])
    return meta


def write_feed_xml(posts: list[dict[str, object]], channel: dict[str, str]) -> None:
    """Write an RSS 2.0 `feed.xml` for all synced posts."""
    site_url = channel["site_url"]
    last_build = format_rss_date(str(posts[0]["date"])) if posts else email.utils.format_datetime(
        datetime.now(timezone.utc), usegmt=True
    )

    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
        "  <channel>",
        f"    <title>{escape(channel['title'])}</title>",
        f"    <link>{escape(site_url)}</link>",
        f'    <atom:link href="{escape(site_url + "feed.xml", {"\"": "&quot;"})}" rel="self" type="application/rss+xml" />',
        f"    <description>{escape(channel['description'])}</description>",
        f"    <language>{escape(channel['language'])}</language>",
        f"    <lastBuildDate>{escape(last_build)}</lastBuildDate>",
    ]

    for post in posts:
        slug_q = urllib.parse.quote(str(post["slug"]), safe="")
        item_url = f"{site_url}blog.html?post={slug_q}"
        lines.extend(
            [
                "    <item>",
                f"      <title>{escape(str(post['title']))}</title>",
                f"      <link>{escape(item_url)}</link>",
                f'      <guid isPermaLink="true">{escape(item_url)}</guid>',
                f"      <pubDate>{escape(format_rss_date(str(post['date'])))}</pubDate>",
                f"      <description>{escape(str(post.get('summary') or ''))}</description>",
                "    </item>",
            ]
        )

    lines.extend(["  </channel>", "</rss>", ""])
    FEED_PATH.write_text("\n".join(lines), encoding="utf-8")


def _order_post_keys(entry: dict[str, object]) -> dict[str, object]:
    preferred_order = ("slug", "title", "date", "summary", "file")
    ordered: dict[str, object] = {}
    for key in preferred_order:
        if key in entry:
            ordered[key] = entry[key]
    for key, value in entry.items():
        if key not in ordered:
            ordered[key] = value
    return ordered


def create_post(
    *,
    title: str,
    slug: str | None,
    post_date: str,
    summary: str | None,
    draft: bool = False,
) -> Path:
    """Create a new starter Markdown post in `posts/` without overwriting existing files."""
    clean_title = title.strip()
    if not clean_title:
        print("Error: post title cannot be empty.", file=sys.stderr)
        sys.exit(1)

    if not _is_valid_iso_date(post_date):
        print(f"Error: invalid --date '{post_date}'. Expected YYYY-MM-DD.", file=sys.stderr)
        sys.exit(1)

    final_slug = slug.strip().lower() if slug else slugify(clean_title, post_date)
    if not SAFE_SLUG_RE.match(final_slug):
        print(
            f"Error: invalid slug '{final_slug}'. Use lowercase letters, digits, '-' or '_'.",
            file=sys.stderr,
        )
        sys.exit(1)

    POSTS_DIR.mkdir(parents=True, exist_ok=True)
    target_path = POSTS_DIR / f"{final_slug}.md"
    if target_path.exists():
        print(f"Error: {target_path.relative_to(ROOT_DIR)} already exists; refusing to overwrite.", file=sys.stderr)
        sys.exit(1)

    header_lines = [
        "---",
        f"title: {_format_yaml_value(clean_title)}",
        f"date: {post_date}",
    ]
    if summary and summary.strip():
        header_lines.append(f"summary: {_format_yaml_value(summary.strip())}")
    if draft:
        header_lines.append("draft: true")
    header_lines.append("---")

    content = "\n".join(header_lines) + f"\n\n{STARTER_BODY}\n"
    target_path.write_text(content, encoding="utf-8")
    print(f"Created {target_path.relative_to(ROOT_DIR)}")
    return target_path


def sync_posts(*, site_url: str | None = None, refresh_summaries: bool = False) -> None:
    """Sync all `posts/*.md` files into `data/posts.json` and regenerate `feed.xml`."""
    existing_by_slug: dict[str, dict[str, object]] = {}
    if DATA_PATH.exists():
        raw_posts = json.loads(DATA_PATH.read_text(encoding="utf-8"))
        for raw in raw_posts:
            if isinstance(raw, dict) and raw.get("slug"):
                existing_by_slug[str(raw["slug"])] = dict(raw)

    md_files = sorted(p for p in POSTS_DIR.glob("*.md") if p.is_file() and not p.name.startswith("."))

    output: list[dict[str, object]] = []
    drafts: list[str] = []
    for md_path in md_files:
        slug = md_path.stem
        existing = existing_by_slug.get(slug, {})
        frontmatter, body = parse_markdown_post(md_path)
        if _is_truthy_yaml(frontmatter.get("draft", "")):
            drafts.append(slug)
            continue

        fm_title = frontmatter.get("title", "").strip()
        title = fm_title or str(existing.get("title") or "").strip() or extract_heading_title(body) or slug.replace("-", " ").title()

        fm_date = frontmatter.get("date", "").strip()
        if fm_date and not _is_valid_iso_date(fm_date):
            print(f"  warning: {md_path.name} has non-ISO date '{fm_date}' (expected YYYY-MM-DD).", file=sys.stderr)
        post_date = fm_date or str(existing.get("date") or "").strip()
        if not post_date:
            post_date = datetime.fromtimestamp(md_path.stat().st_mtime).strftime("%Y-%m-%d")

        fm_summary = frontmatter.get("summary", "").strip()
        existing_summary = str(existing.get("summary") or "").strip()
        if fm_summary:
            summary = fm_summary
        elif not refresh_summaries and existing_summary and existing_summary != STARTER_BODY:
            summary = existing_summary
        else:
            summary = extract_summary_from_body(body)

        entry = dict(existing)
        entry["slug"] = slug
        entry["title"] = title
        entry["date"] = post_date
        entry["summary"] = summary
        entry["file"] = f"posts/{md_path.name}"
        entry.pop("cover", None)

        output.append(_order_post_keys(entry))

    output.sort(key=lambda item: (str(item["date"]), str(item["slug"])), reverse=True)
    published_slugs = {str(item["slug"]) for item in output}
    added = [slug for slug in sorted(published_slugs) if slug not in existing_by_slug]
    removed = [slug for slug in sorted(existing_by_slug) if slug not in published_slugs]

    DATA_PATH.parent.mkdir(parents=True, exist_ok=True)
    DATA_PATH.write_text(json.dumps(output, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    channel = read_feed_channel_meta(site_url)
    write_feed_xml(output, channel)

    print(
        f"Synced {len(output)} posts -> {DATA_PATH.relative_to(ROOT_DIR)} & {FEED_PATH.relative_to(ROOT_DIR)} "
        f"(added: {len(added)}, removed: {len(removed)}, drafts: {len(drafts)})"
    )


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Scaffold Markdown posts and sync posts/ into data/posts.json and feed.xml."
    )
    parser.add_argument(
        "--new",
        "-n",
        metavar="TITLE",
        help="Create a new Markdown post in posts/ with the given title and sync.",
    )
    parser.add_argument("--slug", help="Custom filename/URL slug to use with --new.")
    parser.add_argument(
        "--date",
        default=date.today().isoformat(),
        help="Publication date (YYYY-MM-DD) for --new (defaults to today).",
    )
    parser.add_argument("--summary", help="Optional short summary for --new.")
    parser.add_argument(
        "--draft",
        action="store_true",
        help="Mark a --new post as draft: true so sync skips it until ready.",
    )
    parser.add_argument("--site-url", help="Base URL for links generated in feed.xml.")
    parser.add_argument(
        "--refresh-summaries",
        action="store_true",
        help="Regenerate summaries from Markdown bodies for posts without a frontmatter summary.",
    )
    args = parser.parse_args()

    if args.new is not None:
        create_post(
            title=args.new,
            slug=args.slug,
            post_date=args.date,
            summary=args.summary,
            draft=args.draft,
        )

    sync_posts(site_url=args.site_url, refresh_summaries=args.refresh_summaries)


if __name__ == "__main__":
    main()
