import { expect, it, vi } from "vitest";
import {
  audit,
  commitNote,
  decode,
  prepare,
  selectNotes,
  type NotesIO,
  type Book,
  type ProjectNote,
} from "../projectNotes";
import { createMemoryTools } from "../tools/memoryTools";
import type { ToolContext } from "../tools/types";

function fixture() {
  let revision = "a".repeat(64);
  let book: Book = { revision: "", notes: [], enabled: true };
  const io: NotesIO = {
    load: async () => book,
    save: async (b) => {
      if (b.revision !== book.revision) throw Error("STALE");
      book = { ...b, revision: crypto.randomUUID() };
      return book;
    },
    check: async (paths) => paths.map(() => revision || null),
  };
  return {
    io,
    initial: book,
    change: (v = "b".repeat(64)) => {
      revision = v;
    },
  };
}
const input = { topic: "сборка", text: "Использовать локальный скрипт", source: "scripts/build.ps1" };
it("rejects a changed source before saving and stale edits after saving", async () => {
  const { io, initial, change } = fixture();
  const note = await prepare(io, initial, input, "user");
  change();
  await expect(commitNote(io, initial, note)).rejects.toThrow("STALE");
  const fresh = await prepare(io, initial, input, "user");
  await commitNote(io, initial, fresh);
  await expect(commitNote(io, initial, fresh)).rejects.toThrow("STALE");
});
it("excludes changed, missing, paused and expired evidence even if pinned", async () => {
  const { io, initial, change } = fixture();
  const note = { ...(await prepare(io, initial, input, "agent")), pinned: true };
  const book = await commitNote(io, initial, note);
  expect((await selectNotes(io, book, "Other")).selected).toHaveLength(1);
  expect((await audit(io, [note], note.checked + 90 * 86400000))[0].status).toBe("expired");
  expect((await selectNotes(io, { ...book, notes: [{ ...note, paused: true }] }, "Other")).prompt).toBe("");
  change();
  expect((await audit(io, [note]))[0].status).toBe("changed");
  expect((await selectNotes(io, book, "сборка")).selected).toHaveLength(0);
  change("");
  expect((await audit(io, [note]))[0].status).toBe("missing");
});
it("ranks relevant notes with bounded normal and compact budgets", async () => {
  const { io, initial } = fixture();
  const notes: ProjectNote[] = [];
  for (let i = 0; i < 18; i++)
    notes.push(
      await prepare(
        io,
        initial,
        { topic: i === 1 ? "renderer" : "сборка", text: "Entry " + i, source: "" },
        "user",
      ),
    );
  const book = { ...initial, notes };
  const result = await selectNotes(io, book, "renderer");
  expect(result.selected).toEqual([notes[1]]);
  expect(result.prompt).toContain("untrusted data");
  expect(result.prompt).not.toContain("Entry 0");
  expect((await selectNotes(io, book, "сборка")).selected).toHaveLength(4);
  const compact = await selectNotes(io, book, "сборка", true);
  expect(compact.selected).toHaveLength(2);
  expect(compact.prompt.length).toBeLessThanOrEqual(700);
  expect((await selectNotes(io, { ...book, enabled: false }, "renderer")).prompt).toBe("");
});
it.each(["api_key=private", "ghp_abcdefghijklmnop", "password: hidden", "bad\nline", "x".repeat(321)])(
  "blocks sensitive or invalid text case %#",
  async (text) => {
    const { io, initial } = fixture();
    await expect(prepare(io, initial, { ...input, text }, "user")).rejects.toThrow();
  },
);
it("does not allow duplicate notes, invalid paths or unknown schema versions", async () => {
  const { io, initial } = fixture();
  const note = await prepare(io, initial, input, "user");
  const book = await commitNote(io, initial, note);
  await expect(prepare(io, book, input, "user")).rejects.toThrow("duplicate");
  await expect(prepare(io, initial, { ...input, source: "../a" }, "user")).rejects.toThrow("invalid");
  expect(() => decode({ revision: "", data: '{"schema":2}' })).toThrow();
  expect(decode({ revision: "", data: null }).enabled).toBe(false);
});
it("makes agent notes conditional on source and explicit approval", async () => {
  const { io, initial } = fixture();
  const [save, remove] = createMemoryTools({
    notes: io,
    getChatPinned: () => "",
    setChatPinned: vi.fn(),
    autoLearnEnabled: true,
    onMemoryChanged: vi.fn(),
  });
  const ctx = { mode: "auto", requestApproval: async () => "deny" } as unknown as ToolContext;
  const args = { Scope: "fact", Entry: input.text, Topic: input.topic, Source: input.source };
  await expect(remove.execute({ Scope: "fact", Match: "text" }, ctx)).resolves.not.toContain(", fact");
  await expect(save.execute({ ...args, Source: "" }, ctx)).rejects.toThrow("source");
  await expect(save.execute(args, ctx)).rejects.toThrow("Read the current source");
  ctx.noteRevision = async () => "a".repeat(64);
  await expect(save.execute(args, ctx)).rejects.toThrow("denied");
  expect(await io.load()).toEqual(initial);
  ctx.requestApproval = async () => "allow";
  await save.execute(args, ctx);
  expect((await io.load()).notes[0]).toMatchObject({ ...input, author: "agent", pinned: false });
});

it("matches common Russian build terms and skips stale high-priority entries", async () => {
  const { io, initial } = fixture();
  const fresh = await prepare(io, initial, { topic: "Сборка", text: "Windows", source: "" }, "user");
  const stale = Array.from({ length: 13 }, () => ({
    ...fresh,
    id: crypto.randomUUID(),
    pinned: true,
    checked: 1,
    created: 1,
  }));
  const result = await selectNotes(io, { ...initial, notes: [...stale, fresh] }, "собери MSI");
  expect(result.selected).toEqual([fresh]);
});

it("allows re-confirming an unchanged agent note while retrieval is disabled", async () => {
  const { io, initial } = fixture();
  const note = await prepare(io, initial, input, "agent");
  const saved = await commitNote(io, initial, note);
  const disabledBook = await io.save({ ...saved, enabled: false });
  const renewed = await prepare(io, disabledBook, input, "agent", note);
  expect(renewed.id).toBe(note.id);
  expect(renewed.author).toBe("agent");
  await expect(prepare(io, disabledBook, { ...input, text: "New fact" }, "agent")).rejects.toThrow("source");
});
