// Claude Code's own transcripts: one JSONL file per session, in a folder per working directory.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const projectsDir = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')

/** Where a session's transcript is, or null. */
export function transcriptPath(session) {
  const base = projectsDir()
  if (!session || !existsSync(base)) return null
  for (const dir of readdirSync(base)) {
    const path = join(base, dir, `${session}.jsonl`)
    if (existsSync(path)) return path
  }
  return null
}

// Claude Code's own notes to the model (isMeta) aren't prompts.
const isPrompt = entry =>
  entry.type === 'user' &&
  !entry.isMeta &&
  (typeof entry.message?.content === 'string' || (Array.isArray(entry.message?.content) && entry.message.content.some(block => block.type === 'text')))

/**
 * The text of a session's reply to its latest prompt, or null when it has none yet. A message's
 * blocks are written one line each, under the same id: its text blocks are joined.
 */
export function lastReply(session) {
  const path = transcriptPath(session)
  if (!path) return null
  let id = null
  let parts = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (isPrompt(entry)) {
      id = null
      parts = []
      continue
    }
    const content = entry.type === 'assistant' ? entry.message?.content : null
    const texts = Array.isArray(content) ? content.filter(block => block.type === 'text' && block.text?.trim()).map(block => block.text.trim()) : []
    if (texts.length === 0) continue
    if (entry.message.id !== id) {
      id = entry.message.id
      parts = []
    }
    parts.push(...texts)
  }
  return parts.length ? parts.join('\n\n') : null
}

/** Whether any prompt in a session's transcript contains this text. No transcript means no prompt yet. */
export function hasPrompt(session, text) {
  const path = transcriptPath(session)
  if (!path) return false
  return readFileSync(path, 'utf8').split('\n').some(line => {
    if (!line.includes(text)) return false
    try {
      return isPrompt(JSON.parse(line))
    } catch {
      return false
    }
  })
}
