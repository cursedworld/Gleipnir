import type { HostBridge } from "./bridge";
import { estimateTokens, extractTextFromContent, type ChatMessage, type LlmClient } from "./llm";
import { pathKey } from "./platform";
import { safeEntry } from "./projectNotes";
import { normalizedPath } from "./tools/types";

export const MAX_GLOBAL_MEMORY_CHARS = 3000;
export const MAX_PROJECT_MEMORY_CHARS = 4500;
export const MAX_IMPORTED_COMPAT_CHARS = 2500;
export const MAX_CHAT_MEMORY_CHARS = 2500;
export const MAX_LESSONS_CHARS = 3000;
export const MAX_LESSONS_PER_FILE = 20;
export const MAX_SINGLE_LESSON_CHARS = 240;

export type MemoryScope = "project" | "global" | "chat" | "lesson_project" | "lesson_global";

export interface LessonEntry {
  id: string;
  scope: "project" | "global";
  topic: string;
  text: string;
  rawLine: string;
}

export interface MemoryFileInfo {
  id: string;
  label: string;
  scope: MemoryScope | "compat";
  path: string;
  chars: number;
  tokens: number;
}

export interface MemoryBundle {
  readErrors: string[];
  globalPath: string;
  globalContent: string;
  projectPath: string;
  projectContent: string;
  compatPath: string | null;
  compatContent: string;
  chatPinned: string;
  globalLessonsPath: string;
  globalLessons: LessonEntry[];
  projectLessonsRaw?:string;
  globalLessonsRaw?:string;
  workspace?:string;
  projectLessonsPath: string;
  projectLessons: LessonEntry[];
  files: MemoryFileInfo[];
  totalTokens: number;
  promptSection: string;
}

export interface DistilledLesson {
  topic: string;
  text: string;
  scope: "project" | "global";
}

function joinPath(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return [
    base.replace(/[\\/]+$/, ""),
    ...parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, "")),
  ].join(sep);
}

export function getMemoryPaths(appDataDir: string, workspacePath: string): {
  globalPath: string;
  globalLessonsPath: string;
  projectPath: string;
  projectLessonsPath: string;
  compatCandidates: string[];
} {
  const cleanWs = workspacePath.trim();
  return {
    globalPath: joinPath(appDataDir, "memory", "MEMORY.md"),
    globalLessonsPath: joinPath(appDataDir, "memory", "LESSONS.md"),
    projectPath: cleanWs ? joinPath(cleanWs, "GLEIPNIR.md") : "",
    projectLessonsPath: cleanWs ? joinPath(cleanWs, ".gleipnir", "lessons.md") : "",
    compatCandidates: cleanWs ? [joinPath(cleanWs, "CLAUDE.md"), joinPath(cleanWs, "AGENTS.md")] : [],
  };
}

export function isProtectedMemoryPath(
  targetPath: string,
  workspacePath: string,
  appDataDir: string,
): boolean {
  const key = pathKey(normalizedPath(targetPath));
  if (workspacePath.trim()) {
    const ws = getMemoryPaths("", workspacePath);
    const protectedWs = [ws.projectPath, ws.projectLessonsPath, ...ws.compatCandidates]
      .filter(Boolean)
      .map((p) => pathKey(normalizedPath(p)));
    if (protectedWs.includes(key)) return true;
  }
  if (appDataDir.trim()) {
    const appBase = pathKey(normalizedPath(appDataDir)).replace(/\/+$/, "");
    if (
      key === `${appBase}/memory` ||
      key.startsWith(`${appBase}/memory/`) ||
      key === `${appBase}/project-notes` ||
      key.startsWith(`${appBase}/project-notes/`)
    ) {
      return true;
    }
  }
  return false;
}

export function truncateWithMarker(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const marker = "\n...[truncated to preserve context budget]";
  const cut = Math.max(0, maxChars - marker.length);
  return `${trimmed.slice(0, cut).trimEnd()}${marker}`;
}

