import type { AgentTool, QuestionItem, StepItem } from "./types";

function joinArtifactPath(artifactsDir: string, name: string): string {
  const safeName = name.trim().replace(/[\x00-\x1f]/g,"_").replace(/[. ]+$/, "").replace(/[<>:"/\\|?*]+/g, "_").replace(/^\.+/, "") || "artifact.md";
  const sep = artifactsDir.includes("\\") ? "\\" : "/";
  return `${artifactsDir.replace(/[\\/]+$/, "")}${sep}${safeName}`;
}

export function createAgentTools(): AgentTool[] {
  const writeArtifactTool: AgentTool = {
    name: "write_artifact",
    description: "Write a Markdown artifact (report, analysis, design doc) into the conversation artifacts folder.",
    readOnly: true,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        Name: { type: "string", description: "Artifact filename (e.g. 'report.md')" },
        Content: { type: "string", description: "Markdown content" },
      },
      required: ["Name", "Content"],
    },
    async execute(args, ctx) {
      const name = String(args.Name ?? "artifact.md");
      if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name.trim())) throw Error("Reserved filename");
      const content = String(args.Content ?? "");
      const fullPath = joinArtifactPath(ctx.artifactsDir, name);
      await ctx.bridge.fsWriteText(fullPath, content, true, false);
      ctx.onArtifact({ name, path: fullPath, content });
      return `Artifact saved: ${fullPath}`;
    },
  };

  const askQuestionTool: AgentTool = {
    name: "ask_question",
    description: "Ask the user one or more multiple-choice questions and wait for their answer.",
    readOnly: true,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              question: { type: "string" },
              options: { type: "array", items: { type: "string" } },
              is_multi_select: { type: "boolean" },
            },
            required: ["question", "options"],
          },
        },
      },
      required: ["questions"],
    },
    async execute(args, ctx) {
      const questions = Array.isArray(args.questions) ? (args.questions as QuestionItem[]) : [];
      if (questions.length === 0) return "Error: questions array must not be empty.";
      const answer = await ctx.askQuestion(questions);
      return answer;
    },
  };

  const updateStepsTool: AgentTool = {
    name: "update_steps",
    description: "Show a live checklist of 3-12 steps to the user. Send the full list. Associate an original requirement number and relative paths when applicable.",
    readOnly: true,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              requirement: { type: "integer", minimum: 1, maximum: 24 },
              paths: { type: "array", items: { type: "string" }, maxItems: 12 },
              title: { type: "string" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "done", "skipped", "failed"],
              },
            },
            required: ["title", "status"],
          },
        },
      },
      required: ["steps"],
    },
    async execute(args, ctx) {
      const steps = Array.isArray(args.steps) ? (args.steps as StepItem[]) : [];
      ctx.onSteps(steps);
      return "Steps updated.";
    },
  };

  const exitPlanModeTool: AgentTool = {
    name: "exit_plan_mode",
    description: "Finish planning by saving plan.md and presenting the plan to the user for approval.",
    readOnly: true,
    planAllowed: true,
    parameters: {
      type: "object",
      properties: {
        plan: { type: "string", description: "Complete Markdown plan to present for approval" },
      },
      required: ["plan"],
    },
    async execute(args, ctx) {
      const plan = String(args.plan ?? "");
      const fullPath = joinArtifactPath(ctx.artifactsDir, "plan.md");
      await ctx.bridge.fsWriteText(fullPath, plan, true, false);
      ctx.onArtifact({ name: "plan.md", path: fullPath, content: plan });
      ctx.onPlan(plan, fullPath);
      ctx.signalStopAfterTool();
      return `Plan saved to ${fullPath} and presented for user approval.`;
    },
  };

  return [writeArtifactTool, askQuestionTool, updateStepsTool, exitPlanModeTool];
}
