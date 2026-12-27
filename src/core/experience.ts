import { legacyWorkspacePath } from "./dataMigration";
import { pathKey } from "./platform";
import type { HostBridge } from "./bridge";
import type { AgentEvent } from "./events";
import { resolveWorkspacePath } from "./tools/types";

// Only predefined categories and counts can reach disk. No command text,
// file contents, user prompts or model-authored instructions survive.
const advice = {
  symbol: "Stale/ambiguous declaration: inspect_symbol again with an exact line before edit_symbol.",
  edit: "Text mismatch: read_file the current region and use a unique target without line numbers.",
  syntax: "Syntax error after saving: inspect the reported line and surrounding scope before the next edit.",
  lsp: "Language server unavailable: fall back to project_search and search_text.",
  arguments: "Malformed tool arguments: check required names and split large edits.",
  check: "Verification failure: isolate the first error, make a targeted fix and rerun the same check.",
};
type Kind = keyof typeof advice;
type Counts = Partial<Record<Kind, number>>;
const kinds = Object.keys(advice) as Kind[];

async function experiencePath(appData: string, workspace: string) {
  const id = pathKey(workspace.replace(/\\/g, "/").replace(/\/+$/, ""));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return resolveWorkspacePath(appData, `memory/experience/${hex}.json`);
}

export async function openExperience(bridge: HostBridge, workspace: string) {
  const appData = await bridge.getAppDataDir();
  const file = await experiencePath(appData, workspace);
  const counts: Counts = {};
  const legacy=legacyWorkspacePath(workspace,appData);
  const prior=legacy?await experiencePath(appData,legacy):undefined;
  let source = file;
  let stat = await bridge.fsStat(file);
  if (!stat.exists) {
    if (prior) {
      const priorStat = await bridge.fsStat(prior);
      if (priorStat.exists) {
        source = prior;
        stat = priorStat;
      }
    }
  }
  if (stat.exists) {
    if (stat.size > 4096) throw new Error("Invalid recovery memory size");
    const saved = JSON.parse((await bridge.fsReadText(source)).content);
    for (const k of kinds) {
      if (Number.isSafeInteger(saved?.[k]) && saved[k] > 0) counts[k] = Math.min(999, saved[k]);
    }
  }
  const entries = kinds.filter((k) => counts[k]).sort((a, b) => counts[b]! - counts[a]!);
  const clear=async()=>{
    for(const k of kinds) delete counts[k];
    learned.clear();
    // Delete the legacy fallback first so it cannot resurrect cleared entries.
    for(const path of new Set([prior,file])){
      if(path&&(await bridge.fsStat(path)).exists)await bridge.fsRemoveFile(path);
    }
  };
  const learned = new Set<Kind>();
  const pending = new Map<string, Kind>();
  const keys = new Map<string, string>();
  return {
    entries: entries.map((key) => ({ key, count: counts[key]! })),
    prompt: entries.length
      ? "[Previously observed recoveries in this project]\n" +
        entries
          .slice(0, 4)
          .map((k) => advice[k])
          .join("\n")
      : "",
    observe(event: AgentEvent) {
      if (event.type === "verification") {
        if (event.state === "retry") pending.set("verification", "check");
        if (event.state === "passed" && pending.delete("verification")) learned.add("check");
        if(event.state==="failed"||event.state==="timeout") learned.delete("check");
      }
      if (event.type === "tool-start") {
        try {
          const target = JSON.parse(event.argumentsRaw)?.Path;
          keys.set(event.callId, event.name + "|" + (typeof target === "string" ? target : ""));
        } catch {
          keys.set(event.callId, event.name + "|");
        }
      }
      if (event.type !== "tool-result") return;
      const key = keys.get(event.callId);
      keys.delete(event.callId);
      if (!key) return;
      if (/^(?:error:\s*)?user denied\b/i.test(event.output.slice(0, 100))) {
        pending.delete(key);
        return;
      }
      const previous = pending.get(key);
      if (!event.isError) {
        if (previous && previous !== "syntax") learned.add(previous);
        if (previous === "syntax" && event.output.endsWith("[Tree-sitter: syntax OK]")) learned.add(previous);
        pending.delete(key);
        if (
          pending.has("lsp") &&
          ["project_search", "search_text"].includes(event.name) &&
          !/no match/i.test(event.output)
        )
          learned.add("lsp");
        return;
      }
      if (event.output.startsWith("Error parsing arguments")) pending.set(key, "arguments");
      else if (event.output.includes("[Tree-sitter: possible syntax error")) pending.set(key, "syntax");
      else if (event.name === "edit_symbol") pending.set(key, "symbol");
      else if (event.name === "edit_file") pending.set(key, "edit");
      else if (event.name === "lsp") pending.set("lsp", "lsp");
    },
    async save() {
      if (!learned.size) return;
      const disk: Counts = {};
      const st = await bridge.fsStat(file).catch(() => ({ exists: false, size: 0 }));
      if (st.exists && st.size <= 4096) {
        try {
          const parsed = JSON.parse((await bridge.fsReadText(file)).content);
          for (const k of kinds) {
            if (Number.isSafeInteger(parsed?.[k]) && parsed[k] > 0) disk[k] = Math.min(999, parsed[k]);
          }
        } catch { /* ignore unreadable prior file */ }
      }
      for (const k of learned) disk[k] = Math.min(999, (disk[k] ?? 0) + 1);
      for (const k of kinds) {
        if (disk[k]) counts[k] = disk[k];
        else delete counts[k];
      }
      await bridge.fsWriteText(file, JSON.stringify(disk), true, false, true);
      learned.clear();
    },
    async forget(key:Kind){
      delete counts[key];
      learned.delete(key);
      if(!Object.keys(counts).length)return clear();
      await bridge.fsWriteText(file,JSON.stringify(counts),true,false,true);
    },
    clear,
  };
}
