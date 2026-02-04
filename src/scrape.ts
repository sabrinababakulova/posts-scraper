import puppeteer, { Browser, Page } from "puppeteer";
import { writeFile } from "node:fs/promises";

const START_URL = "https://www.linkedin.com/top-content/";
const OUTPUT_FILE = "posts.json";
const MAX_SCROLL_ROUNDS = 25;
const SCROLL_PAUSE_MS = 1200;
const NO_GROWTH_LIMIT = 3;

type TopicQueueItem = {
  url: string;
  topicGroup: string;
};

type PostRecord = {
  id: string;
  topic: string;
  topic_group: string;
  scrape_index: number;
  author: string;
  text: string;
  hashtags: string[];
  likes: number;
  comments: number;
  post_url: string;
  scraped_at: string;
  // raw_html_snippet: string;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const normalizeNumber = (value: string): number => {
  const cleaned = value.replace(/,/g, "").trim();
  if (!cleaned) return 0;
  const match = cleaned.match(/^([\d.]+)\s*([KMB])?$/i);
  if (!match) {
    const digits = cleaned.match(/\d+/g);
    return digits ? Number(digits.join("")) : 0;
  }
  const num = Number(match[1]);
  const unit = match[2]?.toUpperCase();
  if (!unit) return Math.round(num);
  if (unit === "K") return Math.round(num * 1_000);
  if (unit === "M") return Math.round(num * 1_000_000);
  if (unit === "B") return Math.round(num * 1_000_000_000);
  return Math.round(num);
};

