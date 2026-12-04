import { Kysely, PostgresDialect } from 'kysely';
import { Pool, types } from 'pg';
import { Database } from './schema';

// int8 (20) -> number: payment amounts are minor-unit integers well below 2^53.
types.setTypeParser(20, (value) => Number(value));

export function createDatabase(databaseUrl: string, poolSize = 20): Kysely<Database> {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString: databaseUrl, max: poolSize }),
    }),
  });
}
