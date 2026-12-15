import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

// schema.sql creates a new database; migrations/ upgrade the live one. The two
// have to agree, or a fresh install and the live nagbot-eu quietly differ: a
// column added to schema.sql without a migration is missing on the live
// database until a write to it fails there. The live database started from the
// schema as it stood before migrations/0001, so that schema plus every
// migration, in order, must come out as schema.sql.
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

function shape(db) {
  const out = {};
  const objects = db.prepare(
    "SELECT name, type, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all();
  for (const o of objects) {
    if (o.type === 'table') {
      out[`table ${o.name}`] = db.prepare(`PRAGMA table_info(${o.name})`).all()
        .map((c) => `${c.name} ${c.type}${c.notnull ? ' NOT NULL' : ''}`
          + `${c.dflt_value != null ? ` DEFAULT ${c.dflt_value}` : ''}${c.pk ? ' PK' : ''}`)
        .sort();
    } else if (o.type === 'index') {
      out[`index ${o.name}`] = String(o.sql || '').replace(/\s+/g, ' ').replace(/IF NOT EXISTS /i, '');
    }
  }
  return out;
}

describe('schema.sql and migrations/', () => {
  it('describe the same database', () => {
    const migrated = new DatabaseSync(':memory:');
    migrated.exec(read('./fixtures/schema-before-migrations.sql'));
    const dir = new URL('../migrations/', import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      migrated.exec(readFileSync(new URL(file, dir), 'utf8'));
    }
    const fresh = new DatabaseSync(':memory:');
    fresh.exec(read('../schema.sql'));
    expect(shape(migrated)).toEqual(shape(fresh));
  });

  it('numbers the migrations in order, with no gaps or repeats', () => {
    const numbers = readdirSync(new URL('../migrations/', import.meta.url))
      .filter((f) => f.endsWith('.sql')).sort().map((f) => Number(f.slice(0, 4)));
    expect(numbers).toEqual(numbers.map((_, i) => i + 1));
  });
});
