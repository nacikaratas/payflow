// Applies pending migrations, then starts the API. Keeps the image free of dev dependencies.
require('reflect-metadata');
const { migrateUp } = require('./dist/infrastructure/db/migrate');

migrateUp(process.env.DATABASE_URL, console.log)
  .then((applied) => {
    console.log(`Migrations applied: ${applied.length}`);
    require('./dist/main');
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
