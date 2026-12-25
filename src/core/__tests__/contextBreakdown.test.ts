import { describe, expect, it } from "vitest";
import { computeContextBreakdown, liveBreakdown } from "../contextBreakdown";

describe("computeContextBreakdown", () => {
  it("computes system prompt, tools, skills, buffer, and free space on an empty chat", () => {
    const b = computeContextBreakdown({
      messages: [],
      workspacePath: "D:\\sample-project",
      mode: "auto",
      skills: [
        {
          name: "no-ai-slop",
          description: "Tighten writing.",
          path: "C:\\skills\\no-ai-slop\\SKILL.md",
          root: "C:\\skills",
          deprecated: false,
          enabled: true,
        },
        {
          name: "disabled-skill",
          description: "Ignored.",
          path: "C:\\skills\\disabled\\SKILL.md",
          root: "C:\\skills",
          deprecated: false,
          enabled: false,
        },
      ],
      mcpSection: "",
      mcpTools: [],
      webSearchEnabled: true,
      maxContext: 65536,
      autoCompactEnabled: true,
      autoCompactPercent: 80,
    });

    expect(b.messagesTokens).toBe(0);
    expect(b.systemPromptTokens).toBeGreaterThan(100);
    expect(b.systemToolsTokens).toBeGreaterThan(200);
    expect(b.skillsTokens).toBeGreaterThan(20);
    expect(b.mcpToolsTokens).toBe(0);
    expect(b.enabledSkills).toHaveLength(1);
    expect(b.autoCompactThreshold).toBe(Math.floor(65536 * 0.8));
    expect(b.autoCompactBufferTokens).toBe(65536 - b.autoCompactThreshold);
    expect(b.usedTokens + b.autoCompactBufferTokens + b.freeSpaceTokens).toBe(65536);
    expect(b.untilAutoCompactTokens).toBe(b.autoCompactThreshold - b.usedTokens);
  });

  it("accounts for conversation messages, live streaming tokens, MCP tools, and disabled auto-compact", () => {
    const base = computeContextBreakdown({
      messages: [{ role: "user", content: "hello ".repeat(400) }],
      workspacePath: "D:\\sample-project",
      mode: "auto",
      skills: [],
      mcpSection: "- echo: ping (Echo input)",
      mcpTools: [{ server: "echo", name: "ping", description: "Echo input" }],
      webSearchEnabled: false,
      maxContext: 32768,
      autoCompactEnabled: false,
      autoCompactPercent: 80,
      liveGeneratedTokens: 150,
    });

    const live = liveBreakdown(base, base.usedTokens + 75);
    expect(live.messagesTokens).toBe(base.messagesTokens + 75);
    expect(live.mcpToolItems).toBe(base.mcpToolItems);
    expect(live.freeSpaceTokens).toBe(base.freeSpaceTokens - 75);
    expect(liveBreakdown(base, 0)).toBe(base);
    expect(base.messagesTokens).toBeGreaterThan(600);
    expect(base.mcpToolsTokens).toBeGreaterThan(0);
    expect(base.mcpInstructionsTokens).toBeGreaterThan(0);
    expect(base.mcpToolItems).toHaveLength(1);
    expect(base.autoCompactBufferTokens).toBe(0);
    expect(base.autoCompactThreshold).toBe(32768);
    expect(base.usedTokens + base.freeSpaceTokens).toBe(32768);
  });

  it("reduces system prompt and tool overhead when smallModel compact mode is enabled", () => {
    const common = {
      messages: [],
      workspacePath: "D:\\sample-project",
      mode: "auto" as const,
      skills: [],
      mcpSection: "",
      mcpTools: [],
      webSearchEnabled: true,
      maxContext: 8192,
      autoCompactEnabled: true,
      autoCompactPercent: 80,
    };
    const full = computeContextBreakdown({ ...common, smallModel: false });
    const small = computeContextBreakdown({ ...common, smallModel: true });
    expect(small.systemPromptTokens).toBeLessThan(full.systemPromptTokens);
    expect(small.systemToolsTokens).toBeLessThan(full.systemToolsTokens);
  });
});
