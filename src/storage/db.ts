import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { classifySender } from './senders.js'
import { answerPhrase, answerPrefix } from '../shared/protocol.js'

const normalizedMessageTextSql =
  "char(10) || replace(replace(replace(replace(replace(replace(text, char(13), ''), char(9), ' '), '*', ''), '_', ''), '  ', ' '), '  ', ' ')"

const needsAnswerSql = `role='assistant' AND (
  instr(${normalizedMessageTextSql}, char(10) || '${answerPhrase}') > 0
  OR instr(${normalizedMessageTextSql}, char(10) || ' ${answerPhrase}') > 0
  OR instr(${normalizedMessageTextSql}, char(10) || '${answerPhrase.replace('❓ ', '❓')}') > 0
  OR instr(${normalizedMessageTextSql}, char(10) || '# ${answerPhrase}') > 0
  OR instr(${normalizedMessageTextSql}, char(10) || '## ${answerPhrase}') > 0
  OR instr(${normalizedMessageTextSql}, char(10) || '### ${answerPhrase}') > 0
)`

const migrations: (string | ((db: DatabaseSync) => void))[] = [`
  CREATE TABLE chats (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, owner TEXT NOT NULL,
    profile_id TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE session_segments (
    id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), driver TEXT NOT NULL DEFAULT 'agy',
    profile_id TEXT NOT NULL, native_id TEXT, model TEXT, source_id TEXT UNIQUE,
    created_at INTEGER NOT NULL, writable INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX segments_chat ON session_segments(chat_id, id);
  CREATE TABLE chat_aliases (
    alias TEXT NOT NULL, chat_id TEXT NOT NULL REFERENCES chats(id), PRIMARY KEY(alias, chat_id)
  );
  CREATE TABLE messages (
    row_id INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    chat_id TEXT NOT NULL REFERENCES chats(id), segment_id INTEGER REFERENCES session_segments(id),
    author TEXT, role TEXT NOT NULL CHECK(role IN ('user','assistant')), text TEXT NOT NULL,
    quote_id TEXT REFERENCES messages(id), quote_text TEXT, source_key TEXT,
    created_at INTEGER NOT NULL, UNIQUE(chat_id, source_key)
  );
  CREATE INDEX messages_chat_page ON messages(chat_id, created_at, row_id);
  CREATE TABLE attachments (
    id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, ext TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL
  );
  CREATE TABLE attachment_owners (
    id TEXT NOT NULL REFERENCES attachments(id), owner TEXT NOT NULL, PRIMARY KEY(id, owner)
  );
  CREATE TABLE message_attachments (
    message_id TEXT NOT NULL REFERENCES messages(id), id TEXT NOT NULL REFERENCES attachments(id),
    position INTEGER NOT NULL, PRIMARY KEY(message_id, id)
  );
  CREATE INDEX attachment_messages ON message_attachments(id, message_id);
  CREATE TABLE queue_items (
    position INTEGER PRIMARY KEY, ticket TEXT NOT NULL UNIQUE,
    chat_id TEXT NOT NULL REFERENCES chats(id), author TEXT NOT NULL, client_id TEXT NOT NULL,
    message_id TEXT NOT NULL UNIQUE REFERENCES messages(id), input_hash TEXT NOT NULL, metadata TEXT,
    status TEXT NOT NULL, outcome TEXT NOT NULL DEFAULT 'pending',
    native_id TEXT, attempt INTEGER NOT NULL DEFAULT 0, started_at INTEGER,
    finished_at INTEGER, retry_safe INTEGER NOT NULL DEFAULT 0, UNIQUE(chat_id, author, client_id)
  );
  CREATE INDEX dispatch_fifo ON queue_items(chat_id, status, position);
  CREATE INDEX queue_active ON queue_items(chat_id, finished_at) WHERE started_at IS NOT NULL;
  CREATE TABLE drafts (
    user_id TEXT NOT NULL, chat_id TEXT NOT NULL REFERENCES chats(id),
    revision INTEGER NOT NULL, text TEXT NOT NULL, quote_id TEXT, quote_text TEXT,
    attachments TEXT NOT NULL, PRIMARY KEY(user_id, chat_id)
  );
  CREATE TABLE delegates (
    chat_id TEXT NOT NULL REFERENCES chats(id), id TEXT NOT NULL, title TEXT NOT NULL,
    status TEXT NOT NULL, message_id TEXT, started_at INTEGER NOT NULL, finished_at INTEGER, detail TEXT,
    PRIMARY KEY(chat_id, id)
  );
  CREATE TABLE goals (
    chat_id TEXT PRIMARY KEY REFERENCES chats(id), text TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL REFERENCES chats(id),
    type TEXT NOT NULL, payload TEXT NOT NULL, audience TEXT, at INTEGER NOT NULL
  );
  CREATE TABLE import_cursors (
    source_id TEXT PRIMARY KEY, inode TEXT NOT NULL, offset INTEGER NOT NULL, fingerprint TEXT NOT NULL
  );
  CREATE TABLE user_chats (
    user_id TEXT NOT NULL, chat_id TEXT NOT NULL REFERENCES chats(id),
    seen_at INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id, chat_id)
  );
  CREATE TABLE chat_usage (
    chat_id TEXT PRIMARY KEY REFERENCES chats(id), used INTEGER NOT NULL,
    context_limit INTEGER, updated_at INTEGER NOT NULL
  );
`, `ALTER TABLE chats ADD COLUMN effort TEXT;`, `
  ALTER TABLE chats ADD COLUMN selected_model TEXT;
  ALTER TABLE session_segments ADD COLUMN selected_model TEXT;
  ALTER TABLE session_segments ADD COLUMN carry_text TEXT;
  ALTER TABLE session_segments ADD COLUMN carry_sent INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX messages_segment_page ON messages(segment_id, created_at, row_id);
`, `
  CREATE TABLE folders (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL, UNIQUE(owner, name)
  );
  ALTER TABLE chats ADD COLUMN folder TEXT REFERENCES folders(id) ON DELETE SET NULL;
  ALTER TABLE chats ADD COLUMN pinned_at INTEGER;
  ALTER TABLE chats ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE chats ADD COLUMN deleted_at INTEGER;
  ALTER TABLE chats ADD COLUMN queue_paused INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE user_chats ADD COLUMN last_read_seq INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX messages_chat_seq ON messages(chat_id, row_id) WHERE role='assistant';
  ALTER TABLE messages ADD COLUMN needs_answer INTEGER GENERATED ALWAYS AS (
    role='assistant' AND substr(text,1,length('${answerPrefix}'))='${answerPrefix}'
  ) VIRTUAL;
  CREATE INDEX messages_questions ON messages(chat_id, created_at, row_id) WHERE needs_answer=1;
  UPDATE user_chats SET last_read_seq=coalesce((
    SELECT max(row_id) FROM messages WHERE chat_id=user_chats.chat_id AND created_at<=user_chats.seen_at
  ), 0);
  ALTER TABLE messages ADD COLUMN tool_steps TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE queue_items ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX dispatch_priority ON queue_items(chat_id, urgent DESC, position) WHERE status='queued';
  ALTER TABLE attachments ADD COLUMN name TEXT;
`, `
  ALTER TABLE chats ADD COLUMN router_locked INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE chats ADD COLUMN cwd TEXT;
  ALTER TABLE session_segments ADD COLUMN source_prefs TEXT;
  ALTER TABLE session_segments ADD COLUMN source_resume INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE scheduled_messages (
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), owner TEXT NOT NULL,
    text TEXT NOT NULL, attachments_json TEXT NOT NULL, run_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','cancelled')),
    ticket TEXT REFERENCES queue_items(ticket), created_at INTEGER NOT NULL,
    quote_id TEXT REFERENCES messages(id), quote_text TEXT
  );
  CREATE INDEX scheduled_due ON scheduled_messages(run_at,id) WHERE status='pending';
  CREATE INDEX scheduled_chat ON scheduled_messages(chat_id,owner,run_at);
`, db => {
  for (const table of ['chats', 'folders']) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === 'sort_order')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`)
    }
  }
  if (!db.prepare('PRAGMA table_info(folders)').all().some(column => column.name === 'updated_at')) {
    db.exec('ALTER TABLE folders ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0')
  }
}, `
  ALTER TABLE import_cursors ADD COLUMN last_timestamp INTEGER;
  ALTER TABLE import_cursors ADD COLUMN initial_read_seq INTEGER;
  ALTER TABLE session_segments ADD COLUMN source_replay_offset INTEGER;
`, `
  CREATE INDEX messages_quote ON messages(quote_id) WHERE quote_id IS NOT NULL;
  CREATE INDEX scheduled_messages_quote ON scheduled_messages(quote_id) WHERE quote_id IS NOT NULL;
`, db => {
  const columns = db.prepare('PRAGMA table_info(messages)').all()
  for (const column of ['sender_kind', 'sender_label', 'sender_source']) {
    if (!columns.some(field => field.name === column)) db.exec(`ALTER TABLE messages ADD COLUMN ${column} TEXT`)
  }
  db.exec("UPDATE messages SET sender_kind='agent',sender_label='Агент' WHERE role='assistant' AND sender_kind IS NULL")
  const save = db.prepare('UPDATE messages SET sender_kind=?,sender_label=?,sender_source=? WHERE row_id=?')
  // Traverse stable row IDs and preserve the original transcript and import cursors.
  for (const row of db.prepare("SELECT row_id,text,author FROM messages WHERE role='user' AND sender_kind IS NULL ORDER BY row_id").iterate()) {
    const sender = classifySender('user', String(row.text), row.author as string | null)
    save.run(sender.senderKind, sender.senderLabel ?? null, sender.senderSource ?? null, row.row_id)
  }
}, `
  ALTER TABLE chats ADD COLUMN bridge_enabled INTEGER;
  ALTER TABLE queue_items ADD COLUMN bridge_source TEXT;
  ALTER TABLE messages ADD COLUMN bridge_staging INTEGER NOT NULL DEFAULT 0;
`, `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','member','viewer')),
    allowed_chats TEXT NOT NULL DEFAULT 'all', created_at INTEGER NOT NULL, disabled_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS user_sessions (
    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS user_sessions_user ON user_sessions(user_id);
  CREATE INDEX IF NOT EXISTS user_sessions_expiry ON user_sessions(expires_at);
`, `
  CREATE TABLE IF NOT EXISTS tts_providers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('elevenlabs','openai-compat','browser')),
    base_url TEXT, api_key TEXT, model TEXT, voice TEXT, speed REAL DEFAULT 1.0,
    is_default INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  );
