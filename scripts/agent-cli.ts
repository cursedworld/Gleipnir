import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { NodeBridge } from "./nodeBridge";
import { runAgent } from "../src/core/agent";
import { estimateTokens, LlmClient } from "../src/core/llm";
import { McpHub } from "../src/core/mcp";
import { createRoutes } from "../src/core/routePlan";
import { McpGate } from "../src/core/mcpPolicy";
import { projectKey } from "../src/core/routing";
import { loadMcpConfig, type McpConfigFile } from "../src/core/mcpConfig";
import { DEFAULT_MODEL_CONFIG, ModelManager } from "../src/core/model";
import { buildSystemPrompt, type AgentMode } from "../src/core/systemPrompt";
import { loadSettings } from "../src/core/settings";
import {
  formatSkillsForPrompt,
  ensureBundledSkills,
  getSkillRootsForWorkspace,
  loadSkills,
} from "../src/core/skills";
import { buildToolList, toolCatalog } from "../src/core/tools/registry";
import { createWebTools } from "../src/core/tools/webTools";
import { toToolDefinition } from "../src/core/tools/types";

interface CliArgs {
  workspace: string;
  yes: boolean;
  mode: AgentMode;
  prompt: string;
  listSkills: boolean;
  startModel: boolean;
  mcpConfigPath?: string;
}

function parseCliArgs(argv: string[]): CliArgs {
  let workspace = process.cwd();
  let yes = false;
  let mode: AgentMode = "execute";
  let listSkills = false;
  let startModel = false;
  let mcpConfigPath: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--workspace" && argv[i + 1]) {
      workspace = argv[++i];
    } else if (a === "--yes" || a === "-y") {
      yes = true;
    } else if (a === "--plan") {
      mode = "plan";
    } else if (a === "--list-skills") {
      listSkills = true;
    } else if (a === "--start-model") {
      startModel = true;
    } else if (a === "--mcp-config" && argv[i + 1]) {
      mcpConfigPath = argv[++i];
    } else {
      positional.push(a);
    }
  }

  return {
    workspace: path.resolve(workspace),
    yes,
    mode,
    prompt: positional.join(" ").trim(),
    listSkills,
    startModel,
    mcpConfigPath,
  };
}

