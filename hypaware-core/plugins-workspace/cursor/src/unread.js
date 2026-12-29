// @ts-check

/** @import { CursorUnread } from '../../../../hypaware-core/plugins-workspace/cursor/src/types.js' */

/** No chat a person misses: one without turns, and one held with no folder open, which is left out by design. */
export const LEFT_OUT = new Set(['native_no_turns', 'native_no_folder_open'])

/** @param {string} code */
function reason(code) {
  if (code === 'native_in_progress') return 'stopped, or still running in Cursor'
  if (code === 'native_workspace_missing') return 'Cursor saved no folder for it'
  if (code === 'native_workspace_file') return 'opened from a workspace file, so its folder is not known'
  if (code === 'native_tool_result_missing') return 'a tool call has no result'
  if (/_shape$|^native_(editor_format|cli_schema|database_version)$/.test(code)) return 'saved in a form this version of HypAware does not know'
  if (code.endsWith('_limit')) return 'too large for HypAware to read'
  return 'Cursor\'s saved data could not be read'
}

/**
 * What `hyp status` says: a line while other chats are read, trouble when none is.
 * The line has a total, so there is none when the list of chats is not complete.
 * The bare code of one chat adds nothing to either. A fault of the store or of
 * the reader is no chat's, and stays.
 *
 * @param {CursorUnread | undefined} last the last sweep
 * @param {string | undefined} lastError
 * @returns {{ summary?: string, error?: string }}
 */
export function unreadStatus(last, lastError) {
  const none = last?.read === 0 && last.chats > 2
  if (!last?.chats || !none && (!last.read || !last.listed)) return { error: lastError }
  const ofOneChat = /^native_(?!database_unavailable|directory_unavailable|decoder_unavailable|read_failed)/.test(lastError ?? '')
  const error = ofOneChat ? undefined : lastError
  const reasons = 'Reasons: hyp backfill cursor --dry-run'
  if (none) return { error: error ?? `none of ${last.chats} chats could be read whole, so prompts and replies are missing. ${reasons}` }
  return { error, summary: `Cursor: ${last.read} of ${last.read + last.chats} chats read whole, ${last.chats} not. ${reasons}` }
}

/**
 * What an import says about chats and stores it could not read.
 *
 * @param {string[]} codes one for each chat
 * @param {Set<string>} storeErrors what is no single chat, so it has no number
 * @param {boolean} retries whether the scheduled sweep is on
 * @ref LLP 0399#recovery [implements]: a person sees how many chats are missing, and why
 */
export function unreadLines(codes, storeErrors, retries) {
  /** @type {Map<string, number>} */
  const counts = new Map()
  for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1)
  const lines = [...counts].sort((a, b) => b[1] - a[1]).map(([code, count]) => `  ${count}  ${reason(code)} (${code})`)
  if (lines.length) lines.unshift(`${codes.length} chat${codes.length === 1 ? '' : 's'} could not be read whole${retries ? `. HypAware tries ${codes.length === 1 ? 'it' : 'them'} again by itself` : ''}:`)
  for (const code of storeErrors) lines.push(code === 'native_session_limit'
    ? `HypAware looks through 1,000 entries at most and stopped there, so some chats may be missing (${code})`
    : `Cursor's saved chats could not be opened (${code})`)
  return lines
}
