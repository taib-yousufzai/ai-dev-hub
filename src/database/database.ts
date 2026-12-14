import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export class Database {
  private readonly connection: DatabaseSync;

  constructor(databasePath: string) {
    mkdirSync(dirname(databasePath), { recursive: true });

    this.connection = new DatabaseSync(databasePath);

    this.connection.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
  }

  get db(): DatabaseSync {
    return this.connection;
  }

  close(): void {
    this.connection.close();
  }
}
