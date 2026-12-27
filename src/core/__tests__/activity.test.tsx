import { RequirementsCard } from "../../components/RequirementsCard";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ReviewCard } from "../../components/ReviewCard";
import { EditSummary } from "../../components/EditSummary";
import { ActivityRow, MemoryUpdate, ScriptPreview, commandSummary } from "../../components/ActivityRow";
import i18n from "../../i18n";
import { editReport, groupTimeline, trackEdits, type ActionGroup } from "../activity";
import type { UiTimelineItem } from "../conversations";
import type { LineStats } from "../checkpoints";

const tool = { id: "a", kind: "tool", name: "edit_file", callId: "1", argumentsRaw: "{}", done: true } as const;
const activity = { commands: 2, servers: ["UnityMCP"],
  changes: { count: 5, lines: { added: 12, removed: 5, partial: false }, checkpointId: "c" } };

describe("activity disclosure", () => {
  it("shows successful replacements inline and escapes script content", () => {
    const argumentsRaw = JSON.stringify({ Edits: [{ Target: "old", Replacement: "<script>" }] });
    const html = renderToStaticMarkup(<ScriptPreview item={{ ...tool, argumentsRaw }} />);
    expect(html).toContain("− old");
    expect(html).toContain("+ &lt;script&gt;");
    expect(renderToStaticMarkup(<ScriptPreview item={{ ...tool, argumentsRaw, isError: true }} />)).toBe("");
  });

  it("shows three filenames, per-file bars and the undo action at the end", () => {
    const lines = { added: 2, removed: 5, partial: false };
    const files = ["src/app.ts", "README.md", "icon.png", "hidden.rs"].map(path => ({ path, lines }));
    const html = renderToStaticMarkup(<EditSummary changes={{ files, count: 4, lines, checkpointId: "test" }} />);
    expect(html).toContain("app.ts");
    expect(html).toContain("README.md");
    expect(html).toContain("icon.png");
    expect(html).not.toContain("hidden.rs");
    expect(html).toContain("Показать ещё 1");
    expect(html).toContain("Откатить");
    expect(html).toContain("edit-bars");
  });

  it("keeps build products and zero-line changes out of the report without losing checkpoint data", () => {
    const lines = {added:97,removed:37,partial:false};
    const files = ["injector.obj","menu.obj","output.DLL","app.exe"].map(path=>
      ({path,lines:{added:0,removed:0,partial:true}}));
    files.push({path:"old.md",lines:{added:0,removed:0,partial:false}}, {path:"menu.cpp",lines});
    const changes = {count:6,lines:{...lines,partial:true},files,checkpointId:"test"};
    const report = editReport(changes);
    expect(report).toMatchObject({count:1,lines,files:[{path:"menu.cpp"}]});
    const html = renderToStaticMarkup(<EditSummary changes={changes}/>);
    expect(html).not.toMatch(/menu.obj|injector.obj|output.DLL|app.exe|old.md|частично/);
    expect(html).toContain("menu.cpp · +97 −37");
    expect(html).toContain("edit-counts");
    expect(html).toContain("Другие изменения в полном diff · 5");
    expect(changes.files).toHaveLength(6);
    const asset = {path:"model.obj",lines};
    expect(editReport({...changes,files:[asset,...files]}).files).toEqual([asset,files[5]]);
  });

  it("keeps one saved duration below each final answer after serialization, even with notices and no reply",()=>{
    const u={id:"u",kind:"user",createdAt:1,content:"hello",durationMs:65000,activity} as const;
    const a={id:"a",kind:"assistant",createdAt:3,content:"answer"} as const;
    const rows=groupTimeline(JSON.parse(JSON.stringify([
      u,{...a,id:"first"},tool,a,{kind:"notice",text:"info",id:"n"},
      {...u,id:"second",durationMs:0},{...u,id:"legacy",durationMs:undefined}
    ])));
    expect(rows.map(r=>r.id)).toEqual(["u","first","activity-a","a","duration-u","n","second","duration-second","legacy"]);
    expect(rows[4]).toMatchObject({durationMs:65000});
    expect(rows[7]).toMatchObject({durationMs:0});
  });

  it("defaults to a closed review with visible issues and a separate diff action", () => {
    const html = renderToStaticMarkup(<ReviewCard onReview={vi.fn()} report={{
      status: "complete", checked: 2, skipped: 0, excerpts: 2, partial: true,
      feedback: "Review feedback", issues: [{ kind: "json", path: "config.json" }],
    }} />);
    expect(html).toContain('<details class="review-card"><summary>');
    const [summary, body] = html.split("</summary>");
    expect(summary).toContain("Self-Review");
    expect(summary).toContain("Замечания · 1");
    expect(summary).not.toContain("Review feedback");
    expect(body).toContain("Review feedback");
    expect(body).toContain("config.json");
    expect(body).toContain("Открыть diff");
  });

  it("groups by user turn, preserving text, notices and legacy cards", () => {
    const user = { id: "u", kind: "user", content: "request", createdAt: 0 } as const;
    const items: UiTimelineItem[] = [
      user, tool, { ...user, id: "u1", activity }, { ...tool, id: "b" },
      { id: "n", kind: "notice", text: "warning" }, { ...tool, id: "c" },
      { id: "out", kind: "assistant", content: "done", createdAt: 2 },
      { ...user, id: "u2", activity: { commands: 0, servers: [] } },
      { ...tool, id: "d" },
    ];
    const rows = groupTimeline(items);
    expect(rows.map(row => row.id)).toEqual(["u", "a", "u1", "activity-b", "n", "activity-c", "out", "u2", "activity-d"]);
    expect(rows[3]).toMatchObject({ items: [{ id: "b" }] });
    expect(rows[5]).toMatchObject({ items: [{ id: "c" }] });
    expect(rows[8]).toMatchObject({ items: [{ id: "d" }] });
  });

  it("keeps earlier failures in details and follows the latest result", () => {
    const failed = { ...tool, isError: true };
    const render = (items: ActionGroup["items"]) => renderToStaticMarkup(
      <ActivityRow group={{ kind: "activity", id: "g", items, activity }}
        onReview={vi.fn()} renderCard={() => null} />);
    expect(render([failed, tool])).not.toContain("activity-error");
    expect(render([tool, failed])).toContain("activity-error");
  });

  it("places the checkpoint after the reply and keeps edit counts local", () => {
    const lines = { added: 2, removed: 1, partial: false };
    const changes = { count: 1, lines, checkpointId: "c", files: [{ path: "a.ts", lines }] };
    const rows = groupTimeline([
      { id: "u", kind: "user", createdAt: 0, content: "fix", activity: { ...activity, changes } },
      { ...tool, action: { commands: 0, servers: [], paths: ["E:/proj/a.ts"] } },
      { id: "t", kind: "assistant", content: "test", createdAt: 1 },
      { ...tool, id: "b", name: "run_command" },
      { id: "out", kind: "assistant", content: "done", createdAt: 2 },
    ]);
    expect(rows[1]).toMatchObject({ activity: { changes: { count: 1, lines }, commands: 0 } });
    expect(rows[3]).toMatchObject({ activity: { commands: 1 } });
    expect(rows[5]).toMatchObject({ kind: "edits", changes });
  });

  it("keeps per-write counts when the same script changes again", () => {
    const edit = (added: number) => ({ ...tool, id: "e" + added, action: { commands: 0, servers: [],
      paths: ["C:/ws/main.ts"], writtenLines: { added, removed: 0, partial: false } } });
    const rows = groupTimeline([
      { id: "u", kind: "user", content: "go", createdAt: 0, activity: { commands: 0, servers: [] } },
      edit(4), { id: "a", kind: "assistant", content: "next", createdAt: 1 }, edit(2),
    ]);
    expect(rows[1]).toMatchObject({ activity: { changes: { lines: { added: 4 } } } });
    expect(rows[3]).toMatchObject({ activity: { changes: { lines: { added: 2 } } } });
  });

  it("renders the reference counts in both languages with details initially closed", async () => {
    const group: ActionGroup = { kind: "activity", id: "g", items: [tool], activity };
    const render = () => renderToStaticMarkup(<ActivityRow group={group} onReview={vi.fn()} renderCard={() => "details"} />);
    await i18n.changeLanguage("en");
    try {
      const html = render();
      expect(html).toContain("Edited 5 files, ran 2 commands, used UnityMCP");
      expect(html).toMatch(/<\/button>\s*<button[^>]*class="activity-counts"/);
      expect(html).toContain("+12");
      expect(html).toContain("−5");
      expect(html).toContain('aria-expanded="false"');
      expect(html).not.toContain("details");
    } finally {
      await i18n.changeLanguage("ru");
    }
    expect(render()).toContain("Изменено 5 файлов, запущено 2 команды");
    expect(i18n.t("activity.files", { count: 21 })).toBe("изменён 21 файл");
  });

  it("ignores stale and out-of-workspace samples and drops restored files", async () => {
    let release!: (stats: LineStats) => void;
    const delayed = new Promise<LineStats>(resolve => { release = resolve; });
    const probe = vi.fn().mockReturnValueOnce(delayed)
      .mockResolvedValueOnce({ added: 3, removed: 2, partial: false }).mockResolvedValue(null);
    const update = vi.fn();
    const edits = trackEdits("C:/ws", probe, update);
    const old = edits.written("C:/ws/main.rs");
    await edits.written("c:\\ws\\Main.rs");
    release({ added: 100, removed: 0, partial: false });
    await old;
    expect(update).toHaveBeenCalledExactlyOnceWith({ count: 1, files: [expect.objectContaining({ path: "Main.rs" })], lines: { added: 3, removed: 2, partial: false } });
    await edits.written("C:/ws-other/main.rs");
    expect(probe).toHaveBeenCalledTimes(2);
    await edits.written("C:/ws/main.rs");
    expect(update).toHaveBeenLastCalledWith({ count: 0, files: [], lines: { added: 0, removed: 0, partial: false } });
    const late = edits.written("C:/ws/main.rs");
    edits.close();
    await late;
    expect(update).toHaveBeenCalledTimes(2);
  });
});

