import { assignedName, nameParameter } from "../workerInfo";
import type { AgentTool } from "./types";

interface WorkflowTaskInput extends Record<string, unknown> {
  Name?: string;
  Role: string;
  Prompt: string;
  TypeName?: "research" | "self";
}

export function createSubagentTools(): AgentTool[] {
  const invokeSubagentTool: AgentTool = {
    name: "invoke_subagent",
    description:
      "Run a focused subagent with fresh context. TypeName='research' is read-only; TypeName='self' has full execute tools (unavailable in plan mode).",
    readOnly: false,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        TypeName: {
          type: "string",
          enum: ["research", "self"],
          description: "Subagent type: 'research' (read-only) or 'self' (full execute)",
        },
        Name: nameParameter,
        Role: { type: "string", description: "Short role title (e.g. 'Codebase Researcher')" },
        Prompt: { type: "string", description: "Clear task instructions and what to return" },
      },
      required: ["TypeName", "Role", "Prompt"],
    },
    async execute(args, ctx) {
      if (!ctx.runSubagent) {
        return "Error: Subagent execution is not available in this context.";
      }
      if (args.TypeName !== "self" && args.TypeName !== "research") return "Error: Invalid TypeName.";
      const typeName = args.TypeName === "self" ? "self" : "research";
      if (ctx.mode === "plan" && typeName === "self") {
        return "Error: TypeName='self' is not allowed in plan mode. Use TypeName='research' instead.";
      }
      const role = String(args.Role ?? "Subagent").trim() || "Subagent";
      const prompt = String(args.Prompt ?? "").trim();
      if (!prompt) return "Error: Prompt must not be empty.";

      const result = await ctx.runSubagent({ typeName, role, prompt, name: assignedName(args) });
      return result || "(Subagent returned empty response)";
    },
  };

  const runWorkflowTool: AgentTool = {
    name: "run_workflow",
    description:
      "Execute a list of subagent Tasks sequentially (single-slot local model) and optionally combine them with Aggregate instructions.",
    readOnly: false,
    planAllowed: false,
    parameters: {
      type: "object",
      properties: {
        Tasks: {
          type: "array",
          description: "Ordered subagent tasks to execute sequentially",
          items: {
            type: "object",
            properties: {
              Name: nameParameter,
              Role: { type: "string" },
              Prompt: { type: "string" },
              TypeName: { type: "string", enum: ["research", "self"] },
            },
            required: ["Role", "Prompt"],
          },
        },
        Aggregate: {
          type: "string",
          description: "Optional synthesis instruction to combine all task outputs",
        },
      },
      required: ["Tasks"],
    },
    async execute(args, ctx) {
      if (!ctx.runSubagent) {
        return "Error: Subagent workflow execution is not available in this context.";
      }
      const rawTasks = Array.isArray(args.Tasks) ? (args.Tasks as WorkflowTaskInput[]) : [];
      if (rawTasks.length === 0) {
        return "Error: Tasks must be a non-empty array.";
      }

      if (rawTasks.some(t=>!t || typeof t.Prompt!=="string" || !t.Prompt.trim() ||
        (t.TypeName!==undefined && !["research","self"].includes(t.TypeName))))
        return "Error: Invalid workflow task.";
      const outputs: Array<{ role: string; result: string }> = [];
      for (const task of rawTasks) {
        if (ctx.signal?.aborted) break;
        const typeName = task.TypeName === "self" ? "self" : "research";
        const role = String(task.Role ?? "Worker").trim() || "Worker";
        const prompt = String(task.Prompt ?? "").trim();
        if (!prompt) continue;

        const name = assignedName(task);
        const res = await ctx.runSubagent({ typeName, role, prompt, name });
        outputs.push({ role: name ? name + " · " + role : role, result: res });
      }

      const combined = outputs
        .map((o, idx) => `### Task ${idx + 1}: ${o.role}\n${o.result}`)
        .join("\n\n");

      const aggregate = typeof args.Aggregate === "string" ? args.Aggregate.trim() : "";
      if (aggregate && ctx.runAggregate && outputs.length > 0 && !ctx.signal?.aborted) {
        const synthesized = await ctx.runAggregate(aggregate, combined);
        return `## Workflow Synthesis\n${synthesized}\n\n---\n${combined}`;
      }

      return combined || "No workflow tasks produced output.";
    },
  };

  return [invokeSubagentTool, runWorkflowTool];
}
