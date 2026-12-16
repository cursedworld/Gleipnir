import React, { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../store/appStore";

export const Sidebar: React.FC = () => {
  const { t } = useTranslation();
  const conversations = useAppStore((s) => s.conversations);
  const activeConversation = useAppStore((s) => s.activeConversation);
  const isRunning = useAppStore((s) => s.isRunning);
  const newChat = useAppStore((s) => s.newChat);
  const selectChat = useAppStore((s) => s.selectChat);
  const renameChat = useAppStore((s) => s.renameChat);
  const deleteChat = useAppStore((s) => s.deleteChat);
  const setWorkspace = useAppStore((s) => s.setWorkspace);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");

  const handlePickWorkspace = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        defaultPath: activeConversation.workspacePath || undefined,
      });
      if (typeof selected === "string" && selected) {
        await setWorkspace(selected);
      }
    } catch (err) {
      console.error("Failed to open folder dialog:", err);
    }
  };

  const commitRename = async (id: string) => {
    if (editTitle.trim()) {
      await renameChat(id, editTitle.trim());
    }
    setEditingId(null);
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <div className="brand">
          <span className="brand-mark">G</span>
          <span className="brand-name">{t("app.title")}</span>
        </div>
        <button
          className="btn btn-primary btn-sm"
          disabled={isRunning}
          onClick={() => void newChat()}
        >
          + {t("app.newChat")}
        </button>
      </div>

      <div className="sidebar-section">
        <div className="section-label">{t("app.workspace")}</div>
        <div className="workspace-box" title={activeConversation.workspacePath}>
          <span className="workspace-path">{activeConversation.workspacePath}</span>
        </div>
        <button className="btn btn-secondary btn-full btn-sm" onClick={() => void handlePickWorkspace()}>
          {t("app.pickWorkspace")}
        </button>
      </div>

      <div className="sidebar-chats">
        <div className="section-label">{t("app.chats")}</div>
        {conversations.length === 0 ? (
          <div className="empty-hint">{t("app.noChats")}</div>
        ) : (
          <ul className="chat-list">
            {conversations.map((c) => {
              const isActive = c.id === activeConversation.id;
              return (
                <li key={c.id} className={`chat-item ${isActive ? "active" : ""}`}>
                  {editingId === c.id ? (
                    <input
                      className="inline-input"
                      value={editTitle}
                      autoFocus
                      onChange={(e) => setEditTitle(e.target.value)}
                      onBlur={() => void commitRename(c.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void commitRename(c.id);
                        if (e.key === "Escape") setEditingId(null);
                      }}
                    />
                  ) : (
                    <>
                      <button
                        className="chat-item-btn"
                        disabled={isRunning}
                        onClick={() => void selectChat(c.id)}
                        title={c.title}
                      >
                        {c.title}
                      </button>
                      <div className="chat-item-actions">
                        <button
                          className="icon-btn"
                          title={t("app.rename")}
                          onClick={() => {
                            setEditingId(c.id);
                            setEditTitle(c.title);
                          }}
                        >
                          ✎
                        </button>
                        <button
                          className="icon-btn danger"
                          title={t("app.delete")}
                          disabled={isRunning && isActive}
                          onClick={() => void deleteChat(c.id)}
                        >
                          ×
                        </button>
                      </div>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="sidebar-footer">
        <button className="btn btn-secondary btn-full" onClick={() => setSettingsOpen(true)}>
          ⚙ {t("app.settings")}
        </button>
      </div>
    </aside>
  );
};
