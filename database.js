const Database = require('better-sqlite3');
const db = new Database('users.db');

// Create users table if it doesn't exist
db.prepare(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL
  )
`).run();

// ---- AUTO-ADD NEW COLUMNS IF THEY DON'T EXIST ----
const existingCols = db.prepare(`PRAGMA table_info(users)`).all();
const colNames = existingCols.map(c => c.name);

function addColumn(name, type, defaultValue = 0) {
    if (!colNames.includes(name)) {
        db.prepare(`ALTER TABLE users ADD COLUMN ${name} ${type} DEFAULT ${defaultValue}`).run();
        console.log(`Added column: ${name}`);
    }
}

addColumn("wins", "INTEGER");
addColumn("losses", "INTEGER");
addColumn("draws", "INTEGER");
addColumn("games", "INTEGER");
addColumn("elo", "INTEGER", 800);

module.exports = db;