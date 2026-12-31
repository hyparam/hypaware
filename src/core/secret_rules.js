// @ts-check

// Shared secret rules. Export redaction applies them to every exported string
// today; recording-time redaction is meant to import the same functions, so a
// rule added here reaches both paths at once.

export const SECRET_MASK = '[REDACTED]'

// @ref LLP 0503#export-seam: AWS credentials are among the built-ins; the
// secret access key and session token are named fields in every form AWS
// writes them (the credentials file, the CLI cache, the environment)
// Not anchored at the start: a key can carry a prefix (`ACME_PASSWORD`).
export const CREDENTIAL_KEYS = /(?:password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret|secret[_-]?key|secret[_-]?access[_-]?key|session[_-]?token|x[_-]?amz[_-]?security[_-]?token|authorization)$/i

// Small, maintained patterns with recognizable credential syntax. Avoid a
// thousands-of-regex pass over every string in a growing transcript.
// A minimum length is written `[x]{n}[x]*`, never `[x]{n,}`: the two match
// the same text, but V8 saves a backtrack entry for each character `{n,}`
// takes, and a run of several million overflows the stack (issue #2991).
const PATTERNS = [
  /\bsk-(?:ant-[A-Za-z0-9_-]{16}[A-Za-z0-9_-]*|proj-[A-Za-z0-9_-]{16}[A-Za-z0-9_-]*|[A-Za-z0-9_-]{32}[A-Za-z0-9_-]*)\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20}[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]{20}[A-Za-z0-9_]*)\b/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10}[A-Za-z0-9-]*\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16}[A-Za-z0-9._~+/-]*=*/gi,
  // HTTP Basic credentials: base64 of `user:password`.
  /\bBasic\s+[A-Za-z0-9+/]{16}[A-Za-z0-9+/]*=*/g,
  // The user part, which may be empty, holds no `:`, so it has one possible
  // end. Letting it take `:` made the engine try every colon in a run as the
  // user/password split and rescan the rest each time, which is quadratic.
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s/@:]*:[^\s/@]+@[^\s"'<>]+/gi,
  /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
  /\bsk_live_[A-Za-z0-9]{24}[A-Za-z0-9]*\b/g,
  // A JWT is three base64url segments whose header encodes `{"`. The
  // signature segment is empty for an unsigned token. The lookbehind starts a
  // match only where a run starts; `\b` would retry at every `-eyJ` in a long
  // run and backtrack to its end each time, which is quadratic.
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g,
  // An AWS STS session token, whatever surrounds it: a standard base64 run of
  // 300 or more characters that starts where the run starts, with the prefix
  // every STS token's encoding opens with (`IQoJb3JpZ2lu` is "!\n\torigin",
  // the others the older "aws" forms). Only a run start can match, so a blob
  // that holds the prefix further in is kept.
  // @ref LLP 0640#sts-token [implements]: session tokens are recognized by their STS prefix, not by a field name
  /(?<![A-Za-z0-9/+=])(?:(?:IQoJb3JpZ2lu|FwoGZXIvYXdz|FQoGZXIvYXdz)[A-Za-z0-9/+]{288}|AQoDYXdz[A-Za-z0-9/+]{292})[A-Za-z0-9/+]*={0,2}/g,
]
// The key may be quoted, as in JSON `"password": "..."`, or escaped JSON
// `\"password\": \"...\"`, so a credential inside a column too large to walk
// (or inside a JSON string) is still masked.
//
// The AWS names start after anything but a letter or digit, so a name that
// carries a prefix (`TF_VAR_aws_secret_access_key=`, `MY_AWS_SESSION_TOKEN=`)
// counts: `\b` cannot start a match after an underscore. A bare session
// token key counts only when its value is quoted (`sessionToken: '...'`, as
// Node prints SDK credentials; `"SessionToken": "..."`; Python's `b'...'`),
// so `sessionToken: string` and `sessionToken = getToken()` are kept.
const ASSIGNMENT = /(\b(?:password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret|secret[_-]?key)(?:\\?["'])?\s*[=:]\s*(?:\\?["'])?|(?<![A-Za-z0-9])(?:(?:aws[_-]?)?secret[_-]?access[_-]?key|aws[_-]?session[_-]?token)(?:\\?["'])?\s*[=:]\s*(?:\\?["'])?|(?<![A-Za-z0-9])session[_-]?token(?:\\?["'])?\s*[=:]\s*b?\\?["'])[^\s"'<>;,}{]{4}[^\s"'<>;,}{]*/gi
// The same names with a prefix that `\b` cannot start after (`ACME_PASSWORD=`,
// `acmePassword=`, `PGPASSWORD=`). The prefix is only looked at, never matched:
// a pattern that read it would try every start in a long run. The value stands
// on the line of its name: after an empty value (`DB_PASSWORD=`) the next line
// is another setting, and masking its name would leave its value. Two values on
// the line are left out:
// - an unquoted one that is only a word of code (`resetPassword = async () =>`,
//   `dbPassword: string`). A call is not: `hunter(2)` can be a password.
// - the next name after an empty value (`DB_PASSWORD= ACME_API_KEY="..."`). A
//   quoted name needs both quotes: `"aPassword=="` can be a password.
const NAMES = String.raw`(?:password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret|secret[_-]?key|secret[_-]?access[_-]?key|aws[_-]?session[_-]?token)`
const BLANKS = String.raw`[^\S\r\n]*`
const CODE_WORD = String.raw`(?:async|await|boolean|false|function|none|null|number|string|true|undefined)(?:[\s,;}]|\\[nr]|$)`
const ANY_NAME = String.raw`[\w.-]*(?:${NAMES}|session[_-]?token)`
const NEXT_NAME = String.raw`(?<=\s)(?:${ANY_NAME}|\\?["']${ANY_NAME}\\?["'])${BLANKS}[=:]`
const PREFIXED_NAME = new RegExp(String.raw`(?<=\w)(?:${NAMES}(?:\\?["'])?${BLANKS}[=:]${BLANKS}(?!${CODE_WORD}|${NEXT_NAME})(?:\\?["'])?|session[_-]?token(?:\\?["'])?${BLANKS}[=:]${BLANKS}(?!${NEXT_NAME})b?\\?["'])`, 'gi')
// Where its value ends. In escaped text a line break is written `\n` or `\r`.
const VALUE_END = /[\s"'<>;,}{]|\\[nr]/g
const MIN_VALUE = 4
// An AWS session token in a presigned URL's query or a request header. In a
// URL the value ends at the next `&`, so the rest of the URL is kept.
const AMZ_SECURITY_TOKEN = /((?<![A-Za-z0-9])x[_-]?amz[_-]?security[_-]?token(?:\\?["'])?\s*[=:]\s*b?(?:\\?["'])?)[^\s"'<>;,}{&]{4}[^\s"'<>;,}{&]*/gi
// `aws iam create-access-key --output text` (and a table wide enough to fit
// one row) prints the key id and its secret on one line with no field names:
// a 40-character secret within 120 characters after an AKIA or ASIA id on
// the same line. The gap is bounded, so the cost per id is too.
const KEY_ID = /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g
const KEY_ID_WINDOW = 120
const SECRET_LENGTH = 40

/** @param {number} code a character of a standard base64 run */
function base64Char(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 47 || code === 43
}

/**
 * Masks every standalone 40-character base64 run that starts within
 * KEY_ID_WINDOW characters after a key id on its line, not only the first, so
 * a commit SHA between the id and its secret does not hide the secret. A run
 * counts only where it starts and ends: not right after the id, not padded
 * with `=`, not part of a longer run. Each id reads at most its window and one
 * run past it, so the cost is linear in the text.
 * @ref LLP 0640#key-id-window [implements]: every 40-character run in the window, not the first
 * @param {string} text
 */
function keyIdSecrets(text) {
  if (!text.includes('AKIA') && !text.includes('ASIA')) return text
  /** @type {string[] | undefined} */
  let parts
  let copied = 0
  const length = text.length
  KEY_ID.lastIndex = 0
  while (KEY_ID.exec(text)) {
    const after = KEY_ID.lastIndex
    // Only a run that starts in the window, before the line ends, counts. The
    // line end is found by the scan itself: an unbounded `indexOf` would read
    // to the end of a text with no newline once per id.
    const stop = Math.min(after + KEY_ID_WINDOW + 1, length)
    // A run the id itself borders is not one a secret starts.
    let i = after
    while (i < length && i < stop + SECRET_LENGTH && base64Char(text.charCodeAt(i))) i++
    while (i < stop) {
      const code = text.charCodeAt(i)
      if (code === 10) break
      if (!base64Char(code)) {
        i++
        continue
      }
      const start = i
      while (i < length && i - start <= SECRET_LENGTH && base64Char(text.charCodeAt(i))) i++
      if (i - start === SECRET_LENGTH && text.charCodeAt(i) !== 61) {
        if (start >= copied) {
          ;(parts ??= []).push(text.slice(copied, start), SECRET_MASK)
          copied = i
        }
      } else {
        // The rest of a longer run, read only as far as a run in this window could reach.
        while (i < length && i < stop + SECRET_LENGTH && base64Char(text.charCodeAt(i))) i++
      }
    }
  }
  return parts ? parts.join('') + text.slice(copied) : text
}

/** @param {string} text */
function privateKeys(text) {
  if (!text.includes('-----BEGIN ')) return text
  const begin = /-----BEGIN ((?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY)-----/g
  const parts = []
  let offset = 0
  let match
  while ((match = begin.exec(text))) {
    parts.push(text.slice(offset, match.index), SECRET_MASK)
    const end = `-----END ${match[1]}-----`
    const at = text.indexOf(end, begin.lastIndex)
    if (at < 0) return parts.join('')
    offset = at + end.length
    begin.lastIndex = offset
  }
  return parts.length ? parts.join('') + text.slice(offset) : text
}

// Entropy heuristic for random tokens with no recognizable syntax. A
// candidate is a whole run of base64url characters; every test below must
// pass, so each one only narrows what is masked.
const MIN_TOKEN = 32
const MAX_TOKEN = 128
// Provider message, call and integrity identifiers look random but are
// recorded routinely and are not credentials.
const IDENTIFIER_PREFIX = /^(?:chatcmpl|msg|toolu|srvtoolu|req|call|resp|rs|fc|sha1|sha256|sha384|sha512)[-_]/
// A digest or public key named by the label before it: go.sum `h1:`, SSH
// `SHA256:` fingerprints, `sha-256=` digest headers and SSH key lines.
const DIGEST_LABEL = /(?:\b(?:h1|md5|sha-?(?:1|224|256|384|512))[:=]|\b(?:ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-nistp\d+)\s+)$/i
// Whole PEM armor lines, so a `'-----BEGIN '` literal in code is not a block.
const ARMOR_BEGIN = /-----BEGIN [A-Z0-9 ]{1,40}-----/g
const ARMOR_END = /-----END [A-Z0-9 ]{1,40}-----/g
// The expected Shannon entropy of n characters drawn uniformly from 62 is
// about log2(62) - 61 / (2n ln 2). The bound sits 0.5 bits below it, under
// the 0.1st percentile of random tokens at every candidate length.
const ENTROPY_BOUND = Float64Array.from({ length: MAX_TOKEN + 1 }, (_, n) =>
  n < MIN_TOKEN ? Infinity : Math.log2(62) - 61 / (2 * n * Math.LN2) - 0.5)
// Share of adjacent characters that change class (upper, lower, digit,
// other). Random tokens sit near 0.62; camelCase and snake_case identifiers
// stay under 0.4 because each word is one long run.
const MIN_TRANSITIONS = 0.42
// Share of adjacent pairs an identifier rarely has: two capitals, a capital
// then a digit, or a digit then a lowercase letter. PascalCase names with
// digits between words have none; random tokens have at least 0.065 in
// 999 of 1000 cases.
const MIN_RARE_PAIRS = 0.06
const UPPER = 0
const LOWER = 1
const DIGIT = 2
const MARK = 3
const OTHER = 4
// Class of each ASCII code; everything else is OTHER. MARK is - and _.
const CLASS = Uint8Array.from({ length: 128 }, (_, code) =>
  code >= 65 && code <= 90 ? UPPER : code >= 97 && code <= 122 ? LOWER
    : code >= 48 && code <= 57 ? DIGIT : code === 45 || code === 95 ? MARK : OTHER)
const counts = new Uint16Array(128)

/** @param {number} code NaN before or past the string */
function charClass(code) {
  return code < 128 ? CLASS[code] : OTHER
}

/** @param {number} code */
function base64Index(code) {
  const kind = CLASS[code]
  return kind === UPPER ? code - 65 : kind === LOWER ? code - 71 : kind === DIGIT ? code + 4 : 62
}

// Base64 of 7-bit text leaves three bits clear in every 4-character group:
// each byte's high bit. A random token keeps all three clear in about one
// group in eight, so a whole token of them is encoded text, not a key.
/** @param {string} text @param {number} start @param {number} end */
function encodedText(text, start, end) {
  for (let i = start; i < end; i += 4) {
    if (base64Index(text.charCodeAt(i)) >= 32) return false
    if (i + 1 < end && base64Index(text.charCodeAt(i + 1)) & 8) return false
    if (i + 2 < end && base64Index(text.charCodeAt(i + 2)) & 2) return false
  }
  return true
}

/** @param {string} text @param {number} start @param {number} end */
function looksRandom(text, start, end) {
  const length = end - start
  if (length < MIN_TOKEN || length > MAX_TOKEN) return false
  let seen = 0
  let transitions = 0
  let rare = 0
  let previous = CLASS[text.charCodeAt(start)]
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i)
    const kind = CLASS[code]
    if (kind !== MARK) seen |= 1 << kind
    if (kind !== previous) transitions++
    if (previous === UPPER ? kind === UPPER || kind === DIGIT : previous === DIGIT && kind === LOWER) rare++
    previous = kind
    counts[code]++
  }
  let entropy = 0
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i)
    const count = counts[code]
    if (!count) continue
    const p = count / length
    entropy -= p * Math.log2(p)
    counts[code] = 0
  }
  // Hex (commit SHAs, digests, UUIDs) lacks one of the three classes.
  return seen === 7 && transitions / (length - 1) >= MIN_TRANSITIONS && rare / (length - 1) >= MIN_RARE_PAIRS &&
    entropy >= ENTROPY_BOUND[length] &&
    !encodedText(text, start, end) && !IDENTIFIER_PREFIX.test(text.slice(start, start + 10))
}

/** @param {string} text @param {number} start @param {number} end */
function hasMark(text, start, end) {
  for (let i = start; i < end; i++) if (CLASS[text.charCodeAt(i)] === MARK) return true
  return false
}

/** @param {string} text @param {number} at */
function continues(text, at) {
  const code = text.charCodeAt(at)
  return code === 47 || code === 43
}

/**
 * One left-to-right scan; a run is examined only once it ends, and each run is
 * read again at most a constant number of times, so cost is linear in the text.
 * @param {string} text
 */
function maskRandomTokens(text) {
  /** @type {string[] | undefined} */
  let parts
  let copied = 0
  const length = text.length
  let i = 0
  // Base64 inside a PEM block (a certificate or public key; private keys are
  // already masked whole) is armor. Blocks are found once, moving forward.
  let armorSearch = text.includes('-----BEGIN ') ? 0 : -1
  let armorFrom = -1
  let armorTo = -1
  while (i < length) {
    while (i < length && charClass(text.charCodeAt(i)) === OTHER) i++
    const run = i
    while (i < length && charClass(text.charCodeAt(i)) !== OTHER) i++
    if (i - run < MIN_TOKEN) continue
    let from = run
    // The letter after a backslash in escaped text is the escape, not the token.
    if (text.charCodeAt(from - 1) === 92) from++
    // Part of a path, URL, base64 blob, hostname or dotted name, or padded
    // standard base64 (a digest or key), not a token. A backslash may be an
    // escape or part of a path, so either alignment counts as padded.
    let end = i
    while (text.charCodeAt(end) === 61) end++
    // One or two `=` count as padding only where the run of them ends the token.
    const padding = end > i && end - i <= 2 && charClass(text.charCodeAt(end)) === OTHER
    const padded = padding && (end - from) % 4 === 0
    if (padding && ((end - run) % 4 === 0 || padded) && !hasMark(text, from, i)) continue
    if (continues(text, from - 1) || continues(text, end) ||
        (text.charCodeAt(from - 1) === 46 && charClass(text.charCodeAt(from - 2)) !== OTHER) ||
        (text.charCodeAt(end) === 46 && charClass(text.charCodeAt(end + 1)) !== OTHER)) continue
    if (!looksRandom(text, from, i)) continue
    if (DIGEST_LABEL.test(text.slice(Math.max(0, from - 24), from))) continue
    // A BEGIN line pairs with the next END line. A block that no END closes
    // is not armor, and then no later block can close either.
    while (armorSearch >= 0 && armorTo <= from) {
      ARMOR_BEGIN.lastIndex = armorSearch
      const begin = ARMOR_BEGIN.exec(text)
      ARMOR_END.lastIndex = ARMOR_BEGIN.lastIndex
      const close = begin && ARMOR_END.exec(text)
      if (!begin || !close) {
        armorSearch = -1
        break
      }
      armorFrom = begin.index
      armorTo = close.index
      armorSearch = ARMOR_END.lastIndex
    }
    if (armorFrom >= 0 && armorFrom <= from && from < armorTo) continue
    ;(parts ??= []).push(text.slice(copied, from), SECRET_MASK)
    copied = padded ? end : i
  }
  return parts ? parts.join('') + text.slice(copied) : text
}

/**
 * Mask every recognized secret in one string. Every rule is compiled at load;
 * the heuristic and the formats added with it are linear in the string.
 * @param {string} text
 * @ref LLP 0566#entropy-heuristic [implements]: conservative random-token masking alongside the explicit formats
 */
export function redactSecretText(text) {
  let result = privateKeys(text)
  // Before the key-id pattern masks the id this rule anchors on.
  result = keyIdSecrets(result)
  for (const pattern of PATTERNS) result = result.replace(pattern, SECRET_MASK)
  result = result.replace(ASSIGNMENT, maskValue)
  result = result.replace(AMZ_SECURITY_TOKEN, (match, prefix) => prefix + SECRET_MASK)
  result = maskRandomTokens(result)
  // Last, over what the other rules left: it can only add a mask, never take
  // the text another rule would have matched.
  return maskPrefixed(result)
}

/**
 * Masks the value after each PREFIXED_NAME. Its end is searched apart: a
 * pattern that looked for a written line break at each character would save a
 * backtrack entry for each (issue #2991). The search goes on where the value
 * ends, so the cost is linear in the text.
 * @param {string} text
 */
function maskPrefixed(text) {
  /** @type {string[] | undefined} */
  let parts
  let copied = 0
  PREFIXED_NAME.lastIndex = 0
  while (PREFIXED_NAME.test(text)) {
    const start = PREFIXED_NAME.lastIndex
    VALUE_END.lastIndex = start
    const end = VALUE_END.exec(text)?.index ?? text.length
    PREFIXED_NAME.lastIndex = end
    if (end - start < MIN_VALUE) continue
    ;(parts ??= []).push(text.slice(copied, start), SECRET_MASK)
    // The backslash of an escaped quote is kept, as in maskValue.
    copied = text.charCodeAt(end - 1) === 92 ? end - 1 : end
  }
  return parts ? parts.join('') + text.slice(copied) : text
}

/**
 * A value that ends in a backslash ends at an escaped quote: keep the escape.
 * @param {string} match @param {string} prefix
 */
function maskValue(match, prefix) {
  return prefix + SECRET_MASK + (match.endsWith('\\') ? '\\' : '')
}

/** @param {string} file */
export function isSensitiveFile(file) {
  const normalized = file.replace(/\\/g, '/').toLowerCase()
  const name = normalized.split('/').at(-1) ?? ''
  if (/^\.env(?:\.|$)/.test(name) && !/\.(?:example|sample|template)$/.test(name)) return true
  return /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|\.npmrc|\.netrc|\.git-credentials|\.zshrc|\.bashrc|\.bash_profile|\.profile|\.zsh_history|\.bash_history|secrets\.ya?ml|master\.key|service[-_]account\.json)$/.test(name) ||
    /\.(?:pem|key)$/.test(name) || /(?:^|\/)(?:\.aws\/(?:credentials|config|cli\/cache\/[^/]+\.json)|\.docker\/config\.json|\.kube\/config)$/.test(normalized)
}
