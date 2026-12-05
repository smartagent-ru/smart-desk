#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { accessSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from '../dist/core/config.js'
import { openDbFile, transaction } from '../dist/storage/db.js'

const { values } = parseArgs({ options: { config: { type: 'string' } } })
if (!values.config) throw new Error('Usage: node scripts/reimport-legacy.mjs --config <path>')
const { dataDir } = loadConfig({ ...process.env, COCKPIT_CONFIG: values.config })
const path = join(dataDir, 'cockpit.db')
accessSync(path)
const db = openDbFile(path)

try {
  const result = transaction(db, () => {
    db.exec(`
      CREATE TEMP TABLE legacy_messages(id TEXT PRIMARY KEY);
      INSERT INTO legacy_messages
        SELECT id FROM messages WHERE segment_id IN (SELECT id FROM session_segments WHERE source_id IS NOT NULL);
      UPDATE user_chats SET last_read_seq=0, seen_at=0
        WHERE chat_id IN (SELECT chat_id FROM session_segments WHERE source_id IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1 FROM messages m LEFT JOIN session_segments s ON s.id=m.segment_id
            WHERE m.chat_id=user_chats.chat_id AND s.source_id IS NULL
          );
      -- Retain the imported prefix boundary in journals that are now also used by a live segment.
      UPDATE session_segments AS archive
        SET source_replay_offset=coalesce(source_replay_offset, (
          SELECT offset FROM import_cursors WHERE source_id=archive.source_id AND offset>0
        ))
        WHERE archive.source_id IS NOT NULL AND archive.source_resume=1 AND EXISTS (
          SELECT 1 FROM session_segments live WHERE live.chat_id=archive.chat_id AND live.source_id IS NULL
            AND live.native_id=archive.native_id AND live.driver=archive.driver
        );
      -- Keep saved quote text when its original archived message is removed.
      UPDATE messages SET quote_id=NULL WHERE quote_id IN (SELECT id FROM legacy_messages);
      UPDATE scheduled_messages SET quote_id=NULL WHERE quote_id IN (SELECT id FROM legacy_messages);
      DELETE FROM message_attachments WHERE message_id IN (SELECT id FROM legacy_messages);
    `)
    const deleted = db.prepare('DELETE FROM messages WHERE id IN (SELECT id FROM legacy_messages)').run().changes
    const cursors = db.prepare('DELETE FROM import_cursors').run().changes
    return { deleted, cursors }
  })
  console.log(`Removed ${result.deleted} legacy messages and reset ${result.cursors} import cursors.`)
} finally {
  db.close()
}
