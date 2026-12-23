import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * One crew per state folder. The lock is a SQLite exclusive transaction: the operating system drops
 * it when its process dies, however it dies, so a restart is never blocked by a dead crew.
 */
export function lockState(stateDir: string): () => void {
  mkdirSync(stateDir, { recursive: true });
  const db = new DatabaseSync(join(stateDir, "crew.lock"));
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    throw new Error(`another crew is using ${stateDir}`, { cause: error });
  }
  return () => db.close();
}