export function normalizeLessonLine(
  entry: string,
  topic?: string,
): { topic: string; text: string; rawLine: string } {
  let clean = entry
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[-*•]\s+/, "")
    .trim();

  let resolvedTopic = (topic ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9а-яё_-]+/gi, "")
    .slice(0, 24);

  const inlineTopicMatch = clean.match(/^\[([^\]]{1,28})\]\s*(.+)$/);
  if (inlineTopicMatch) {
    if (!resolvedTopic) {
      resolvedTopic = inlineTopicMatch[1]
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9а-яё_-]+/gi, "")
        .slice(0, 24);
    }
    clean = inlineTopicMatch[2].trim();
  }

  if (!resolvedTopic) resolvedTopic = "general";

  const prefix = `- [${resolvedTopic}] `;
  const maxBody = Math.max(40, MAX_SINGLE_LESSON_CHARS - prefix.length);
  if (clean.length > maxBody) {
    clean = `${clean.slice(0, maxBody - 1).trimEnd()}…`;
  }

  return {
    topic: resolvedTopic,
    text: clean,
    rawLine: `${prefix}${clean}`,
  };
}

export function parseLessonsMarkdown(raw: string, scope: "project" | "global"): LessonEntry[] {
  if (!raw.trim()) return [];
  const entries: LessonEntry[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#") || line.startsWith("<!--")) continue;
    if (!/^[-*•]\s+/.test(line)) continue;
    const norm = normalizeLessonLine(line);
    if (!norm.text) continue;
    entries.push({
      id: `${scope}_${i}_${norm.topic}`,
      scope,
      topic: norm.topic,
      text: norm.text,
      rawLine: norm.rawLine,
    });
  }
  return entries;
}

// Keep comments, custom headings and free-form instructions when changing a lesson list.
export function reviseLessons(raw:string, next:LessonEntry[],scope:"project"|"global"){
  if(!raw.trim())return serializeLessonsMarkdown(next,scope==="project"?"Project Learned Lessons":"Global Learned Lessons");
  const eol=raw.includes("\r\n")?"\r\n":"\n";
  const pending=next.slice();
  const kept=raw.split(/\r?\n/).filter(line=>{
    const old=parseLessonsMarkdown(line,scope)[0];
    if(!old)return true;
    const i=pending.findIndex(n=>n.rawLine===old.rawLine);
    if(i<0)return false;
    pending.splice(i,1);
    return true;
  });
  if(pending.length){
    if(kept[kept.length-1]==="")kept.pop();
    kept.push(...pending.map(n=>n.rawLine),"");
  }
  return kept.join(eol);
}

export function serializeLessonsMarkdown(entries: LessonEntry[], heading: string): string {
  if (entries.length === 0) return "";
  return [`# ${heading}`, "", ...entries.map((e) => e.rawLine), ""].join("\n");
}

function tokenizeForSimilarity(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
  return new Set(matches);
}

