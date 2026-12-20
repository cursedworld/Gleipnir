import type { AgentTool } from "./types";

const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_READ_CHARS = 12_000;

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function isBotChallengePage(html: string): boolean {
  const lower = html.toLowerCase();
  return (
    lower.includes("anomaly.js") ||
    lower.includes("g-recaptcha") ||
    lower.includes("cf-turnstile") ||
    lower.includes("hcaptcha") ||
    lower.includes("please complete the following challenge") ||
    lower.includes("bots use duckduckgo too") ||
    lower.includes("verify you are human")
  );
}

export function decodeDuckDuckGoHref(href: string): string {
  const cleaned = decodeHtmlEntities(href.trim());
  const normalized = cleaned.startsWith("//") ? `https:${cleaned}` : cleaned;
  try {
    const u = new URL(normalized, "https://duckduckgo.com");
    const uddg = u.searchParams.get("uddg");
    if (uddg) return uddg;
    return u.toString();
  } catch {
    return normalized;
  }
}

export function parseDuckDuckGoHtml(html: string, limit = 8): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  // Match each result link (`class="result__a"`) and capture nearby snippet (`class="result__snippet"`)
  const linkRe = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe =
    /<(?:a|div|span)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;

  const links: Array<{ href: string; title: string; index: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) {
    links.push({
      href: decodeDuckDuckGoHref(m[1]),
      title: stripTags(m[2]),
      index: m.index,
    });
  }

  const snippets: Array<{ text: string; index: number }> = [];
  while ((m = snippetRe.exec(html)) !== null) {
    snippets.push({
      text: stripTags(m[1]),
      index: m.index,
    });
  }

  for (let i = 0; i < links.length && results.length < limit; i++) {
    const link = links[i];
    const nextLinkIdx = i + 1 < links.length ? links[i + 1].index : Number.MAX_SAFE_INTEGER;
    const matchedSnippet = snippets.find((s) => s.index > link.index && s.index < nextLinkIdx);
    if (!link.title && !link.href) continue;
    results.push({
      title: link.title || link.href,
      url: link.href,
      snippet: matchedSnippet?.text ?? "",
    });
  }

  return results;
}

export function htmlToReadableText(html: string, maxChars = MAX_READ_CHARS): string {
  const withoutNoise = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");

  const collapsed = decodeHtmlEntities(withoutNoise.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

  if (collapsed.length <= maxChars) return collapsed;
  const excess = collapsed.length - maxChars;
  return `${collapsed.slice(0, maxChars)}\n...[truncated ${excess} chars]`;
}

export function createWebTools(): AgentTool[] {
  const searchWebTool: AgentTool = {
    name: "search_web",
    description: "Search the web via DuckDuckGo HTML and return top 8 results (title, URL, snippet).",
    readOnly: true,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
      },
      required: ["query"],
    },
    async execute(args, ctx) {
      const query = String(args.query ?? "").trim();
      if (!query) return "Error: query must not be empty.";

      const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const res = ctx.bridge.publicGet ? await ctx.bridge.publicGet(url, DESKTOP_USER_AGENT, ctx.signal) : await ctx.bridge.fetch(url, {
        redirect: "error",
        method: "GET",
        headers: {
          "User-Agent": DESKTOP_USER_AGENT,
          Accept: "text/html,application/xhtml+xml",
        },
        signal: ctx.signal,
      });

      if (res.status === 403 || res.status === 429) {
        return `Error: search blocked (HTTP ${res.status}).`;
      }
      if (!res.ok) {
        return `Error: search unavailable (HTTP ${res.status}).`;
      }

      const html = await res.text();
      if (isBotChallengePage(html)) {
        return "Error: search blocked by anti-bot/CAPTCHA challenge.";
      }

      const results = parseDuckDuckGoHtml(html, 8);
      if (results.length === 0) {
        return "Error: search blocked or returned no results.";
      }

      return results
        .map((r, i) => `${i + 1}. ${r.title}\n   URL: ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`)
        .join("\n\n");
    },
  };

  const readUrlTool: AgentTool = {
    name: "read_url",
    description: "Fetch an HTTP(S) web page and extract readable text (truncated to 12,000 chars).",
    readOnly: true,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        Url: { type: "string", description: "HTTP or HTTPS URL to fetch" },
      },
      required: ["Url"],
    },
    async execute(args, ctx) {
      const rawUrl = String(args.Url ?? "").trim();
      if (!/^https?:\/\//i.test(rawUrl)) {
        return "Error: Url must start with http:// or https://";
      }

      const res = ctx.bridge.publicGet ? await ctx.bridge.publicGet(rawUrl, DESKTOP_USER_AGENT, ctx.signal) : await ctx.bridge.fetch(rawUrl, {
        redirect: "error",
        method: "GET",
        headers: {
          "User-Agent": DESKTOP_USER_AGENT,
          Accept: "text/html,text/plain,application/json,*/*",
        },
        signal: ctx.signal,
      });

      if (res.status === 403 || res.status === 429) {
        return `Error: page blocked (HTTP ${res.status}).`;
      }
      if (!res.ok) {
        return `Error: failed to fetch URL (HTTP ${res.status}).`;
      }

      const body = await res.text();
      if (isBotChallengePage(body)) {
        return "Error: page blocked by anti-bot/CAPTCHA challenge.";
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("text/plain") || contentType.includes("application/json")) {
        return body.length > MAX_READ_CHARS
          ? `${body.slice(0, MAX_READ_CHARS)}\n...[truncated ${body.length - MAX_READ_CHARS} chars]`
          : body;
      }

      return htmlToReadableText(body, MAX_READ_CHARS);
    },
  };

  return [searchWebTool, readUrlTool];
}