const extractHashtags = (text: string): string[] => {
  const tags = text.match(/#\w+/g) || [];
  return Array.from(new Set(tags));
};

const sanitizeText = (text: string): string =>
  text.replace(/\s+/g, " ").replace(/\u200b/g, "").trim();

const dedupe = <T,>(items: T[], keyFn: (item: T) => string): T[] => {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
};

const waitForDomStable = async (page: Page) => {
  await page.waitForLoadState?.("domcontentloaded").catch(() => { });
  await page.waitForNetworkIdle?.({ idleTime: 800, timeout: 15_000 }).catch(() => { });
  await sleep(800);
};

const scrollToLoadAll = async (page: Page) => {
  let previousCount = 0;
  let noGrowthRounds = 0;

  for (let round = 0; round < MAX_SCROLL_ROUNDS; round += 1) {
    const currentCount = await page.evaluate(() => {
      const cards = Array.from(
        document.querySelectorAll("article, div[data-urn], div.feed-shared-update-v2")
      ).filter((el) => {
        const link = el.querySelector('a[href*="/posts/"], a[href*="/feed/update/"]');
        return Boolean(link);
      });
      return cards.length;
    });

    if (currentCount <= previousCount) {
      noGrowthRounds += 1;
    } else {
      noGrowthRounds = 0;
      previousCount = currentCount;
    }

    if (noGrowthRounds >= NO_GROWTH_LIMIT) break;

    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await sleep(SCROLL_PAUSE_MS);
  }
};

const extractPostsFromPage = async (
  page: Page,
  topicGroup: string,
  scrapeIndexStart: number
) => {
  const pageData = await page.evaluate(() => {
    const pickCountText = (values: string[], keywords: string[]) => {
      for (const value of values) {
        const lower = value.toLowerCase();
        if (!keywords.some((k) => lower.includes(k))) continue;
        if (lower.includes("followers")) continue;
        const match = value.match(/([\d.,]+)\s*([KMB])?/i);
        if (match) {
          return `${match[1]}${match[2] || ""}`;
        }
      }
      return "";
    };

    const pickPureNumber = (values: string[]) => {
      for (const value of values) {
        const match = value.match(/^\s*([\d.,]+)\s*([KMB])?\s*$/i);
        if (match) return `${match[1]}${match[2] || ""}`;
      }
      return "";
    };

    const topic =
      document.querySelector("h1")?.textContent?.trim() ||
      document.querySelector("h2")?.textContent?.trim() ||
      "";

    const cardElements = Array.from(
      document.querySelectorAll(
        "article, div[data-urn], div.feed-shared-update-v2, div[data-test-id*='post'], div[data-test-id*='update']"
      )
    ).filter((el) => {
      const link = el.querySelector(
        "a[href*='/posts/'], a[href*='/feed/update/'], a[href*='/pulse/']"
      );
      const hasCounts = /comments?|likes?/i.test(el.textContent || "");
      return Boolean(link) || hasCounts;
    });

    const posts = cardElements.map((el) => {
      const postLink =
        el.querySelector("a[href*='/posts/']")?.getAttribute("href") ||
        el.querySelector("a[href*='/feed/update/']")?.getAttribute("href") ||
        el.querySelector("a[href*='/pulse/']")?.getAttribute("href") ||
        "";

      const authorLink =
        el.querySelector("a[data-tracking-control-name*='feed-actor-name']")?.textContent?.trim() ||
        el.querySelector("a[href*='/in/'], a[href*='/company/']")?.textContent?.trim() ||
        el.querySelector("span[dir='ltr']")?.textContent?.trim() ||
        "";

      const textSelectors = [
        "p[data-test-id='main-feed-activity-card__commentary']",
        "div.update-components-text",
        "div[data-test-id*='commentary']",
        "div.feed-shared-update-v2__description",
        "div.feed-shared-update-v2__commentary",
        "span.break-words",
      ];

      const textCandidates = textSelectors
        .flatMap((sel) => Array.from(el.querySelectorAll(sel)))
        .map((node) => node.textContent?.trim() || "")
        .filter((text) => text && text.length > 10);

      const fallbackText = Array.from(el.querySelectorAll("span, p, div"))
        .map((node) => node.textContent?.trim() || "")
        .filter(
          (text) =>
            text &&
            text.length > 20 &&
            !/comments?|likes?|followers?|report this post/i.test(text)
        );

      const text =
        textCandidates.sort((a, b) => b.length - a.length)[0] ||
        fallbackText.sort((a, b) => b.length - a.length)[0] ||
        "";

      const allTextCandidates = Array.from(el.querySelectorAll("button, span, div, a"))
        .map((node) => node.getAttribute("aria-label") || node.textContent || "")
        .filter(Boolean);

      const commentLink = el.querySelector("a[data-test-id='social-actions__comments']");
      const commentAttr = commentLink?.getAttribute("data-num-comments") || "";
      const commentText =
        commentAttr ||
        pickCountText(allTextCandidates, ["comment"]);

      const likeLink = el.querySelector("a[data-test-id='social-actions__reactions']");
      const likeAttr = likeLink?.getAttribute("data-num-reactions") || "";
      const likeCountSpan =
        likeLink?.querySelector("[data-test-id='social-actions__reaction-count']")?.textContent ||
        "";

      const likeTextFromLabels = pickCountText(allTextCandidates, ["reaction", "like"]);
      const reactionContainer =
        el.querySelector("[data-test-id*='reactions']") ||
        el.querySelector(".social-details-social-counts") ||
        el.querySelector(".social-details-reactions") ||
        el.querySelector("[aria-label*='reactions']");
      const likeTextFromContainer = reactionContainer
        ? pickPureNumber([reactionContainer.textContent || ""])
        : "";

      const likeText =
        likeAttr ||
        pickPureNumber([likeCountSpan]) ||
        likeTextFromLabels ||
        likeTextFromContainer;

      const htmlSnippet = el.outerHTML || "";

      const activityUrn =
        el.getAttribute("data-activity-urn") ||
        el.getAttribute("data-featured-activity-urn") ||
        el.getAttribute("data-attributed-urn") ||
        "";

      return {
        topic,
        postLink,
        activityUrn,
        authorLink,
        text,
        likeText,
        commentText,
        htmlSnippet,
      };
    });

    return { topic, posts };
  });

  return pageData.posts.map((raw, idx) => {
    const likes = raw.likeText ? normalizeNumber(raw.likeText) : 0;
    const comments = raw.commentText ? normalizeNumber(raw.commentText) : 0;

    const text = sanitizeText(raw.text);
    const hashtags = extractHashtags(text);
    const postUrl = raw.postLink
      ? new URL(raw.postLink, "https://www.linkedin.com").toString()
      : raw.activityUrn
        ? `https://www.linkedin.com/feed/update/${raw.activityUrn}`
        : "";
    const id = postUrl || `${sanitizeText(raw.authorLink)}-${text.slice(0, 48)}`;

    return {
      id,
      topic: raw.topic,
      topic_group: topicGroup,
      scrape_index: scrapeIndexStart + idx,
      author: sanitizeText(raw.authorLink),
      text,
      hashtags,
      likes,
      comments,
      post_url: postUrl,
      scraped_at: new Date().toISOString(),
      // raw_html_snippet: raw.htmlSnippet.slice(0, 2000),
    } satisfies PostRecord;
  });
};

const extractEditorsPickLinks = async (page: Page) => {
  return page.evaluate(() => {
    const heading = Array.from(document.querySelectorAll("h1, h2, h3")).find((el) =>
      /Editor.?s Picks/i.test(el.textContent || "")
    );
    const container =
      heading?.closest("section") || heading?.parentElement?.parentElement || document.body;
    const links = Array.from(container.querySelectorAll("a[href], [role='link'][data-urn]"))
      .map((anchor) => ({
        url: (anchor as HTMLElement).getAttribute("href") || "",
        label: (anchor as HTMLElement).textContent?.trim() || "",
      }))
      .filter((item) => item.url && /top-content/i.test(item.url));

    if (links.length > 0) return links;

    const fallbackLinks = Array.from(document.querySelectorAll("a[href*='/top-content/']"))
      .map((anchor) => ({
        url: anchor.getAttribute("href") || "",
        label: anchor.textContent?.trim() || "",
      }))
      .filter((item) => item.url && !/top-content\/?$/.test(item.url));

    return fallbackLinks;
  });
};

const extractMoreInLinks = async (page: Page) => {
  return page.evaluate(() => {
    const heading = Array.from(document.querySelectorAll("h2, h3")).find((el) =>
      /^More in /i.test(el.textContent || "")
    );
    if (!heading) return [];

    const container = heading.closest("section") || heading.parentElement?.parentElement || document.body;
    const links = Array.from(container.querySelectorAll("a[href]"))
      .map((anchor) => ({
        url: anchor.getAttribute("href") || "",
        label: anchor.textContent?.trim() || "",
      }))
      .filter((item) => item.url && /top-content/i.test(item.url));

    return links;
  });
};

const run = async () => {
  const browser: Browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.goto(START_URL, { waitUntil: "domcontentloaded" });
  await page
    .evaluate(() => {
      const buttons = Array.from(document.querySelectorAll("button"));
      const accept = buttons.find((btn) =>
        /accept|agree/i.test(btn.textContent || "")
      );
      accept?.click();
    })
    .catch(() => { });
  await waitForDomStable(page);

  const editorLinks = await extractEditorsPickLinks(page);
  console.log(`Found ${editorLinks.length} Editor's Picks links`);
  const queue: TopicQueueItem[] = dedupe(editorLinks, (l) => l.url).map((link) => ({
    url: new URL(link.url, "https://www.linkedin.com").toString(),
    topicGroup: "Editor's Picks",
  }));

  const visitedTopics = new Set<string>();
  const allPosts: PostRecord[] = [];
  let scrapeIndex = 0;

  for (let i = 0; i < queue.length; i += 1) {
    const item = queue[i];
    if (visitedTopics.has(item.url)) continue;
    visitedTopics.add(item.url);

    await page.goto(item.url, { waitUntil: "domcontentloaded" });
    await waitForDomStable(page);
    await page
      .waitForFunction(
        () =>
          Boolean(
            document.querySelector("article, div[data-urn], div[data-test-id*='post']") ||
            /comments?|likes?/i.test(document.body.textContent || "")
          ),
        { timeout: 15_000 }
      )
      .catch(() => { });
    await scrollToLoadAll(page);

    const posts = await extractPostsFromPage(page, item.topicGroup, scrapeIndex);
    console.log(`Scraped ${posts.length} posts from ${item.url}`);
    allPosts.push(...posts);
    scrapeIndex += posts.length;

    const moreInLinks = await extractMoreInLinks(page);
    for (const link of moreInLinks) {
      const url = new URL(link.url, "https://www.linkedin.com").toString();
      if (!visitedTopics.has(url)) {
        queue.push({
          url,
          topicGroup: link.label ? `More in ${link.label}` : "More in",
        });
      }
    }
  }

  const dedupedPosts = dedupe(allPosts, (post) => post.post_url || post.id);
  const sortedPosts = dedupedPosts.sort((a, b) => {
    if (b.likes !== a.likes) return b.likes - a.likes;
    if (b.comments !== a.comments) return b.comments - a.comments;
    return a.scrape_index - b.scrape_index;
  });

  await writeFile(
    OUTPUT_FILE,
    JSON.stringify({ posts: sortedPosts }, null, 2)
  );

  await browser.close();
};

run().catch((error) => {
  console.error("Scrape failed:", error);
  process.exitCode = 1;
});