export function tokenJaccardSimilarity(a: string, b: string): number {
  const setA = tokenizeForSimilarity(a);
  const setB = tokenizeForSimilarity(b);
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function upsertLessonEntries(
  existing: LessonEntry[],
  entry: string,
  scope: "project" | "global",
  topic?: string,
  replaceMatch?: string,
): { entries: LessonEntry[]; action: "added" | "updated" | "duplicate"; savedLine: string } {
  const norm = normalizeLessonLine(entry, topic);
  if (!norm.text) {
    return { entries: existing, action: "duplicate", savedLine: "" };
  }

  const next = existing.map((e) => ({ ...e }));

  if (replaceMatch && replaceMatch.trim()) {
    const needle = replaceMatch.trim().toLowerCase();
    const idx = next.findIndex(
      (e) => e.text.toLowerCase().includes(needle) || e.rawLine.toLowerCase().includes(needle),
    );
    if (idx >= 0) {
      next[idx] = {
        id: `${scope}_${idx}_${norm.topic}`,
        scope,
        topic: norm.topic,
        text: norm.text,
        rawLine: norm.rawLine,
      };
      return { entries: next.slice(-MAX_LESSONS_PER_FILE), action: "updated", savedLine: norm.rawLine };
    }
  }

  // Exact or high-overlap deduplication
  const normLower = norm.text.toLowerCase();
  for (let i = 0; i < next.length; i++) {
    const curLower = next[i].text.toLowerCase();
    if (curLower === normLower) {
      return { entries: next, action: "duplicate", savedLine: next[i].rawLine };
    }
    if (tokenJaccardSimilarity(curLower, normLower) >= 0.72) {
      next[i] = {
        id: `${scope}_${i}_${norm.topic}`,
        scope,
        topic: norm.topic,
        text: norm.text,
        rawLine: norm.rawLine,
      };
      return { entries: next.slice(-MAX_LESSONS_PER_FILE), action: "updated", savedLine: norm.rawLine };
    }
  }

  next.push({
    id: `${scope}_${next.length}_${norm.topic}`,
    scope,
    topic: norm.topic,
    text: norm.text,
    rawLine: norm.rawLine,
  });

  const capped = next.slice(-MAX_LESSONS_PER_FILE);
  return { entries: capped, action: "added", savedLine: norm.rawLine };
}

export function upsertMarkdownBullet(
  existingMarkdown: string,
  entry: string,
  replaceMatch?: string,
): { content: string; action: "added" | "updated" | "duplicate" } {
  const cleanEntry = entry
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[-*•]\s+/, "")
    .trim();
  if (!cleanEntry) {
    return { content: existingMarkdown, action: "duplicate" };
  }
  const bullet = `- ${cleanEntry}`;
  const lines = existingMarkdown ? existingMarkdown.replace(/\r\n/g, "\n").split("\n") : [];

  if (replaceMatch && replaceMatch.trim()) {
    const needle = replaceMatch.trim().toLowerCase();
    const idx = lines.findIndex((l) => l.toLowerCase().includes(needle));
    if (idx >= 0) {
      lines[idx] = bullet;
      return { content: lines.join("\n").trim() + "\n", action: "updated" };
    }
  }

  const lowerClean = cleanEntry.toLowerCase();
  for (const line of lines) {
    const stripped = line.replace(/^[-*•]\s+/, "").trim().toLowerCase();
    if (stripped === lowerClean) {
      return { content: existingMarkdown, action: "duplicate" };
    }
  }

  const base = existingMarkdown.trimEnd();
  const next = base ? `${base}\n${bullet}\n` : `${bullet}\n`;
  return { content: next, action: "added" };
}

export function removeMatchingLines(
  markdown: string,
  match: string,
): { content: string; removedCount: number } {
  const needle = match.trim().toLowerCase();
  if (!needle || !markdown.trim()) {
    return { content: markdown, removedCount: 0 };
  }
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let removedCount = 0;
  const kept = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return true;
    if (trimmed.toLowerCase().includes(needle)) {
      removedCount++;
      return false;
    }
    return true;
  });
  const content = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { content: content ? `${content}\n` : "", removedCount };
}

