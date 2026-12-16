import React, { useMemo, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import gleipnirIcon from "../assets/gleipnir-icon.png";
import type { ConversationSummary } from "../core/conversations";
import { useAppStore } from "../store/appStore";

function normalizePath(p: string): string {
  return p.replace(/[\\/]+$/, "").toLowerCase();
}

function formatRelativeAge(ts: number): string {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  return `${months}mo`;
}

export const Sidebar: React.FC = () => {
  const { t } = useTranslation();
  const projects = useAppStore((s) => s.settings.projects);
  const conversations = useAppStore((s) => s.conversations);
  const activeConversation = useAppStore((s) => s.activeConversation);
  const isRunning = useAppStore((s) => s.isRunning);
  const toggleLeftSidebar = useAppStore((s) => s.toggleLeftSidebar);
  const newChat = useAppStore((s) => s.newChat);
  const selectChat = useAppStore((s) => s.selectChat);
  const renameChat = useAppStore((s) => s.renameChat);
  const deleteChat = useAppStore((s) => s.deleteChat);
  const addProject = useAppStore((s) => s.addProject);
  const removeProject = useAppStore((s) => s.removeProject);
  const selectProject = useAppStore((s) => s.selectProject);
  const openSettings = useAppStore((s) => s.openSettings);
  const openRightTab = useAppStore((s) => s.openRightTab);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});

  const filteredConversations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter((c) => c.title.toLowerCase().includes(q));
  }, [conversations, searchQuery]);

  const chatsByProject = useMemo(() => {
    const map = new Map<string, ConversationSummary[]>();
    for (const c of filteredConversations) {
      const key = normalizePath(c.workspacePath || "");
      const arr = map.get(key) ?? [];
      arr.push(c);
      map.set(key, arr);
    }
    return map;
  }, [filteredConversations]);

  const handleAddProject = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        defaultPath: activeConversation.workspacePath || undefined,
      });
      if (typeof selected === "string" && selected) {
        await addProject(selected);
      }
    } catch (err) {
      console.error("Failed to pick project folder:", err);
    }
  };

  const commitRename = async (id: string) => {
    if (editTitle.trim()) {
      await renameChat(id, editTitle.trim());
    }
    setEditingId(null);
  };

  const activeWsNorm = normalizePath(activeConversation.workspacePath || "");

  return (
    <aside className="sidebar">
      <div className="sidebar-top">
        <div className="sidebar-brand">
          <img src={gleipnirIcon} alt="Gleipnir" className="brand-logo" />
          <span className="brand-name">{t("app.title")}</span>
        </div>
        <div className="sidebar-top-actions">
          <button
            className="icon-btn"
            title={t("app.searchChats")}
            onClick={() => {
              setSearchOpen((v) => !v);
              if (searchOpen) setSearchQuery("");
            }}
          >
            ⌕
          </button>
          <button
            className="icon-btn"
            title={t("app.toggleSidebar")}
            onClick={toggleLeftSidebar}
          >
            ◧
          </button>
        </div>
      </div>

      <div className="sidebar-primary">
        <button
          className="btn-new-chat"
          disabled={isRunning}
          onClick={() => void newChat()}
        >
          <span className="plus-sign">+</span>
          <span>{t("app.newChat")}</span>
        </button>

        {searchOpen && (
          <input
            className="sidebar-search-input"
            placeholder={t("app.searchChats")}
            value={searchQuery}
            autoFocus
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        )}

        <nav className="sidebar-nav">
          <button className="nav-item" onClick={() => openSettings("skills")}>
            <span className="nav-icon">⊞</span>
            <span>{t("app.pluginsSkills")}</span>
          </button>
          <button className="nav-item" onClick={() => openSettings("mcp")}>
            <span className="nav-icon">☍</span>
            <span>{t("app.mcpNav")}</span>
          </button>
          <button className="nav-item" onClick={() => openRightTab("model")}>
            <span className="nav-icon">◉</span>
            <span>{t("app.modelNav")}</span>
          </button>
        </nav>
      </div>

      <div className="sidebar-projects">
        <div className="projects-header">
          <span className="section-label">{t("app.projects")}</span>
          <button
            className="icon-btn"
            title={t("app.addProject")}
            disabled={isRunning}
            onClick={() => void handleAddProject()}
          >
            +
          </button>
        </div>

        <div className="projects-scroll">
          {projects.map((proj) => {
            const key = normalizePath(proj.path);
            const chats = chatsByProject.get(key) ?? [];
            const isCollapsed = Boolean(collapsedProjects[proj.id]) && !searchQuery.trim();
            const isCurrentProject = key === activeWsNorm;

            return (
              <div key={proj.id} className="project-group">
                <div className={`project-row ${isCurrentProject ? "current" : ""}`}>
                  <button
                    className="project-row-btn"
                    title={proj.path}
                    onClick={() => {
                      setCollapsedProjects((prev) => ({ ...prev, [proj.id]: !prev[proj.id] }));
                      void selectProject(proj.path);
                    }}
                  >
                    <span className="folder-icon">{isCollapsed ? "▸" : "▾"}</span>
                    <span className="folder-glyph">📁</span>
                    <span className="truncate">{proj.name}</span>
                  </button>
                  <div className="row-hover-actions">
                    <button
                      className="icon-btn"
                      title={t("app.newChatInProject")}
                      disabled={isRunning}
                      onClick={() => void newChat(proj.path)}
                    >
                      +
                    </button>
                    {projects.length > 1 && (
                      <button
                        className="icon-btn danger"
                        title={t("app.removeProject")}
                        onClick={() => void removeProject(proj.id)}
                      >
                        ×
                      </button>
                    )}
                  </div>
                </div>

                {!isCollapsed && chats.length > 0 && (
                  <ul className="chat-list">
                    {chats.map((c) => {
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
                                <span className="truncate">{c.title}</span>
                                <span className="chat-age">{formatRelativeAge(c.updatedAt)}</span>
                              </button>
                              <div className="row-hover-actions">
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
            );
          })}
        </div>
      </div>

      <div className="sidebar-footer">
        <button className="nav-item footer-settings" onClick={() => openSettings("model")}>
          <span className="nav-icon">⚙</span>
          <span>{t("app.settings")}</span>
        </button>
      </div>
    </aside>
  );
};
