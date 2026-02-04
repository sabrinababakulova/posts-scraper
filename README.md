# LinkedIn Top Content Scraper

This project uses Bun + Puppeteer to scrape public posts from LinkedIn’s **Top Content** pages. It:

- Starts at `https://www.linkedin.com/top-content/`
- Clicks each **Editor’s Picks** topic
- Scrapes all visible posts on that topic (with infinite scroll)
- Visits each **More in [category]** link and scrapes those posts
- Normalizes the data and writes a sorted JSON file

The final output is `posts.json`, sorted from most likes to least likes (ties by comments, then scrape order).

## What Gets Collected

Each post includes:

- `author`
- `text` (post body/commentary)
- `hashtags`
- `likes`
- `comments`
- `post_url`
- `topic` and `topic_group`
- `raw_html_snippet` (first 2000 chars of the card HTML)
- `scraped_at`

## Requirements

- [Bun](https://bun.sh/) installed

## Install & Run

```bash
bun install
bun run scrape
```

This will create `posts.json` in the project root.

## Notes

- The scraper does not log in and only collects public data.
- LinkedIn UI/DOM can change at any time, which may require selector updates.