export function formatMemoryForPrompt(parts: {
  projectContent: string;
  compatPath?: string | null;
  compatContent?: string;
  chatPinned: string;
  globalContent: string;
  projectLessons: LessonEntry[];
  globalLessons: LessonEntry[];
}): string {
  const blocks: string[] = [];

  if (parts.projectContent.trim()) {
    blocks.push(
      `### Project Memory (GLEIPNIR.md)\n${truncateWithMarker(parts.projectContent, MAX_PROJECT_MEMORY_CHARS)}`,
    );
  }

  if (parts.compatContent && parts.compatContent.trim()) {
    const compatName = parts.compatContent.includes("## AGENTS.md") ? "AGENTS.md + CLAUDE.md" : parts.compatPath?.split(/[\\/]/).pop() || "CLAUDE.md";
    blocks.push(
      `### Imported Project Rules (${compatName})\n${truncateWithMarker(parts.compatContent, MAX_IMPORTED_COMPAT_CHARS)}`,
    );
  }

  if (parts.chatPinned.trim()) {
    blocks.push(
      `### Chat Pinned Notes\n${truncateWithMarker(parts.chatPinned, MAX_CHAT_MEMORY_CHARS)}`,
    );
  }

  if (parts.globalContent.trim()) {
    blocks.push(
      `### Global User Memory\n${truncateWithMarker(parts.globalContent, MAX_GLOBAL_MEMORY_CHARS)}`,
    );
  }

  // Project lessons first (higher locality), then global lessons, capped to MAX_LESSONS_CHARS
  const combinedLessons = [...parts.projectLessons, ...parts.globalLessons];
  if (combinedLessons.length > 0) {
    const selectedLines: string[] = [];
    let usedChars = 0;
    for (const lesson of combinedLessons) {
      const lineLen = lesson.rawLine.length + 1;
      if (usedChars + lineLen > MAX_LESSONS_CHARS) break;
      selectedLines.push(lesson.rawLine);
      usedChars += lineLen;
    }
    if (selectedLines.length > 0) {
      blocks.push(
        `### Learned Lessons (Verified Mistakes → Fixes)\n${selectedLines.join("\n")}`,
      );
    }
  }

  if (blocks.length === 0) return "";
  return `## Persistent Memory (Always Active — Never Compacted)\n\n${blocks.join("\n\n")}`;
}

export async function readMemoryText(bridge: HostBridge, filePath: string): Promise<string> {
  if (!filePath) return "";
  const stat = await bridge.fsStat(filePath);
  if (!stat.exists) return "";
  if (stat.is_dir) throw new Error(`Expected a memory file at ${filePath}`);
  return (await bridge.fsReadText(filePath)).content;
}

export async function saveMemoryText(
  bridge: HostBridge,
  filePath: string,
  content: string,
  expected?: string,
): Promise<void> {
  if (!filePath.trim()) return;
  if (/(^|[\\/])GLEIPNIR\.md$/i.test(filePath) &&
      (new TextEncoder().encode(content).length > 256*1024 || content.includes("\0")))
    throw Error("Invalid or oversized GLEIPNIR.md");
  if(expected!==undefined){
    const stat=await bridge.fsStat(filePath);
    if(!stat.exists){
      if(expected!=="")throw Error("Memory file removed. Reload before saving.");
      return bridge.fsWriteText(filePath,content,false,false,false);
    }
    const live=await bridge.fsReadText(filePath);
    if(live.content!==expected)throw Error("Memory changed. Reload before saving.");
    const bom=live.has_bom?"\uFEFF":"";
    return bridge.fsWriteText(filePath,bom+content,true,false,true,undefined,bom+expected);
  }
  await bridge.fsWriteText(filePath, content, true, false, true);
}

