import { loadConfig } from '../src/config';
import { migrateUp } from '../src/infrastructure/db/migrate';

migrateUp(loadConfig().DATABASE_URL, console.log)
  .then((applied) => console.log(`Applied ${applied.length} migration(s)`))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
