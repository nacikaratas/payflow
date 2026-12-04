import path from 'node:path';
import { runner } from 'node-pg-migrate';

/** Applies all pending SQL migrations from ./migrations. */
export async function migrateUp(databaseUrl: string, log: (msg: string) => void = () => undefined) {
  return runner({
    databaseUrl,
    dir: path.resolve(__dirname, '../../../migrations'),
    direction: 'up',
    migrationsTable: 'pgmigrations',
    log,
    logger: { debug: () => undefined, info: log, warn: log, error: log },
  });
}