export async function loadMemoryBundle(
  bridge: HostBridge,
  workspacePath: string,
  chatPinned = "",
): Promise<MemoryBundle> {
  const appDataDir = await bridge.getAppDataDir();
  const paths = getMemoryPaths(appDataDir, workspacePath);

  const readErrors: string[] = [];
  const readOptionalText = async (path: string) => {
    try {
      const root=path===paths.globalPath||path===paths.globalLessonsPath?appDataDir:workspacePath;
      if(path&&bridge.insideWorkspace&&!await bridge.insideWorkspace(root,path))throw Error("Memory outside its root");
      return await readMemoryText(bridge, path);
    } catch (error) {
      readErrors.push(`${path} — ${String(error)}`);
      return "";
    }
  };
  const rules = bridge.projectRules && workspacePath
    ? await bridge.projectRules(workspacePath, "").catch(error => { readErrors.push(String(error)); return []; })
    : undefined;
  const rootText = (path: string) => rules
    ? rules.find(([name]) => path.endsWith(name))?.[1] ?? "" : readOptionalText(path);
  const [globalContent, globalLessonsRaw, projectContent, projectLessonsRaw, compat] = await Promise.all([
    readOptionalText(paths.globalPath),
    readOptionalText(paths.globalLessonsPath),
    rootText(paths.projectPath),
    readOptionalText(paths.projectLessonsPath),
    Promise.all(paths.compatCandidates.map(async path => ({ path, text: await rootText(path) }))),
  ]);
  const imported = compat.filter(item => item.text.trim());
  const compatPath = imported[0]?.path ?? null;
  const compatContent = imported.length < 2 ? imported[0]?.text ?? "" :
    imported.map(({path,text}) => `## ${path.split(/[\\/]/).pop()}\n${truncateWithMarker(text, 1200)}`).join("\n");

  const globalLessons = parseLessonsMarkdown(globalLessonsRaw, "global");
  const projectLessons = parseLessonsMarkdown(projectLessonsRaw, "project");
  const cleanChatPinned = chatPinned ?? "";

  const promptSection = formatMemoryForPrompt({
    projectContent,
    compatPath,
    compatContent,
    chatPinned: cleanChatPinned,
    globalContent,
    projectLessons,
    globalLessons,
  });

  const files: MemoryFileInfo[] = [];
  if (projectContent.trim()) {
    const bounded = truncateWithMarker(projectContent, MAX_PROJECT_MEMORY_CHARS);
    files.push({
      id: "project",
      label: "GLEIPNIR.md",
      scope: "project",
      path: paths.projectPath,
      chars: bounded.length,
      tokens: estimateTokens(bounded),
    });
  }
  if (compatPath && compatContent.trim()) {
    const bounded = truncateWithMarker(compatContent, MAX_IMPORTED_COMPAT_CHARS);
    files.push({
      id: "compat",
      label: imported.length > 1 ? "AGENTS.md + CLAUDE.md" : compatPath.split(/[\\/]/).pop() || "CLAUDE.md",
      scope: "compat",
      path: compatPath,
      chars: bounded.length,
      tokens: estimateTokens(bounded),
    });
  }
  if (cleanChatPinned.trim()) {
    const bounded = truncateWithMarker(cleanChatPinned, MAX_CHAT_MEMORY_CHARS);
    files.push({
      id: "chat",
      label: "Chat Pinned",
      scope: "chat",
      path: "(chat)",
      chars: bounded.length,
      tokens: estimateTokens(bounded),
    });
  }
  if (projectLessons.length > 0) {
    const txt = projectLessons.map((l) => l.rawLine).join("\n");
    files.push({
      id: "lesson_project",
      label: ".gleipnir/lessons.md",
      scope: "lesson_project",
      path: paths.projectLessonsPath,
      chars: txt.length,
      tokens: estimateTokens(txt),
    });
  }
  if (globalLessons.length > 0) {
    const txt = globalLessons.map((l) => l.rawLine).join("\n");
    files.push({
      id: "lesson_global",
      label: "LESSONS.md",
      scope: "lesson_global",
      path: paths.globalLessonsPath,
      chars: txt.length,
      tokens: estimateTokens(txt),
    });
  }
  if (globalContent.trim()) {
    const bounded = truncateWithMarker(globalContent, MAX_GLOBAL_MEMORY_CHARS);
    files.push({
      id: "global",
      label: "MEMORY.md",
      scope: "global",
      path: paths.globalPath,
      chars: bounded.length,
      tokens: estimateTokens(bounded),
    });
  }

  return {
    readErrors,
    workspace:workspacePath,projectLessonsRaw,globalLessonsRaw,
    globalPath: paths.globalPath,
    globalContent,
    projectPath: paths.projectPath,
    projectContent,
    compatPath,
    compatContent,
    chatPinned: cleanChatPinned,
    globalLessonsPath: paths.globalLessonsPath,
    globalLessons,
    projectLessonsPath: paths.projectLessonsPath,
    projectLessons,
    files,
    totalTokens: promptSection ? estimateTokens(promptSection) : 0,
    promptSection,
  };
}

