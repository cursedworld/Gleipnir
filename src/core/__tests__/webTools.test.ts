import { describe, expect, it } from "vitest";
import type { HostBridge } from "../bridge";
import {
  createWebTools,
  decodeDuckDuckGoHref,
  htmlToReadableText,
  isBotChallengePage,
  parseDuckDuckGoHtml,
} from "../tools/webTools";
import type { ToolContext } from "../tools/types";

function makeCtx(fetchImpl: (url: string) => Promise<Response>): ToolContext {
  return {
    bridge: { fetch: fetchImpl } as unknown as HostBridge,
    workspacePath: "E:\\ws",
    artifactsDir: "E:\\AppData\\brain\\t",
    conversationId: "t",
    mode: "execute",
    requestApproval: async () => "allow",
    askQuestion: async () => "",
    onSteps: () => {},
    onArtifact: () => {},
    onPlan: () => {},
    signalStopAfterTool: () => {},
  };
}

describe("webTools", () => {
  it("parses DuckDuckGo HTML results and decodes uddg redirect links", () => {
    const html = `
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Ftauri.app%2F&amp;rut=1">Tauri &amp; Rust</a>
        <a class="result__snippet">Build smaller, faster <b>desktop</b> apps.</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://example.com/docs">Example Docs</a>
        <div class="result__snippet">Second snippet here.</div>
      </div>
    `;

    expect(decodeDuckDuckGoHref("//duckduckgo.com/l/?uddg=https%3A%2F%2Ftauri.app%2F")).toBe(
      "https://tauri.app/",
    );
    const results = parseDuckDuckGoHtml(html, 8);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      title: "Tauri & Rust",
      url: "https://tauri.app/",
      snippet: "Build smaller, faster desktop apps.",
    });
    expect(results[1].url).toBe("https://example.com/docs");
    expect(results[1].snippet).toBe("Second snippet here.");
  });

  it("detects CAPTCHA/anti-bot pages and returns blocked error without bypassing", async () => {
    expect(isBotChallengePage("<html><script src='/anomaly.js'></script>Bots use DuckDuckGo too</html>")).toBe(
      true,
    );

    const [searchWeb] = createWebTools();
    const out = await searchWeb.execute(
      { query: "tauri" },
      makeCtx(async () => new Response("<html><div class='g-recaptcha'></div></html>", { status: 200 })),
    );
    expect(String(out).toLowerCase()).toContain("blocked");
  });

  it("strips script/style/nav and truncates read_url output to 12000 chars", async () => {
    const huge = "word ".repeat(4000);
    const html = `
      <html>
        <head><style>body { color: red; }</style><script>alert(1)</script></head>
        <body><nav>Home About</nav><main><h1>Tauri</h1><p>${huge}</p></main></body>
      </html>
    `;
    const readable = htmlToReadableText(html, 12_000);
    expect(readable).toContain("Tauri");
    expect(readable).not.toContain("alert(1)");
    expect(readable).not.toContain("Home About");
    expect(readable).toContain("[truncated ");

    const [, readUrl] = createWebTools();
    const out = await readUrl.execute(
      { Url: "https://tauri.app" },
      makeCtx(
        async () =>
          new Response(html, { status: 200, headers: { "content-type": "text/html" } }),
      ),
    );
    expect(out).toContain("Tauri");
    expect(out).toContain("[truncated ");
  });
});