`, `
  CREATE INDEX IF NOT EXISTS messages_chat_user_seq ON messages(chat_id,row_id) WHERE role='user';
`, `
  CREATE INDEX IF NOT EXISTS queue_items_chat_noncancelled_pos ON queue_items(chat_id, position DESC) WHERE status!='cancelled';
`, `
  CREATE TABLE IF NOT EXISTS chat_summaries (
    chat_id TEXT PRIMARY KEY REFERENCES chats(id),
    summary_text TEXT NOT NULL,
    up_to_row_id INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
`, `
  DROP INDEX IF EXISTS messages_questions;
  ALTER TABLE messages DROP COLUMN needs_answer;
  ALTER TABLE messages ADD COLUMN needs_answer INTEGER GENERATED ALWAYS AS (${needsAnswerSql}) VIRTUAL;
  CREATE INDEX messages_questions ON messages(chat_id, created_at, row_id) WHERE needs_answer=1;
`, db => {
  const columns = db.prepare('PRAGMA table_info(user_chats)').all()
  if (!columns.some(column => column.name === 'click_score')) {
    db.exec('ALTER TABLE user_chats ADD COLUMN click_score REAL NOT NULL DEFAULT 0')
  }
  if (!columns.some(column => column.name === 'click_at')) {
    db.exec('ALTER TABLE user_chats ADD COLUMN click_at INTEGER NOT NULL DEFAULT 0')
  }
  if (!columns.some(column => column.name === 'manual_unread')) {
    db.exec('ALTER TABLE user_chats ADD COLUMN manual_unread INTEGER NOT NULL DEFAULT 0')
  }
}, db => {
  const columns = db.prepare('PRAGMA table_info(messages)').all()
  if (!columns.some(column => column.name === 'human_unread')) {
    db.exec('ALTER TABLE messages ADD COLUMN human_unread INTEGER NOT NULL DEFAULT 0')
  }
  db.exec(`
    DROP TRIGGER IF EXISTS messages_human_unread_ai;
    DROP TRIGGER IF EXISTS messages_human_unread_au;
    DROP TRIGGER IF EXISTS messages_human_unread_ad;
    CREATE TABLE IF NOT EXISTS message_counts_version (
      id INTEGER PRIMARY KEY CHECK(id=1),
      version INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO message_counts_version(id, version) VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS message_counts_dirty (
      chat_id TEXT PRIMARY KEY,
      min_row_id INTEGER NOT NULL
    );
    UPDATE messages SET human_unread=0 WHERE human_unread<>0;
    WITH scanned AS (
      SELECT
        row_id,
        chat_id,
        role,
        MAX(CASE WHEN role='user' THEN row_id * 2 + (CASE WHEN sender_kind IS NULL OR sender_kind='human' THEN 1 ELSE 0 END) END)
          OVER (PARTITION BY chat_id ORDER BY row_id) AS last_user_tag
      FROM messages
      WHERE bridge_staging<>1 AND (role='user' OR trim(text)!='')
    )
    UPDATE messages SET human_unread=1
    WHERE row_id IN (
      SELECT row_id FROM scanned
      WHERE role='assistant' AND (
        (COALESCE(last_user_tag, 1) & 1) = 1
        OR row_id IN (SELECT row_id FROM messages WHERE needs_answer=1 AND bridge_staging<>1)
      )
    );
    DELETE FROM message_counts_dirty;
    CREATE INDEX IF NOT EXISTS messages_human_unread ON messages(chat_id, row_id) WHERE human_unread=1;
    CREATE TRIGGER messages_human_unread_ai AFTER INSERT ON messages BEGIN
      INSERT INTO message_counts_dirty(chat_id, min_row_id) VALUES (NEW.chat_id, NEW.row_id)
        ON CONFLICT(chat_id) DO UPDATE SET min_row_id=MIN(min_row_id, excluded.min_row_id);
      UPDATE message_counts_version SET version = version + 1 WHERE id = 1;
    END;
    CREATE TRIGGER messages_human_unread_au AFTER UPDATE ON messages
    WHEN OLD.human_unread = NEW.human_unread BEGIN
      INSERT INTO message_counts_dirty(chat_id, min_row_id) VALUES (NEW.chat_id, NEW.row_id)
        ON CONFLICT(chat_id) DO UPDATE SET min_row_id=MIN(min_row_id, excluded.min_row_id);
      INSERT INTO message_counts_dirty(chat_id, min_row_id) SELECT OLD.chat_id, OLD.row_id WHERE OLD.chat_id<>NEW.chat_id
        ON CONFLICT(chat_id) DO UPDATE SET min_row_id=MIN(min_row_id, excluded.min_row_id);
      UPDATE message_counts_version SET version = version + 1 WHERE id = 1;
    END;
    CREATE TRIGGER messages_human_unread_ad AFTER DELETE ON messages BEGIN
      INSERT INTO message_counts_dirty(chat_id, min_row_id) VALUES (OLD.chat_id, OLD.row_id)
        ON CONFLICT(chat_id) DO UPDATE SET min_row_id=MIN(min_row_id, excluded.min_row_id);
      UPDATE message_counts_version SET version = version + 1 WHERE id = 1;
    END;
  `)
}]

export function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = run()
    db.exec('COMMIT')
    return value
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
export const databaseName = 'cockpit.db'
// Earlier releases withheld staged bridge rows, including rows whose old echo had a service header.
export const bridgeStage = { hidden: 1, visible: 2 } as const
export function openDb(dataDir: string) {
  if (dataDir !== ':memory:') mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  return openDbFile(dataDir === ':memory:' ? dataDir : join(dataDir, databaseName))
}

export function openDbFile(path: string) {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;')
    transaction(db, () => {
      const current = Number(db.prepare('PRAGMA user_version').get()?.user_version)
      if (current > migrations.length) throw new Error('Database schema is newer than this application')
      for (let index = current; index < migrations.length; index++) {
        const migration = migrations[index]
        if (typeof migration === 'string') db.exec(migration)
        else migration(db)
        db.exec(`PRAGMA user_version=${index + 1}`)
      }
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
export type Db = DatabaseSync
