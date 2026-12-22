import { canRead } from "./access.js";
import type { LogEntry, Proposal, SearchQuery, Storage } from "./interfaces.js";
import { keywordSearch } from "./search.js";
import type { Note } from "./types.js";

/** Keeps everything in memory. For tests and trials; nothing survives the process. */
export function memoryStorage(): Storage {
  const notes = new Map<string, Note>();
  const history = new Map<string, Note[]>();
  const proposals = new Map<string, Proposal>();
  const log: LogEntry[] = [];
  const operations = new Map<string, string>();
  const copy = <T>(v: T): T => structuredClone(v);
  return {
    async get(id) {
      const n = notes.get(id);
      return n && copy(n);
    },
    async list() {
      return [...notes.values()].map(copy);
    },
    async create(note, operation) {
      if (operation && operations.has(operation.key)) return false;
      if (notes.has(note.id)) throw new Error(`note ${note.id} already exists`);
      notes.set(note.id, copy(note));
      if (operation) operations.set(operation.key, operation.result);
      return true;
    },
    async update(note, expectedVersion) {
      const current = notes.get(note.id);
      if (!current || current.version !== expectedVersion) return false;
      history.set(note.id, [...(history.get(note.id) ?? []), current]);
      notes.set(note.id, copy(note));
      return true;
    },
    async delete(id) {
      notes.delete(id);
      history.delete(id);
    },
    async versions(id) {
      return (history.get(id) ?? []).map(copy);
    },
    async createProposal(p) {
      if (proposals.has(p.id)) throw new Error(`proposal ${p.id} already exists`);
      proposals.set(p.id, copy(p));
    },
    async getProposal(id) {
      const p = proposals.get(id);
      return p && copy(p);
    },
    async listProposals() {
      return [...proposals.values()].map(copy);
    },
    async updateProposal(p) {
      proposals.set(p.id, copy(p));
    },
    async appendLog(entry) {
      log.push(copy(entry));
    },
    async readLog() {
      return log.map(copy);
    },
    async getOperation(key) {
      return operations.get(key);
    },
    async putOperation(key, result) {
      operations.set(key, result);
    },
    async search(query: SearchQuery) {
      const readers = query.readers.map((r) => new Set(r));
      const visible = [...notes.values()].filter((n) => canRead(n.audience, readers));
      return keywordSearch(
        visible.map((note) => ({ note })),
        query.text,
        query.limit,
      );
    },
  };
}
