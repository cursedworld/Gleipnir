import type { HostBridge } from "./bridge";

export interface FileDraft {
  path: string;
  content: string;
  original: string;
  bom: boolean;
}

/** Keep only unsaved buffers alive while the editor is unmounted. */
export class FileDrafts {
  private readonly drafts = new Map<string, FileDraft>();
  private readonly saving = new Set<string>();

  async open(bridge: HostBridge, path: string): Promise<FileDraft> {
    const draft = this.drafts.get(path);
    if (draft) return draft;
    const { content, has_bom } = await bridge.fsReadText(path);
    return this.drafts.get(path) ?? { path, content, original: content, bom: !!has_bom };
  }

  edit(file: FileDraft, content: string): FileDraft {
    const updated = { ...file, content };
    if (content === file.original && !this.saving.has(file.path)) this.drafts.delete(file.path);
    else this.drafts.set(file.path, updated);
    return updated;
  }

  async reload(bridge: HostBridge, file: FileDraft): Promise<FileDraft> {
    const { content, has_bom } = await bridge.fsReadText(file.path);
    const current = this.drafts.get(file.path);
    // Keep any edits made while the file was being read.
    if (current && current !== file) return current;
    this.drafts.delete(file.path);
    return { path: file.path, content, original: content, bom: !!has_bom };
  }

  async save(bridge: HostBridge, file: FileDraft, conflict: string): Promise<FileDraft> {
    const { path, content, original, bom } = file;
    if (content === original || this.saving.has(path)) return file;
    this.saving.add(path);
    try {
      const disk = await bridge.fsReadText(path);
      if (disk.content !== original || !!disk.has_bom !== bom) throw new Error(conflict);
      await bridge.fsWriteText(path, (bom ? "\uFEFF" : "") + content, true, false, true);
      const current = this.drafts.get(path) ?? file;
      const saved = { ...current, original: content };
      if (current.content === content) this.drafts.delete(path);
      else this.drafts.set(path, saved);
      return saved;
    } finally {
      this.saving.delete(path);
    }
  }
}
