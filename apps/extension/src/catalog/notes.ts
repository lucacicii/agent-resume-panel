export type { NoteRecord, NoteDirectoryRecord } from "@agent-resume/core/extension";
export {
  listAllNotes,
  getNoteById,
  getNoteByRelPath,
  listSessionNotes,
  listProjectNotes,
  listAllNoteDirectories,
  getNoteDirectoryByRelDir,
  upsertNoteRecord,
  deleteNoteRecord,
  deleteNotesByRelPaths,
  loadSessionNoteFlags,
  loadProjectNoteFlags,
  getCatalogMeta,
  setCatalogMeta,
  listLegacySessionNotes,
  listLegacyProjectNotes
} from "@agent-resume/core/extension";
