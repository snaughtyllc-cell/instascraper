async function ensureFilmTables(db, { isPg }) {
  const { rows } = await db.query(isPg
    ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'models'"
    : 'PRAGMA table_info(models)');
  if (!rows.some(row => row.name === 'hq_project_id')) {
    await db.query(`ALTER TABLE models ADD COLUMN ${isPg ? 'IF NOT EXISTS ' : ''}hq_project_id TEXT`);
  }
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS models_hq_project_uk
    ON models (hq_project_id) WHERE hq_project_id IS NOT NULL`);
  const now = isPg ? `TO_CHAR(NOW(), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')` : `(datetime('now'))`;
  await db.query(`CREATE TABLE IF NOT EXISTS film_reel_items (
    model_id INTEGER NOT NULL, post_id INTEGER NOT NULL, hq_item_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT ${now},
    PRIMARY KEY (model_id, post_id)
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS film_react_jobs (
    job_id ${isPg ? 'UUID' : 'TEXT'} PRIMARY KEY,
    state TEXT NOT NULL,
    error TEXT,
    payload_json TEXT,
    drive_file_id TEXT,
    created_at TEXT NOT NULL DEFAULT ${now},
    updated_at TEXT NOT NULL DEFAULT ${now}
  )`);
  const jobColumns = await db.query(isPg
    ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'film_react_jobs'"
    : 'PRAGMA table_info(film_react_jobs)');
  if (!jobColumns.rows.some(row => row.name === 'original_file_id')) {
    await db.query(`ALTER TABLE film_react_jobs ADD COLUMN ${isPg ? 'IF NOT EXISTS ' : ''}original_file_id TEXT`);
  }
  await db.query(`CREATE TABLE IF NOT EXISTS film_react_refs (
    shortcode TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    error TEXT,
    duration_sec REAL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT ${now},
    updated_at TEXT NOT NULL DEFAULT ${now}
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS film_react_analysis (
    shortcode TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    analysis_json TEXT,
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT ${now},
    updated_at TEXT NOT NULL DEFAULT ${now}
  )`);
  // Preserve every accepted launch, including retries of the same shortcode, so
  // the rolling daily cap survives restarts and cannot be bypassed by failures.
  await db.query(`CREATE TABLE IF NOT EXISTS film_react_ref_attempts (
    attempt_id TEXT PRIMARY KEY,
    shortcode TEXT NOT NULL,
    created_at TEXT NOT NULL,
    started_at TEXT
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS film_react_ref_attempts_started
    ON film_react_ref_attempts (started_at)`);
}

module.exports = { ensureFilmTables };