it("labels each expanded command across platforms and both MCP call styles",()=>{
  const summary=(name:string,args:object)=>commandSummary({...tool,name,argumentsRaw:JSON.stringify(args)});
  for(const path of ["/w/trace_kit.py","C:\\w\\trace_kit.py"]){
    expect(summary("edit_file",{Path:path})).toEqual({label:"trace_kit.py",path,verb:"edited"});
  }
  expect(summary("mcp__blender__execute_blender_code",{}).label).toBe("blender: execute blender code");
  expect(summary("call_mcp_tool",{ServerName:"blender",ToolName:"look"}).label).toBe("blender: look");
  expect(summary("run_command",{CommandLine:"git status"}).label).toBe("git status");
});

it("renders escaped checklist details with scope and revision, collapsed by default",()=>{
  const html=renderToStaticMarkup(<RequirementsCard report={{
    rows:[{title:"<unsafe>",state:"verified",checks:[{kind:"test",scope:"ui",revision:2,state:"ok",count:7}],files:["ui/a.ts"]}],
    limited:false,revision:3,repairs:1,review:"clear",
  }}/>);
  expect(html).toContain("1/1");
  expect(html).toContain("ui · test · r2");
  expect(html).toContain("ui/a.ts");
  expect(html).toContain("&lt;unsafe&gt;");
  expect(html).not.toContain(" open=");
  expect(html).not.toContain("requirements.title");
});

it("keeps Updated memory visible between collapsed actions without exposing the entry",()=>{
  const item={ ...tool, id:"memory", name:"save_memory", memoryUpdated:true,
    argumentsRaw: JSON.stringify({Scope:"chat", Entry:"example private text"}) };
  const rows=groupTimeline([{kind:"user",id:"user",createdAt:1,content:"task",activity},tool,item,{...tool,id:"next"}]);
  expect(rows.map(r=>r.kind)).toEqual(["user","activity","tool","activity"]);
  const html=renderToStaticMarkup(<MemoryUpdate item={item}/>);
  expect(html).toContain("Updated memory");
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain("example private text");
});