export async function distillLessonsFromConversation(opts: {
  llm: LlmClient;
  baseUrl: string;
  model: string;
  messages: ChatMessage[];
  existingLessons: LessonEntry[];
  signal?: AbortSignal;
}): Promise<DistilledLesson[]> {
  const nonSystem = opts.messages.filter((m) => m.role !== "system");
  if (nonSystem.length < 2) return [];

  // Build compact transcript prioritizing errors, user corrections, and final fixes
  const snippets: string[] = [];
  let totalChars = 0;
  const maxTranscriptChars = 14_000;

  for (const m of nonSystem) {
    const tc = m.tool_calls?.length
      ? ` [tools: ${m.tool_calls.map((t) => `${t.function.name}(${t.function.arguments.slice(0, 140)})`).join(", ")}]`
      : "";
    const text = extractTextFromContent(m.content).slice(0, 900);
    const line = `${m.role.toUpperCase()}${tc}: ${text}`;
    if (totalChars + line.length > maxTranscriptChars) break;
    snippets.push(line);
    totalChars += line.length;
  }

  const existingSummary =
    opts.existingLessons.length > 0
      ? opts.existingLessons.map((l) => l.rawLine).join("\n")
      : "(none)";

  const res = await opts.llm.chatCompletion({
      scope: { kind: "memory" },
    baseUrl: opts.baseUrl,
    model: opts.model,
    messages: [
      {
        role: "system",
        content: [
          "You extract durable, high-signal lessons from a coding-agent conversation.",
          "Return ONLY a JSON array of 0 to 3 items: [{\"topic\":\"short_tag\",\"scope\":\"project\"|\"global\",\"text\":\"one concise actionable rule\"}].",
          "Rules:",
          "- Include ONLY verified failure -> working fix insights, non-obvious tool/API gotchas, or explicit user corrections/preferences.",
          "- Use scope 'project' for repo/task-specific conventions and 'global' for OS/tool/Blender/PowerShell/user preferences.",
          "- NEVER include one-off task progress, file lists, temporary paths, or anything already in Existing Lessons.",
          "- If there are no genuinely reusable lessons, return [].",
          "- Keep each 'text' <= 180 characters, plain and direct.",
        ].join("\n"),
      },
      {
        role: "user",
        content: `Existing Lessons:\n${existingSummary}\n\nConversation:\n${snippets.join("\n\n")}`,
      },
    ],
    temperature: 0.2,
    reasoningEffort: "off",
    maxTokens: 1024,
    signal: opts.signal,
  });

  const raw = res.content.trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidateJson = (fenced ? fenced[1] : raw).trim();
  const arrayMatch = candidateJson.match(/\[[\s\S]*\]/);
  if (!arrayMatch) return [];

  try {
    const parsed = JSON.parse(arrayMatch[0]) as Array<{
      topic?: unknown;
      scope?: unknown;
      text?: unknown;
    }>;
    if (!Array.isArray(parsed)) return [];

    const out: DistilledLesson[] = [];
    for (const item of parsed) {
      if (!item || typeof item.text !== "string") continue;
      const scope: "project" | "global" = item.scope === "global" ? "global" : "project";
      const norm = normalizeLessonLine(item.text, typeof item.topic === "string" ? item.topic : undefined);
      if (!norm.text || norm.text.length < 12) continue;
      if (!safeEntry(norm.topic + " " + norm.text)) continue;

      const isDupExisting = opts.existingLessons.some(
        (ex) =>
          ex.text.toLowerCase() === norm.text.toLowerCase() ||
          tokenJaccardSimilarity(ex.text, norm.text) >= 0.72,
      );
      const isDupOut = out.some(
        (ex) =>
          ex.text.toLowerCase() === norm.text.toLowerCase() ||
          tokenJaccardSimilarity(ex.text, norm.text) >= 0.72,
      );
      if (!isDupExisting && !isDupOut) {
        out.push({ topic: norm.topic, text: norm.text, scope });
      }
      if (out.length >= 3) break;
    }
    return out;
  } catch {
    return [];
  }
}