async function ensureModelReady(bridge: NodeBridge, allowStart: boolean): Promise<string> {
  const savedModel = (await loadSettings(bridge)).model;
  const activeConfig = { ...DEFAULT_MODEL_CONFIG, ...savedModel };
  const manager = new ModelManager(bridge, activeConfig);
  let status = await manager.checkNow();
  if (status.state !== "ready") {
    if (!allowStart) {
      throw new Error(
        `Model server is not running at ${activeConfig.baseUrl}. Start it from Gleipnir or pass --start-model.`,
      );
    }
    console.error("Model not running, starting Strata...");
    const started = await manager.start();
    if (started.state === "error") throw new Error(started.error ?? "Model start error");
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      status = await manager.checkNow();
      if (status.state === "ready") break;
      if (status.state === "error") throw new Error(status.error ?? "Model start error");
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  if (status.state !== "ready" || !status.modelId) {
    throw new Error("Model server is not ready at " + DEFAULT_MODEL_CONFIG.baseUrl);
  }
  return status.modelId;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const bridge = new NodeBridge();
  const settings = await loadSettings(bridge);
  await ensureBundledSkills(bridge, settings.skills.roots);
  const skillRoots = getSkillRootsForWorkspace(settings.skills.roots, args.workspace);
  const skills = await loadSkills(
    bridge,
    skillRoots,
    settings.skills.disabled,
    settings.skills.enabledOverrides,
  );
  const skillsPrompt = formatSkillsForPrompt(skills, 6000, args.prompt);

  if (args.listSkills) {
    const enabledCount = skills.filter((s) => s.enabled).length;
    const deprecatedCount = skills.filter((s) => s.deprecated).length;
    console.log(
      `Total skills: ${skills.length} (enabled: ${enabledCount}, deprecated: ${deprecatedCount})`,
    );
    console.log(
      `Prompt budget: included=${skillsPrompt.includedCount}, omitted=${skillsPrompt.omittedCount}, tokens~${skillsPrompt.estimatedTokens}`,
    );
    for (const s of skills) {
      const flag = s.enabled ? "ON " : "OFF";
      console.log(`[${flag}] ${s.name} — ${s.path}`);
    }
    return;
  }

  if (!args.prompt) {
    console.error("Usage: npm run cli -- [--workspace DIR] [--yes] [--plan] [--list-skills] \"<prompt>\"");
    process.exit(1);
  }

  fs.mkdirSync(args.workspace, { recursive: true });
  const appDataDir = await bridge.getAppDataDir();
  const conversationId = crypto.randomUUID().slice(0, 8);
  const artifactsDir = path.join(appDataDir, "brain", conversationId);

  const modelId = await ensureModelReady(bridge, args.startModel);
  const llm = new LlmClient(bridge);

  const mcpCfg: McpConfigFile = args.mcpConfigPath
    ? (JSON.parse(fs.readFileSync(args.mcpConfigPath, "utf8")) as McpConfigFile)
    : await loadMcpConfig(bridge);
  const mcpHub = new McpHub(bridge);
  await mcpHub.startAll(mcpCfg);

  try {
    const extraTools = createWebTools();
    const routing = settings.skills.routing;
    const route = createRoutes({
      bridge,hub:mcpHub,skills:()=>skills,mode:routing?.mode??"suggest",
      prefs:()=>routing?.projects?.[projectKey(args.workspace)]??{},remember:routing?.remember,
      gate:new McpGate(),denied:new Set(),plan:args.mode==="plan",ru:false,publish:()=>{},
    });
    const initial = await route("main","main",args.prompt,settings.model.maxContext);
    const sysPrompt = buildSystemPrompt({
      workspacePath: args.workspace,
      artifactsDir,
      mode: args.mode,
      skillsSection: initial.skills,
      mcpSection: initial.mcp,
      smallModel: settings.model.smallModel,
      memoryToolsEnabled: false,
    });
    const baseTools = buildToolList({ mode: args.mode, extraTools: [...extraTools, ...initial.tools] });
    const toolDefs = toolCatalog(
      baseTools,
      settings.smartContext === false && !settings.model.smallModel ? undefined : args.prompt,
      settings.model.smallModel,
    ).map(toToolDefinition);
    const sysTokens = estimateTokens(sysPrompt);
    const toolTokens = estimateTokens(JSON.stringify(toolDefs));
    console.log(
      `[Gleipnir CLI] model=${modelId} mode=${args.mode} workspace=${args.workspace} (sys+skills=${sysTokens} tok, tools=${toolTokens} tok, total=${sysTokens + toolTokens} tok)`,
    );

    const result = await runAgent({
      bridge,
      llm,
      baseUrl: settings.model.baseUrl || DEFAULT_MODEL_CONFIG.baseUrl,
      model: modelId,
      workspacePath: args.workspace,
      artifactsDir,
      conversationId,
      mode: args.mode,
      messages: [{ role: "user", content: args.prompt }],
      route,task:args.prompt,maxContext:settings.model.maxContext,
      intelligence:settings.model.thinkingEffort, selfReview:settings.selfReview, language:settings.language,
      verification: settings.verification === "off" || settings.verification === "check"
        ? { mode: settings.verification, changed: async () => [] }
        : undefined,
      smallModel: settings.model.smallModel,
      autoLearnEnabled: false,
      autoCompactEnabled: settings.model.autoCompactEnabled,
      autoCompactPercent: settings.model.autoCompactPercent,
      extraTools,
      commandPolicy: args.yes ? "auto" : "ask",
      outsideWorkspaceWritePolicy: args.yes ? "auto" : "ask",
      onApprovalRequest: async (req) => {
        if (args.yes) return "allow";
        console.log(`\n[APPROVAL DENIED in non-interactive CLI] ${req.title}: ${req.detail}`);
        return "deny";
      },
      onEvent: (ev) => {
        switch (ev.type) {
          case "assistant-message":
            // Print the checked answer once, never an invalidated draft.
            if(ev.content) console.log(ev.content);
            break;
          case "tool-start":
            console.log(`\n[TOOL] ${ev.name}(${ev.argumentsRaw.slice(0, 200)})`);
            break;
          case "tool-result":
            console.log(
              `[RESULT${ev.isError ? " ERR" : ""}] ${ev.name}:\n${ev.output.slice(0, 600)}`,
            );
            break;
          case "usage":
            console.log(
              `[METRICS] ${ev.metrics.decodeTps} tok/s | TTFT=${ev.metrics.ttftMs}ms | prompt=${ev.usage.promptTokens} comp=${ev.usage.completionTokens} | ctx~${ev.estimatedContextTokens}`,
            );
            break;
          case "subagent-start":
            console.log(`\n[SUBAGENT START] ${ev.name ? ev.name + " · " + ev.role : ev.role} (${ev.typeName}): ${ev.prompt.slice(0, 120)}`);
            break;
          case "subagent-end":
            console.log(`\n[SUBAGENT END] ${ev.name ? ev.name + " · " + ev.role : ev.role}: ${ev.output.slice(0, 300)}`);
            break;
          case "loop-guard":
            console.warn(`[LOOP ${ev.action}] ${ev.name}`);
            break;
          case "quality-warning":
            console.warn(`[QUALITY ${ev.reason}] ${ev.detail}`);
            break;
          case "done":
            console.log(`\n[DONE] steps=${ev.stepsUsed} stoppedForPlan=${ev.stoppedForPlan}`);
            break;
          case "error":
            console.error(`\n[ERROR] ${ev.message}`);
            break;
        }
      },
    });

    if (result.hitLoop) process.exitCode = 1;
    if (!result.finalText && result.stepsUsed === 0) {
      process.exitCode = 1;
    }
  } finally {
    await mcpHub.stopAll();
  }
}

main().catch((err) => {
  console.error("CLI failed:", err);
  process.exit(1);
});
