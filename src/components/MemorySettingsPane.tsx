import {ProjectNotes} from "./ProjectNotes";
import { openExperience } from "../core/experience";
import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { estimateTokens } from "../core/llm";
import {
  MAX_CHAT_MEMORY_CHARS,
  MAX_GLOBAL_MEMORY_CHARS,
  MAX_LESSONS_PER_FILE,
  MAX_PROJECT_MEMORY_CHARS,
  type DistilledLesson,
} from "../core/memory";
import { useAppStore } from "../store/appStore";

type MemorySubTab = "notes" | "project" | "chat" | "lessons" | "global";

interface CandidateRow extends DistilledLesson {
  selected: boolean;
}

export const MemorySettingsPane: React.FC = () => {
  const { t } = useTranslation();
  const memoryBundle = useAppStore((s) => s.memoryBundle);
  const activeConversation = useAppStore((s) => s.activeConversation);
  const autoLearnEnabled = useAppStore((s) => s.settings.memory.autoLearnEnabled);
  const modelReady = useAppStore((s) => s.modelStatus.state === "ready");
  const isRunning = useAppStore((s) => s.isRunning);

  const reloadMemory = useAppStore((s) => s.reloadMemory);
  const saveProjectMemory = useAppStore((s) => s.saveProjectMemory);
  const saveGlobalMemory = useAppStore((s) => s.saveGlobalMemory);
  const saveChatPinnedMemory = useAppStore((s) => s.saveChatPinnedMemory);
  const addManualLesson = useAppStore((s) => s.addManualLesson);
  const deleteLesson = useAppStore((s) => s.deleteLesson);
  const setAutoLearnEnabled = useAppStore((s) => s.setAutoLearnEnabled);
  const extractLessonsFromActiveChat = useAppStore((s) => s.extractLessonsFromActiveChat);

  const bridge = useAppStore(s => s.bridge);
  const [experience, setExperience] = useState<Awaited<ReturnType<typeof openExperience>>>();
  const [experienceError, setExperienceError] = useState(false);
  const [experienceBusy, setExperienceBusy] = useState(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);
  useEffect(() => {
    let live = true;
    setExperience(undefined);
    setExperienceError(false);
    if (!isRunning && activeConversation.workspacePath) {
      void openExperience(bridge,activeConversation.workspacePath)
        .then(book => { if (live) setExperience(book); })
        .catch(() => { if (live) setExperienceError(true); });
    }
    return () => { live = false; };
  }, [bridge, activeConversation.workspacePath, isRunning]);

  const [subTab, setSubTab] = useState<MemorySubTab>("project");
  const [projectDraft, setProjectDraft] = useState("");
  const [chatDraft, setChatDraft] = useState("");
  const [globalDraft, setGlobalDraft] = useState("");
  const [writeError,setWriteError]=useState("");
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  // Manual lesson form
  const [newScope, setNewScope] = useState<"project" | "global">("project");
  const [newTopic, setNewTopic] = useState("");
  const [newText, setNewText] = useState("");

  // Distillation from active chat
  const [extracting, setExtracting] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<CandidateRow[] | null>(null);

  useEffect(() => {
    void reloadMemory();
  }, [reloadMemory]);

  useEffect(() => {
    if (memoryBundle) setProjectDraft(memoryBundle.projectContent);
  }, [memoryBundle?.projectPath, memoryBundle?.projectContent]);
  useEffect(() => {
    if (memoryBundle) setGlobalDraft(memoryBundle.globalContent);
  }, [memoryBundle?.globalContent]);
  useEffect(() => {
    if (memoryBundle) setChatDraft(memoryBundle.chatPinned);
  }, [memoryBundle?.chatPinned]);

  const guardWrite=(promise:Promise<void>)=>{
    setWriteError("");
    void promise.catch(e=>setWriteError(String(e)));
  };
  const flashSaved = (msg: string) => {
    setSavedNotice(msg);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => {
      savedTimerRef.current = null;
      setSavedNotice((cur) => (cur === msg ? null : cur));
    }, 2200);
  };

  const handleSaveProject = async () => {
    await saveProjectMemory(projectDraft);
    flashSaved(t("memory.saved"));
  };

  const handleSaveChat = async () => {
    await saveChatPinnedMemory(chatDraft);
    flashSaved(t("memory.saved"));
  };

  const handleSaveGlobal = async () => {
    await saveGlobalMemory(globalDraft);
    flashSaved(t("memory.saved"));
  };

  const handleAddLesson = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newText.trim()) return;
    await addManualLesson(newScope, newTopic.trim() || "general", newText.trim());
    setNewText("");
    setNewTopic("");
    flashSaved(t("memory.lessonAdded"));
  };

  const handleExtractLessons = async () => {
    setExtracting(true);
    setExtractError(null);
    setCandidates(null);
    try {
      const found = await extractLessonsFromActiveChat();
      setCandidates(found.map((item) => ({ ...item, selected: true })));
    } catch (err) {
      setExtractError(err instanceof Error ? err.message : String(err));
    } finally {
      setExtracting(false);
    }
  };

  const handleSaveCandidates = async () => {
    if (!candidates) return;
    const chosen = candidates.filter((c) => c.selected && c.text.trim());
    for (const c of chosen) {
      await addManualLesson(c.scope, c.topic, c.text);
    }
    setCandidates(null);
    if (chosen.length > 0) {
      flashSaved(t("memory.lessonsSavedCount", { count: chosen.length }));
    }
  };

  if (!memoryBundle || memoryBundle.readErrors.length) {
    return (
      <div className="memory-pane">
        <pre role="alert">{memoryBundle?.readErrors.join("\n")}</pre>
        <button className="btn" onClick={() => void reloadMemory()}>{t("app.refresh")}</button>
        {memoryBundle?.readErrors.length?<ProjectNotes key={activeConversation.workspacePath} workspace={activeConversation.workspacePath}/>:null}
      </div>
    );
  }

  const projectLessons = memoryBundle?.projectLessons ?? [];
  const globalLessons = memoryBundle?.globalLessons ?? [];
  const totalLessonsCount = projectLessons.length + globalLessons.length;
  const canExtract =
    modelReady &&
    !isRunning &&
    !extracting &&
    activeConversation.messages.filter((m) => m.role !== "system").length >= 2;

  return (
    <div className="memory-pane">
      <div className="memory-intro">
        <span>{t("memory.subtitle")}</span>
        {memoryBundle && (
          <span className="mono muted">
            {memoryBundle.totalTokens.toLocaleString()} tok
          </span>
        )}
      </div>

      <div className="memory-subtabs">
        <button type="button" className={"preset-pill "+(subTab==="notes"?"active":"")} onClick={()=>setSubTab("notes")}>{t("notes.title")}</button>
        <button
          type="button"
          className={`preset-pill ${subTab === "project" ? "active" : ""}`}
          onClick={() => setSubTab("project")}
        >
          {t("memory.tabProject")}
        </button>
        <button
          type="button"
          className={`preset-pill ${subTab === "chat" ? "active" : ""}`}
          onClick={() => setSubTab("chat")}
        >
          {t("memory.tabChat")}
        </button>
        <button
          type="button"
          className={`preset-pill ${subTab === "lessons" ? "active" : ""}`}
          onClick={() => setSubTab("lessons")}
        >
          {t("memory.tabLessons")}
          {totalLessonsCount > 0 ? ` (${totalLessonsCount})` : ""}
        </button>
        <button
          type="button"
          className={`preset-pill ${subTab === "global" ? "active" : ""}`}
          onClick={() => setSubTab("global")}
        >
          {t("memory.tabGlobal")}
        </button>
      </div>

      {subTab==="notes"&&<ProjectNotes key={activeConversation.workspacePath} workspace={activeConversation.workspacePath}/>}
      {writeError&&<div role="alert">{writeError} <button type="button" className="btn btn-secondary btn-xs" onClick={()=>{setWriteError("");void reloadMemory();}}>{t("app.refresh")}</button></div>}
      {savedNotice && <div className="memory-toast">{savedNotice}</div>}

      {subTab === "project" && (
        <div className="memory-section">
          <div className="memory-meta-row">
            <span className="mono muted truncate" title={memoryBundle?.projectPath || ""}>
              {memoryBundle?.projectPath || "GLEIPNIR.md"}
            </span>
            <span
              className={`mono ${
                projectDraft.length > MAX_PROJECT_MEMORY_CHARS ? "memory-over" : "muted"
              }`}
            >
              {projectDraft.length.toLocaleString()} / {MAX_PROJECT_MEMORY_CHARS.toLocaleString()}{" "}
              ({estimateTokens(projectDraft)} tok)
            </span>
          </div>
          <textarea
            className="text-input mono memory-textarea"
            rows={11}
            placeholder={t("memory.projectPlaceholder")}
            value={projectDraft}
            onChange={(e) => setProjectDraft(e.target.value)}
          />
          <div className="memory-actions-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isRunning}
              onClick={() => guardWrite(handleSaveProject())}
            >
              {t("memory.saveProject")}
            </button>
            {memoryBundle?.compatPath && (
              <details className="memory-compat-box">
                <summary className="muted">
                  {t("memory.compatDetected", {
                    file: memoryBundle.files.find(item => item.id === "compat")?.label ?? memoryBundle.compatPath.split(/[\\/]/).pop() ?? "CLAUDE.md",
                  })}
                </summary>
                <pre className="code-pre memory-compat-pre">{memoryBundle.compatContent}</pre>
              </details>
            )}
          </div>
        </div>
      )}

      {subTab === "chat" && (
        <div className="memory-section">
          <div className="memory-meta-row">
            <span className="muted truncate" title={activeConversation.title}>
              {t("memory.chatScopeHint", { title: activeConversation.title })}
            </span>
            <span
              className={`mono ${
                chatDraft.length > MAX_CHAT_MEMORY_CHARS ? "memory-over" : "muted"
              }`}
            >
              {chatDraft.length.toLocaleString()} / {MAX_CHAT_MEMORY_CHARS.toLocaleString()} ({estimateTokens(chatDraft)} tok)
            </span>
          </div>
          <textarea
            className="text-input mono memory-textarea"
            rows={10}
            placeholder={t("memory.chatPlaceholder")}
            value={chatDraft}
            onChange={(e) => setChatDraft(e.target.value)}
          />
          <div className="memory-actions-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isRunning}
              onClick={() => guardWrite(handleSaveChat())}
            >
              {t("memory.saveChat")}
            </button>
          </div>
        </div>
      )}

      {subTab === "lessons" && (
        <div className="memory-section">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={autoLearnEnabled}
              disabled={isRunning}
              onChange={(e) => guardWrite(setAutoLearnEnabled(e.target.checked))}
            />
            <span>{t("memory.autoLearnToggle")}</span>
          </label>
          <div className="memory-hint">{t("memory.autoLearnDesc")}</div>

          <div className="memory-hint">{t("experience.info")}</div>
          {experienceError && <span role="alert">{t("experience.error")}</span>}
          {experience && experience.entries.length > 0 && (
            <details className="memory-compat-box">
              <summary>{t("experience.title")}</summary>
              {experience.entries.map(item => <div key={item.key}>{t(`experience.${item.key}`)} · {item.count}{" "}
              <button className="btn btn-secondary btn-xs" type="button" disabled={isRunning || experienceBusy}
                onClick={()=>{
                  if (isRunning || experienceBusy) return;
                  setExperienceError(false);
                  setExperienceBusy(true);
                  void experience.forget(item.key)
                    .then(()=>openExperience(bridge,activeConversation.workspacePath))
                    .then(setExperience)
                    .catch(()=>setExperienceError(true))
                    .finally(()=>setExperienceBusy(false));
                }}>{t("notes.delete")}</button></div>)}
              <button type="button" className="btn btn-secondary btn-sm" disabled={isRunning || experienceBusy}
                onClick={() => {
                  if (isRunning || experienceBusy) return;
                  setExperienceError(false);
                  setExperienceBusy(true);
                  void experience.clear()
                    .then(() => setExperience(undefined), () => setExperienceError(true))
                    .finally(() => setExperienceBusy(false));
                }}>
                {t("experience.clear")}
              </button>
            </details>
          )}
          <div className="memory-extract-bar">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={!canExtract}
              onClick={() => void handleExtractLessons()}
            >
              {extracting ? t("memory.extracting") : `✦ ${t("memory.extractFromChat")}`}
            </button>
            <span className="muted memory-cap-note">
              {t("memory.lessonsCap", { max: MAX_LESSONS_PER_FILE })}
            </span>
          </div>

          {extractError && <div className="notice-bar notice-error">{extractError}</div>}

          {candidates !== null && (
            <div className="memory-candidates">
              <div className="memory-candidates-head">
                <strong>{t("memory.candidatesTitle")}</strong>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setCandidates(null)}
                >
                  ×
                </button>
              </div>
              {candidates.length === 0 ? (
                <div className="muted">{t("memory.noNewLessons")}</div>
              ) : (
                <>
                  {candidates.map((cand, idx) => (
                    <div key={idx} className="memory-candidate-row">
                      <input
                        type="checkbox"
                        checked={cand.selected}
                        onChange={(e) =>
                          setCandidates((prev) =>
                            prev
                              ? prev.map((r, i) =>
                                  i === idx ? { ...r, selected: e.target.checked } : r,
                                )
                              : prev,
                          )
                        }
                      />
                      <select
                        className="ctx-inline-select"
                        value={cand.scope}
                        onChange={(e) =>
                          setCandidates((prev) =>
                            prev
                              ? prev.map((r, i) =>
                                  i === idx
                                    ? { ...r, scope: e.target.value as "project" | "global" }
                                    : r,
                                )
                              : prev,
                          )
                        }
                      >
                        <option value="project">{t("memory.scopeProject")}</option>
                        <option value="global">{t("memory.scopeGlobal")}</option>
                      </select>
                      <input
                        className="text-input memory-cand-input"
                        value={cand.text}
                        onChange={(e) =>
                          setCandidates((prev) =>
                            prev
                              ? prev.map((r, i) =>
                                  i === idx ? { ...r, text: e.target.value } : r,
                                )
                              : prev,
                          )
                        }
                      />
                    </div>
                  ))}
                  <div className="btn-row">
                    <button
                      type="button"
                      className="btn btn-primary btn-xs"
                      disabled={isRunning}
                      onClick={() => guardWrite(handleSaveCandidates())}
                    >
                      {t("memory.saveSelected")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={() => setCandidates(null)}
                    >
                      {t("app.cancel")}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          <form className="memory-add-lesson" onSubmit={(e) => guardWrite(handleAddLesson(e))}>
            <select
              className="text-input memory-scope-select"
              value={newScope}
              onChange={(e) => setNewScope(e.target.value as "project" | "global")}
            >
              <option value="project">{t("memory.scopeProject")}</option>
              <option value="global">{t("memory.scopeGlobal")}</option>
            </select>
            <input
              className="text-input memory-topic-input"
              placeholder={t("memory.topicPlaceholder")}
              value={newTopic}
              onChange={(e) => setNewTopic(e.target.value)}
            />
            <input
              className="text-input memory-rule-input"
              placeholder={t("memory.lessonPlaceholder")}
              value={newText}
              onChange={(e) => setNewText(e.target.value)}
            />
            <button type="submit" className="btn btn-secondary btn-sm" disabled={isRunning || !newText.trim()}>
              +
            </button>
          </form>

          <div className="memory-lessons-groups">
            <div className="memory-lesson-group">
              <div className="memory-group-title">
                {t("memory.projectLessons")} ({projectLessons.length})
              </div>
              {projectLessons.length === 0 ? (
                <div className="memory-empty">{t("memory.noLessonsYet")}</div>
              ) : (
                projectLessons.map((l) => (
                  <div key={l.id} className="memory-lesson-item">
                    <span className="memory-topic-pill">{l.topic}</span>
                    <span className="memory-lesson-text">{l.text}</span>
                    <button
                      type="button"
                      className="icon-btn danger"
                      title={t("app.delete")}
                      disabled={isRunning}
                      onClick={() => guardWrite(deleteLesson("project", l.rawLine))}
                    >
                      ×
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="memory-lesson-group">
              <div className="memory-group-title">
                {t("memory.globalLessons")} ({globalLessons.length})
              </div>
              {globalLessons.length === 0 ? (
                <div className="memory-empty">{t("memory.noLessonsYet")}</div>
              ) : (
                globalLessons.map((l) => (
                  <div key={l.id} className="memory-lesson-item">
                    <span className="memory-topic-pill">{l.topic}</span>
                    <span className="memory-lesson-text">{l.text}</span>
                    <button
                      type="button"
                      className="icon-btn danger"
                      title={t("app.delete")}
                      disabled={isRunning}
                      onClick={() => guardWrite(deleteLesson("global", l.rawLine))}
                    >
                      ×
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {subTab === "global" && (
        <div className="memory-section">
          <div className="memory-meta-row">
            <span className="mono muted truncate" title={memoryBundle?.globalPath || ""}>
              {memoryBundle?.globalPath || "MEMORY.md"}
            </span>
            <span
              className={`mono ${
                globalDraft.length > MAX_GLOBAL_MEMORY_CHARS ? "memory-over" : "muted"
              }`}
            >
              {globalDraft.length.toLocaleString()} / {MAX_GLOBAL_MEMORY_CHARS.toLocaleString()} ({estimateTokens(globalDraft)} tok)
            </span>
          </div>
          <textarea
            className="text-input mono memory-textarea"
            rows={11}
            placeholder={t("memory.globalPlaceholder")}
            value={globalDraft}
            onChange={(e) => setGlobalDraft(e.target.value)}
          />
          <div className="memory-actions-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isRunning}
              onClick={() => guardWrite(handleSaveGlobal())}
            >
              {t("memory.saveGlobal")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
