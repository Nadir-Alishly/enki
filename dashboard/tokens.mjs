// Token use per Claude session, read from Claude Code's own transcripts and cached in SQLite.
// A response can appear on many transcript lines with the same usage, so each message ID counts once.
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isLong, usageOf } from './pricing.mjs'
import { transcriptPath } from '../src/transcript.mjs'

const SUMS = 'model, speed, long, sum(fresh) AS fresh, sum(write5m) AS write5m, sum(write1h) AS write1h, sum(read) AS read, sum(output) AS output'

export class TokenCache {
  constructor(path) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, offset INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        session TEXT NOT NULL, id TEXT NOT NULL, day TEXT NOT NULL, at TEXT NOT NULL,
        model TEXT, spent INTEGER NOT NULL, context INTEGER NOT NULL,
        PRIMARY KEY (session, id)
      );
      CREATE INDEX IF NOT EXISTS messages_session ON messages (session, at);
    `)
    // Version 2 keeps each kind of token apart, for prices: every transcript is read again to fill them.
    if (this.db.prepare('PRAGMA user_version').get().user_version < 2) {
      for (const column of ['fresh', 'write5m', 'write1h', 'read', 'output', 'long']) this.db.exec(`ALTER TABLE messages ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`)
      this.db.exec('ALTER TABLE messages ADD COLUMN speed TEXT; DELETE FROM files; PRAGMA user_version = 2')
    }
    this.paths = new Map()
  }

  /** Where a session's transcript is, remembered once found. */
  transcript(session) {
    if (this.paths.has(session)) return this.paths.get(session)
    const path = transcriptPath(session)
    if (path) this.paths.set(session, path)
    return path
  }

  /** Reads whatever the transcript gained since last time. Only complete lines are taken. */
  update(session) {
    const path = session && this.transcript(session)
    if (!path) return
    const size = statSync(path).size
    const row = this.db.prepare('SELECT offset FROM files WHERE path = ?').get(path)
    let offset = row?.offset ?? 0
    if (size < offset) offset = 0 // Rewritten: start over.
    if (size === offset) return
    const fd = openSync(path, 'r')
    const buffer = Buffer.alloc(size - offset)
    try {
      readSync(fd, buffer, 0, buffer.length, offset)
    } finally {
      closeSync(fd)
    }
    const text = buffer.toString('utf8')
    const end = text.lastIndexOf('\n')
    if (end === -1) return
    const upsert = this.db.prepare(`
      INSERT INTO messages (session, id, day, at, model, spent, context, fresh, write5m, write1h, read, output, speed, long) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (session, id) DO UPDATE SET spent = max(spent, excluded.spent), context = max(context, excluded.context), model = excluded.model,
        fresh = max(fresh, excluded.fresh), write5m = max(write5m, excluded.write5m), write1h = max(write1h, excluded.write1h),
        read = max(read, excluded.read), output = max(output, excluded.output), speed = excluded.speed, long = excluded.long
    `)
    this.db.exec('BEGIN')
    try {
      for (const line of text.slice(0, end).split('\n')) {
        let entry
        try {
          entry = JSON.parse(line)
        } catch {
          continue
        }
        const message = entry.message
        const usage = message?.usage
        if (!usage || !message.id || !entry.timestamp) continue
        const input = usage.input_tokens ?? 0
        const written = usage.cache_creation_input_tokens ?? 0
        const read = usage.cache_read_input_tokens ?? 0
        const output = usage.output_tokens ?? 0
        // Writes without a breakdown are five-minute ones, the API's default.
        const hour = Math.min(written, usage.cache_creation?.ephemeral_1h_input_tokens ?? 0)
        const day = new Date(entry.timestamp).toLocaleDateString('sv-SE')
        const model = message.model ?? null
        const prompt = input + written + read
        upsert.run(session, message.id, day, entry.timestamp, model, input + written + output, prompt, input, written - hour, hour, read, output, usage.speed ?? null, isLong(model, prompt) ? 1 : 0)
      }
      this.db.prepare('INSERT INTO files (path, offset) VALUES (?, ?) ON CONFLICT (path) DO UPDATE SET offset = excluded.offset').run(path, offset + Buffer.byteLength(text.slice(0, end + 1)))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** The session's usage (see pricing.mjs), and its latest context size and model. */
  session(session) {
    if (!session) return null
    this.update(session)
    const latest = this.db.prepare('SELECT context, model, at FROM messages WHERE session = ? ORDER BY at DESC LIMIT 1').get(session)
    if (!latest) return null
    const rows = this.db.prepare(`SELECT ${SUMS} FROM messages WHERE session = ? GROUP BY model, speed, long`).all(session)
    return { usage: usageOf(rows), context: latest.context, model: latest.model, at: latest.at }
  }

  /** Usage per local day for a session. */
  daily(session) {
    if (!session) return []
    this.update(session)
    const rows = this.db.prepare(`SELECT day, ${SUMS} FROM messages WHERE session = ? GROUP BY day, model, speed, long`).all(session)
    const days = Map.groupBy(rows, row => row.day)
    return [...days].map(([day, list]) => ({ day, usage: usageOf(list) }))
  }

  /** The transcript's size, so the server can tell when tokens changed without parsing. */
  size(session) {
    const path = session && this.transcript(session)
    try {
      return path ? statSync(path).size : 0
    } catch {
      return 0
    }
  }

  close() {
    this.db.close()
  }
}
