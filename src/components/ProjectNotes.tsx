import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../store/appStore";
import { loopback } from "../core/selfReview";
import {
  audit,
  commitNote,
  prepare,
  projectNotes,
  selectNotes,
  type Book,
  type NoteInput,
  type ProjectNote,
  type Status,
} from "../core/projectNotes";
import "./projectNotes.css";

export function ProjectNotes({ workspace }: { workspace: string }) {
  const { t } = useTranslation();
  const running = useAppStore((s) => s.isRunning);
  const model = useAppStore((s) => s.settings.model);
  const last = useAppStore((s) => s.noteSelection);
  const chat = useAppStore((s) => s.activeConversation.id);
  const local = loopback(model.baseUrl);
  const io = useMemo(() => projectNotes(workspace), [workspace]);
  const [book, setBook] = useState<Book>();
  const [rows, setRows] = useState<Array<{ note: ProjectNote; status: Status }>>([]);
  const [busyCount, setBusyCount] = useState(0);
  const busy = busyCount > 0;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [revision, reload] = useState(0);
  const [failure, fail] = useState("");
  const [edit, setEdit] = useState<ProjectNote>();
  const [draft, setDraft] = useState<NoteInput>();
  const [confirm, ask] = useState("");
  const [query, search] = useState("");
  const [preview, show] = useState<string[]>();
  const disabled = busy || running;
  const newDraft = (n?: ProjectNote) => {
    setEdit(n);
    setDraft(n ? { text: n.text, topic: n.topic, source: n.source } : { text: "", topic: "", source: "" });
    ask("");
    fail("");
  };
  function explain(error: unknown) {
    const code = error instanceof Error ? error.message : String(error);
    return ["STALE", "invalid", "sensitive", "source", "duplicate", "full"].includes(code) ? code : "io";
  }
  useEffect(() => {
    let active = true;
    if (!workspace) return;
    setBusyCount((c) => c + 1);
    io.load()
      .then(async (b) => {
        const result = await audit(io, b.notes);
        if (active && mountedRef.current) {
          setBook(b);
          setRows(result);
          fail("");
          show(undefined);
          ask("");
        }
      })
      .catch((e) => {
        if (active && mountedRef.current) {
          setBook(undefined);
          setRows([]);
          setDraft(undefined);
          setEdit(undefined);
          show(undefined);
          ask("");
          fail(explain(e));
        }
      })
      .finally(() => {
        if (mountedRef.current) setBusyCount((c) => Math.max(0, c - 1));
      });
    return () => {
      active = false;
    };
  }, [workspace, io, revision, running]);
  if (!workspace) return <div className="memory-hint">{t("notes.project")}</div>;
  async function run(fn: () => Promise<void>) {
    if (disabled) return;
    setBusyCount((c) => c + 1);
    fail("");
    ask("");
    try {
      await fn();
    } catch (e) {
      if (mountedRef.current) fail(explain(e));
    } finally {
      if (mountedRef.current) setBusyCount((c) => Math.max(0, c - 1));
    }
  }
  async function update(next: Book) {
    const saved = await io.save(next);
    setBook(saved);
    show(undefined);
    setRows(await audit(io, saved.notes));
  }
  const label = (key: string) => t("notes." + key);
  const mark = last?.workspace === workspace && last.chat === chat ? last : undefined;
  const selected = preview ?? mark?.ids;
  const filtered = preview
    ? rows.filter((r) => preview.includes(r.note.id))
    : rows.filter(({ note: n }) =>
        (n.topic + " " + n.text + " " + n.source).toLowerCase().includes(query.toLowerCase().trim()),
      );
  return (
    <section className="memory-section notes-pane">
      <div className="notes-actions">
        <strong>
          {label("title")} · {book?.notes.length ?? 0}/64
        </strong>
        <button
          type="button"
          className="btn btn-secondary btn-xs"
          disabled={disabled}
          onClick={() => reload(revision + 1)}
        >
          {label("refresh")}
        </button>
      </div>
      {failure && (
        <div role="alert">
          {label(failure)}
          {!book && io.reset && (
            <div className="notes-actions" style={{ marginTop: 6 }}>
              <button
                type="button"
                disabled={disabled}
                className="btn btn-secondary btn-xs"
                onClick={() =>
                  confirm === "reset"
                    ? void run(async () => {
                        const fresh = await io.reset!();
                        if (mountedRef.current) {
                          setBook(fresh);
                          setRows([]);
                          fail("");
                        }
                      })
                    : ask("reset")
                }
              >
                {label(confirm === "reset" ? "confirmClear" : "clear")}
              </button>
              {confirm === "reset" && (
                <button type="button" className="btn btn-secondary btn-xs" onClick={() => ask("")}>
                  {t("app.cancel")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {mark?.error && <div role="alert">{label("io")}</div>}
      {book && (
        <>
          <label className="checkbox-row">
            <input
              type="checkbox"
              disabled={disabled}
              checked={book.enabled}
              onChange={() => void run(() => update({ ...book, enabled: !book.enabled }))}
            />
            {label("enable")}
          </label>
          <div className="memory-hint">{label("privacy")}</div>
          {!local && <div className="memory-hint">{label("remote")}</div>}
          {draft ? (
            <div className="notes-editor">
              <label>
                {label("topic")}
                <input
                  className="text-input"
                  value={draft.topic}
                  maxLength={42}
                  placeholder={label("topicHint")}
                  onChange={(e) => setDraft({ ...draft, topic: e.target.value })}
                />
              </label>
              <label>
                {label("entry")} · {draft.text.length}/320
                <textarea
                  className="text-input"
                  rows={3}
                  maxLength={320}
                  value={draft.text}
                  onChange={(e) => setDraft({ ...draft, text: e.target.value })}
                />
              </label>
              <label>
                {label("file")}
                <input
                  className="text-input"
                  value={draft.source}
                  maxLength={320}
                  placeholder="src/main.ts"
                  onChange={(e) => setDraft({ ...draft, source: e.target.value })}
                />
              </label>
              <div className="memory-hint">{label("verify")}</div>
              <div className="notes-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={disabled || !draft.text.trim()}
                  onClick={() =>
                    void run(async () => {
                      const author =
                        edit &&
                        draft.text === edit.text &&
                        draft.topic === edit.topic &&
                        draft.source === edit.source
                          ? edit.author
                          : "user";
                      const next = await commitNote(io, book, await prepare(io, book, draft, author, edit));
                      setBook(next);
                      setDraft(undefined);
                      setEdit(undefined);
                      show(undefined);
                      search("");
                      setRows(await audit(io, next.notes));
                    })
                  }
                >
                  {edit ? label("confirm") : label("save")}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busy}
                  onClick={() => {
                    setDraft(undefined);
                    setEdit(undefined);
                    fail("");
                  }}
                >
                  {t("app.cancel")}
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="notes-actions">
                <input
                  className="text-input"
                  placeholder={label("search")}
                  aria-label={label("search")}
                  value={query}
                  maxLength={512}
                  onChange={(e) => {
                    search(e.target.value);
                    show(undefined);
                    ask("");
                  }}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={disabled || !book.enabled || !local}
                  onClick={() =>
                    void run(async () => {
                      if (preview) {
                        show(undefined);
                        return;
                      }
                      const fresh = await io.load();
                      if (fresh.revision !== book.revision) throw Error("STALE");
                      const match = await selectNotes(
                        io,
                        fresh,
                        query,
                        !!model.smallModel || model.maxContext <= 8192,
                      );
                      setRows(await audit(io, fresh.notes));
                      show(match.selected.map((n) => n.id));
                    })
                  }
                >
                  {label(preview ? "back" : "preview")}
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={disabled || book.notes.length >= 64}
                  onClick={() => newDraft()}
                >
                  {label("add")}
                </button>
              </div>
              {selected && (
                <small className="memory-hint">
                  {label(preview ? "picked" : "last")} · {selected.length}
                </small>
              )}
              {!filtered.length && (
                <div className="memory-hint">{label(book.notes.length ? "empty" : "start")}</div>
              )}
              {filtered.map(({ note: n, status }) => {
                const change = (data: Partial<ProjectNote>) =>
                  run(() =>
                    update({ ...book, notes: book.notes.map((r) => (r.id === n.id ? { ...r, ...data } : r)) }),
                  );
                return (
                  <article className="notes-card" key={n.id}>
                    <div className="notes-actions">
                      <strong>{n.topic}</strong>
                      <span className={"notes-" + status}>{label(status)}</span>
                      {n.pinned && <span>{label("pinned")}</span>}
                      {selected?.includes(n.id) && (
                        <span className="notes-picked">{label(preview ? "picked" : "last")}</span>
                      )}
                    </div>
                    <p>{n.text}</p>
                    {n.source && (
                      <code>
                        {n.source} · {n.digest.slice(0, 10)}
                      </code>
                    )}
                    <div className="memory-hint">
                      {label(n.author)} · {label("checked")} {new Date(n.checked).toLocaleDateString()}
                    </div>
                    <div className="notes-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        disabled={disabled}
                        onClick={() => newDraft(n)}
                      >
                        {label("edit")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        disabled={disabled}
                        onClick={() => void change({ pinned: !n.pinned })}
                      >
                        {label(n.pinned ? "unpin" : "pin")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        disabled={disabled}
                        onClick={() => void change({ paused: !n.paused })}
                      >
                        {label(n.paused ? "resume" : "pause")}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        disabled={disabled}
                        onClick={() =>
                          confirm === n.id
                            ? void run(() =>
                                update({ ...book, notes: book.notes.filter((r) => r.id !== n.id) }),
                              )
                            : ask(n.id)
                        }
                      >
                        {label(confirm === n.id ? "remove" : "delete")}
                      </button>
                      {confirm === n.id && (
                        <button type="button" className="btn btn-secondary btn-xs" onClick={() => ask("")}>
                          {t("app.cancel")}
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
              {!!book.notes.length && (
                <div className="notes-actions">
                  <button
                    type="button"
                    disabled={disabled}
                    className="btn btn-secondary btn-xs"
                    onClick={() =>
                      confirm === "clear"
                        ? void run(() => update({ ...book, notes: [], enabled: false }))
                        : ask("clear")
                    }
                  >
                    {label(confirm === "clear" ? "confirmClear" : "clear")}
                  </button>
                  {confirm === "clear" && (
                    <button type="button" className="btn btn-secondary btn-xs" onClick={() => ask("")}>
                      {t("app.cancel")}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
