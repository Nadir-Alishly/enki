// What Claude's tokens cost at Anthropic's API list prices: USD per million tokens, as of 2026-11-03.
// Claude Code on a subscription isn't billed per token, so this is what the same work would cost on the API.
// `read` is a cache read. Cache writes cost 1.25x input for five minutes and 2x for an hour.
// shortcut: prices are copied here, not fetched; update the table when Anthropic changes them.
const PRICES = {
  'claude-fable-5-2': { input: 8, output: 40, read: 0.2 },
  'claude-mythos-5-2': { input: 8, output: 40, read: 0.2 },
  'claude-fable-5-1': { input: 10, output: 50, read: 0.25 },
  'claude-mythos-5-1': { input: 10, output: 50, read: 0.25 },
  'claude-fable-5': { input: 10, output: 50, read: 1 },
  'claude-mythos-5': { input: 10, output: 50, read: 1 },
  'claude-opus-5-5': { input: 4, output: 20, read: 0.2 },
  'claude-opus-5': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-6': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-5': { input: 5, output: 25, read: 0.5 },
  'claude-opus-4-1': { input: 15, output: 75, read: 1.5 },
  'claude-opus-4': { input: 15, output: 75, read: 1.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, read: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, read: 0.2 },
  'claude-sonnet-4-6': { input: 3, output: 15, read: 0.3 },
  'claude-sonnet-4-5': { input: 3, output: 15, read: 0.3 },
  'claude-sonnet-4': { input: 3, output: 15, read: 0.3 },
  // Up to 100K tokens of prompt; a longer prompt costs five times as much.
  'claude-haiku-5-5': { input: 0.1, output: 0.5, read: 0.01, longOver: 100000, long: 5 },
  'claude-haiku-4-5': { input: 1, output: 5, read: 0.1 },
}
// shortcut: fast mode is 2x on Opus 5.5, Opus 5 and Fable 5.2; older models' fast mode is priced the same here.
const FAST = 2

/** A model's prices, matching the longest known id it starts with ("claude-opus-5-5[1m]" is Opus 5.5). */
export function priceOf(model) {
  const id = String(model ?? '').toLowerCase()
  const key = Object.keys(PRICES)
    .filter(name => id === name || id.startsWith(`${name}-`) || id.startsWith(`${name}[`))
    .sort((a, b) => b.length - a.length)[0]
  return key ? PRICES[key] : null
}

export const emptyUsage = () => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0, unpriced: 0 })

/** Adds b into a. */
export function addUsage(a, b) {
  for (const key of Object.keys(a)) a[key] += b?.[key] ?? 0
  return a
}

/**
 * Usage from summed message rows: `{ model, speed, long, fresh, write5m, write1h, read, output }`.
 * Four kinds of token, each priced differently: `input` (new, uncached), `cacheWrite`, `cacheRead`
 * and `output`. Tokens of a model with no known price are counted, and their number is in `unpriced`.
 */
export function usageOf(rows) {
  const usage = emptyUsage()
  for (const row of rows) {
    const fresh = row.fresh ?? 0
    const write5m = row.write5m ?? 0
    const write1h = row.write1h ?? 0
    const read = row.read ?? 0
    const output = row.output ?? 0
    const tokens = fresh + write5m + write1h + read + output
    usage.input += fresh
    usage.cacheWrite += write5m + write1h
    usage.cacheRead += read
    usage.output += output
    const price = priceOf(row.model)
    if (!price) {
      usage.unpriced += tokens
      continue
    }
    const scale = (row.speed === 'fast' ? FAST : 1) * (row.long && price.long ? price.long : 1)
    usage.cost += (scale * (fresh * price.input + write5m * price.input * 1.25 + write1h * price.input * 2 + read * price.read + output * price.output)) / 1e6
  }
  return usage
}

/** Whether a message's prompt is past its model's long-prompt price step. */
export const isLong = (model, prompt) => {
  const over = priceOf(model)?.longOver
  return over ? prompt > over : false
}
