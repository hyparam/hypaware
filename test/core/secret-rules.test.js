import assert from 'node:assert/strict'
import test from 'node:test'
import { CREDENTIAL_KEYS, SECRET_MASK as MASK, isSensitiveFile, redactSecretText } from '../../src/core/secret_rules.js'

// Seeded so a failure names the same token on every run. Tokens are built at
// runtime rather than written out, so no literal in this file looks like a
// live credential to a secret scanner.
function generator(seed = 1) {
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  /** @param {ArrayLike<string>} alphabet */
  const pick = alphabet => alphabet[Math.floor(rand() * alphabet.length)]
  /** @param {number} length @param {string} alphabet */
  const string = (length, alphabet) => Array.from({ length }, () => pick(alphabet)).join('')
  /** @param {number} length */
  const bytes = length => Buffer.from(Array.from({ length }, () => Math.floor(rand() * 256)))
  return { rand, pick, string, bytes }
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const BASE64URL = ALNUM + '-_'
const HEX = '0123456789abcdef'
const WORDS = ('account user settings tenant export redaction worker thread handler server error exception factory ' +
  'proxy abstract singleton image data thumbnail encoded request response stream buffer cache partition snapshot ' +
  'manifest config loader plugin registry session message token gateway codex claude query result writer reader ' +
  'parquet iceberg schema column table index').split(' ')

/** @param {object} payload */
const base64url = payload => Buffer.from(JSON.stringify(payload)).toString('base64url')

test('Google API keys, Stripe live secret keys and JWTs are masked, with or without a Bearer prefix', () => {
  const { string } = generator(7)
  const google = 'AI' + 'za' + string(35, BASE64URL)
  const stripe = 'sk_' + 'live_' + string(24, ALNUM)
  const jwt = [base64url({ alg: 'HS256', typ: 'JWT' }), base64url({ sub: 'user-1', iat: 1700000000 }), string(43, BASE64URL)].join('.')
  const unsigned = [base64url({ alg: 'none' }), base64url({ sub: 'user-1' }), ''].join('.')
  assert.equal(redactSecretText(`key=${google}&q=1`), `key=${MASK}&q=1`)
  assert.equal(redactSecretText(`"apiKey": "${google}"`), `"apiKey": "${MASK}"`)
  assert.equal(redactSecretText(`stripe ${stripe} done`), `stripe ${MASK} done`)
  assert.equal(redactSecretText(`STRIPE_KEY="${stripe + string(75, ALNUM)}"`), `STRIPE_KEY="${MASK}"`)
  assert.equal(redactSecretText(`token ${jwt} expires`), `token ${MASK} expires`)
  assert.equal(redactSecretText(`unsigned ${unsigned} end`), `unsigned ${MASK} end`)
  assert.equal(redactSecretText(`Authorization: Bearer ${jwt}`), `Authorization: ${MASK}`)
  assert.equal(redactSecretText(`{"id_token":"${jwt}"}`), `{"id_token":"${MASK}"}`)
})

test('near misses of the new formats are left alone', () => {
  const kept = [
    'AIza is the prefix Google API keys start with',
    'AIza' + 'x'.repeat(34),
    'sk_' + 'live_short1',
    'sk_' + 'test_' + 'a'.repeat(30),
    'the header eyJhbGciOiJIUzI1NiJ9 alone is not a token',
    'eyJ.config.json and eyJhbGci.short.x',
    'a.b.c and v1.2.3 and example.com.au',
  ]
  for (const text of kept) assert.equal(redactSecretText(text), text, text)
})

test('every format supported before the shared rules is still masked', () => {
  const { string } = generator(11)
  const cases = [
    ['sk-' + 'proj-' + string(40, BASE64URL), MASK],
    ['sk-' + 'ant-' + string(40, BASE64URL), MASK],
    ['gh' + 'p_' + string(36, ALNUM), MASK],
    ['github_' + 'pat_' + string(40, ALNUM), MASK],
    ['AK' + 'IA' + string(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'), MASK],
    ['xo' + 'xb-' + string(24, ALNUM), MASK],
    ['Bearer ' + 'b'.repeat(32), MASK],
    ['Basic ' + 'dXNlcjpwYXNzd29yZA==', MASK],
    ['{"authorization":"Basic dXNlcjpwYXNzd29yZA=="}', `{"authorization":"${MASK}"}`],
    ['postgres://alice:private@db.example/db', MASK],
    ['password = hunter22', `password = ${MASK}`],
    ['{"password":"hunter22"}', `{"password":"${MASK}"}`],
    ['{"api_key": "hunter22"}', `{"api_key": "${MASK}"}`],
    ['{\\"client_secret\\":\\"hunter22\\"}', `{\\"client_secret\\":\\"${MASK}\\"}`],
    ['-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', MASK],
  ]
  for (const [secret, expected] of cases) assert.equal(redactSecretText(`[ ${secret} ]`), `[ ${expected} ]`, secret)
})

test('the entropy heuristic masks unknown random tokens of 32 to 128 characters', () => {
  const { string } = generator(3)
  for (const length of [32, 40, 64, 128]) {
    const token = 'Aa0' + string(length - 3, ALNUM)
    assert.equal(redactSecretText(`x-vendor-token: ${token}\n`), `x-vendor-token: ${MASK}\n`)
    assert.equal(redactSecretText(`{"secret":"${token}"}`), `{"secret":"${MASK}"}`)
  }
  // An escaped newline before the token is not part of it.
  const token = 'Aa0' + string(37, ALNUM)
  assert.equal(redactSecretText(`line\\n${token}`), `line\\n${MASK}`)
  // Armor text that is not a whole PEM block does not shield what follows.
  const code = `if (pem.startsWith('-----BEGIN ')) parse(pem)\nconst TOKEN = '${token}'\nconst END = '-----END '`
  assert.equal(redactSecretText(code), code.replace(token, MASK))
  const truncated = `-----BEGIN CERTIFICATE-----\nMIIB\nAPI_TOKEN=${token}`
  assert.equal(redactSecretText(truncated), truncated.replace(token, MASK))
  // Padded base64url, such as a Fernet key, is a secret, not a digest.
  const fernet = 'Aa0-' + string(39, ALNUM) + '='
  assert.equal(redactSecretText(`FERNET_KEY=${fernet}`), `FERNET_KEY=${MASK}`)
  // An `=` after a token that is not padding stays.
  assert.equal(redactSecretText(`${token}=1 ${token}==value`), `${MASK}=1 ${MASK}==value`)
  // Lengths where the `=` would align the run: a token with a mark, and one after an escape.
  const marked = 'Aa0_' + string(43, ALNUM)
  assert.equal(redactSecretText(`${marked}=1`), `${MASK}=1`)
  const short = 'Aa0' + string(31, ALNUM)
  assert.equal(redactSecretText(`a\\n${short}=1`), `a\\n${MASK}=1`)
  // Outside the length bounds the heuristic does not decide.
  for (const length of [31, 129]) {
    const text = `t ${'Aa0' + string(length - 3, ALNUM)}`
    assert.equal(redactSecretText(text), text)
  }
})

test('the heuristic catches nearly every random 62-character-alphabet token', () => {
  const { string } = generator(5)
  for (const [length, floor] of [[32, 0.95], [40, 0.97], [64, 0.99]]) {
    let caught = 0
    for (let i = 0; i < 1000; i++) if (redactSecretText(`token ${string(length, ALNUM)}`) === `token ${MASK}`) caught++
    assert.ok(caught / 1000 >= floor, `length ${length}: caught ${caught} of 1000`)
  }
})

test('adversarial input stays linear: a long run of -eyJ with no dots', () => {
  // A word-boundary JWT pattern took about 30 s on 512 KB of this.
  const text = '-eyJ' + 'aaaaaaaa-eyJ'.repeat(87382)
  const started = performance.now()
  redactSecretText(text)
  assert.ok(performance.now() - started < 2000, 'took more than 2 s on 1 MB')
})

test('adversarial input stays linear: a database URL scheme before a long colon run', () => {
  // The user part used to take `:`, which made these 1.6 s and 3.3 s at 64 KB.
  for (const text of ['postgres://' + 'a:'.repeat(32768), 'redis://u:' + ':'.repeat(65536)]) {
    const started = performance.now()
    assert.equal(redactSecretText(text), text)
    assert.ok(performance.now() - started < 200, 'took more than 200 ms on 64 KB')
  }
  // A password may still hold `:`, and the whole URL is masked as before.
  assert.equal(redactSecretText('[ mysql://u:p:q@h:3306/x ]'), `[ ${MASK} ]`)
  assert.equal(redactSecretText('[ redis://a:b:c:d@h ]'), `[ ${MASK} ]`)
  // An empty user, the usual Redis form, is masked even when the password holds `:`.
  assert.equal(redactSecretText('[ redis://:pa:ss@cache:6379/0 ]'), `[ ${MASK} ]`)
  assert.equal(redactSecretText('[ redis://:pw@h ]'), `[ ${MASK} ]`)
})

test('a token run of several million characters after a secret prefix neither throws nor changes what is masked', () => {
  // `[x]{n,}` kept a backtrack entry per character and threw a RangeError
  // (Maximum call stack size exceeded) from about 5.6 million (issue #2991).
  const run = ALNUM.repeat(Math.ceil(6_000_000 / ALNUM.length)).slice(0, 6_000_000)
  for (const prefix of ['sk-' + 'ant-', 'sk-' + 'proj-', 'sk-', 'gh' + 'p_', 'github_' + 'pat_', 'xo' + 'xb-', 'Bearer ', 'sk_' + 'live_']) {
    assert.equal(redactSecretText(`before ${prefix}${run} after`), `before ${MASK} after`, prefix)
  }
  assert.equal(redactSecretText(`password=${run} after`), `password=${MASK} after`)
  // Runs no rule matches are left alone: dashes give `\b` no word to end on,
  // base64url JSON with no dots is not a JWT, and both are past the heuristic's length.
  for (const text of ['x sk-' + 'ant-' + '-'.repeat(6_000_000), 'payload: eyJ' + run]) assert.equal(redactSecretText(text), text)
})

test('the heuristic false-positive bound: no realistic non-secret token in the corpus is masked', () => {
  const { rand, pick, string, bytes } = generator(1)
  const capitalized = () => { const word = pick(WORDS); return word[0].toUpperCase() + word.slice(1) }
  const camel = () => {
    let name = pick(WORDS)
    while (name.length < 32) name += capitalized()
    return name + (rand() < 0.5 ? String(Math.floor(rand() * 100)) : '')
  }
  const sentence = () => Array.from({ length: 6 + Math.floor(rand() * 10) }, () => pick(WORDS)).join(' ')
  /** @type {Record<string, () => string>} */
  const corpus = {
    commitSha: () => string(40, HEX),
    sha256: () => string(64, HEX),
    uuid: () => [8, 4, 4, 4, 12].map(n => string(n, HEX)).join('-'),
    ulid: () => string(26, '0123456789ABCDEFGHJKMNPQRSTVWXYZ'),
    camelCase: camel,
    pascalWithDigits: () => {
      let name = ''
      while (name.length < 34) name += capitalized() + (rand() < 0.3 ? String(Math.floor(rand() * 10)) : '')
      return name
    },
    snakeCase: () => {
      let name = pick(WORDS)
      while (name.length < 36) name += '_' + pick(WORDS)
      return name + '_' + Math.floor(rand() * 1000)
    },
    path: () => '/Users/dev/' + Array.from({ length: 4 }, camel).join('/') + '.js',
    base64Blob: () => bytes(300).toString('base64'),
    base64urlBlob: () => bytes(200).toString('base64url'),
    dataUrl: () => 'data:image/png;base64,' + bytes(120).toString('base64'),
    npmIntegrity: () => 'sha512-' + bytes(64).toString('base64'),
    paddedBase64: () => bytes([32, 64, 80][Math.floor(rand() * 3)]).toString('base64'),
    escapedPaddedBase64: () => 'line\\n' + bytes(32).toString('base64'),
    windowsPathPaddedBase64: () => 'C:\\d\\' + bytes(32).toString('base64'),
    goSum: () => 'golang.org/x/text v0.14.0 h1:' + bytes(32).toString('base64'),
    digestHeader: () => 'Digest: sha-256=' + bytes(32).toString('base64'),
    sshFingerprint: () => 'SHA256:' + bytes(32).toString('base64').replace(/=+$/, ''),
    sshPublicKey: () => 'ssh-ed25519 ' + Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), bytes(32)]).toString('base64') + ' dev@host',
    pemCertificate: () => '-----BEGIN CERTIFICATE-----\n' + (bytes(600).toString('base64').match(/.{1,64}/g) ?? []).join('\n') + '\n-----END CERTIFICATE-----',
    completionId: () => 'chatcmpl-' + string(29, ALNUM),
    toolUseId: () => 'toolu_' + string(24, ALNUM),
    encodedProse: () => Buffer.from(sentence()).toString('base64'),
    prose: sentence,
  }
  /** @type {Record<string, number>} */
  const masked = {}
  for (const [name, make] of Object.entries(corpus)) {
    masked[name] = 0
    for (let i = 0; i < 1000; i++) {
      const text = `value ${make()} end`
      if (redactSecretText(text) !== text) masked[name]++
    }
  }
  assert.deepEqual(masked, Object.fromEntries(Object.keys(corpus).map(name => [name, 0])))
})

// An AWS secret access key is 40 base64 characters and usually holds a `/` or
// `+`, which the entropy heuristic reads as a path; a session token is
// hundreds long. Neither is recognizable on its own, so both are masked by
// the name AWS writes them under, in the credentials file, the CLI's cache
// and STS JSON, and the environment (LLP 0503#export-seam, AWS credentials).
test('an AWS secret access key and session token are masked in the credentials file, JSON and environment forms', () => {
  const { string } = generator(23)
  const B64 = ALNUM + '+/'
  const keyId = 'AK' + 'IA' + string(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')
  const secret = string(18, B64) + '/' + string(21, B64)
  const token = 'IQoJb3JpZ2lu' + string(600, B64) + '=='
  const masked = [
    [`[default]\naws_access_key_id = ${keyId}\naws_secret_access_key = ${secret}\naws_session_token = ${token}\n`,
      `[default]\naws_access_key_id = ${MASK}\naws_secret_access_key = ${MASK}\naws_session_token = ${MASK}\n`],
    [`{"Credentials": {"AccessKeyId": "${keyId}", "SecretAccessKey": "${secret}", "SessionToken": "${token}"}}`,
      `{"Credentials": {"AccessKeyId": "${MASK}", "SecretAccessKey": "${MASK}", "SessionToken": "${MASK}"}}`],
    [`{\\"SecretAccessKey\\":\\"${secret}\\",\\"SessionToken\\":\\"${token}\\"}`,
      `{\\"SecretAccessKey\\":\\"${MASK}\\",\\"SessionToken\\":\\"${MASK}\\"}`],
    [`AWS_SECRET_ACCESS_KEY=${secret}\nAWS_SESSION_TOKEN=${token}`, `AWS_SECRET_ACCESS_KEY=${MASK}\nAWS_SESSION_TOKEN=${MASK}`],
    [`export AWS_SECRET_ACCESS_KEY="${secret}"`, `export AWS_SECRET_ACCESS_KEY="${MASK}"`],
    [`credentials: { secretAccessKey: '${secret}' }`, `credentials: { secretAccessKey: '${MASK}' }`],
  ]
  for (const [text, expected] of masked) assert.equal(redactSecretText(text), expected)
})

// Issue #3300: `\b` cannot start a name after an underscore or inside camelCase.
test('a credential name is masked with a prefix as without one, in every form it is written', () => {
  const value = 'made-up-Value-1234'
  for (const name of ['password', 'passwd', 'api_key', 'access_token', 'client_secret', 'secret_key', 'secret_access_key', 'aws_session_token']) {
    const camel = name.replace(/_(.)/g, (_, letter) => letter.toUpperCase())
    const names = [name, 'acme_' + name, 'acme-' + name.replaceAll('_', '-'), 'acme' + camel[0].toUpperCase() + camel.slice(1)]
    for (const written of [...names, ...names.map(each => each.toUpperCase())]) {
      for (const form of [`${written}=@`, `export ${written}='@'`, `${written}: @`, `{"${written}": "@"}`, `{\\"${written}\\":\\"@\\"}`]) {
        assert.equal(redactSecretText(form.replace('@', value)), form.replace('@', MASK))
      }
      assert.ok(CREDENTIAL_KEYS.test(written), written)
    }
  }
})

test('a name that only looks like a credential name keeps its value', () => {
  for (const text of ['PORT=3000', 'MONKEY=banana', 'ACME_PASSWORD_MIN_LENGTH=12', 'acmePasswordLabel: "Your password"',
    'KEYBOARD_LAYOUT=german', 'primary_key: account_id', 'PASSWORDLESS=enabled', 'the ACME_API_KEY field is shown once']) {
    assert.equal(redactSecretText(text), text)
  }
  for (const name of ['monkey', 'password_min_length', 'keyboard', 'primary_key', 'tokens']) assert.ok(!CREDENTIAL_KEYS.test(name), name)
})

test('an unquoted word of code is no value of a prefixed name, anything more is', () => {
  for (const text of ['resetPassword = async () => {', 'forgotPassword: true', 'const dbPassword = await read()', 'openaiApiKey: string',
    'dbPassword: string | null', '{ dbPassword: string }', '"ACME_API_KEY": null,', 'ACME_PASSWORD=None']) {
    assert.equal(redactSecretText(text), text)
  }
  for (const value of ['trueblue1', 'string-1234', 'null.and.void', 'async1', 'hunter(2)', 'true!', 'function(x', 'true)zzz']) {
    assert.equal(redactSecretText(`ACME_PASSWORD=${value} next`), `ACME_PASSWORD=${MASK} next`)
  }
  for (const value of ['true', 'string', 'function(x']) {
    assert.equal(redactSecretText(`ACME_PASSWORD="${value}"`), `ACME_PASSWORD="${MASK}"`)
  }
})

test('an empty value takes nothing from the next line, nor the next name on its own', () => {
  // The last three are line breaks as escaped text writes them.
  for (const end of ['\n', '\r\n', '\n\n  ', '\r\n\t', '\\n', '\\r\\n', '\\\\n']) {
    for (const [text, expected] of [
      ['DB_PASSWORD=@PORT=3000', 'DB_PASSWORD=@PORT=3000'],
      ['DB_PASSWORD=made-up-1234@PORT=3000', `DB_PASSWORD=${MASK}@PORT=3000`],
      ['DB_PASSWORD=@ACME_API_KEY="made-up-1234"', `DB_PASSWORD=@ACME_API_KEY="${MASK}"`],
      ['adminPassword:@dbPassword: made-up-1234', `adminPassword:@dbPassword: ${MASK}`],
      ['adminPassword:@"dbPassword": "made-up-1234"', `adminPassword:@"dbPassword": "${MASK}"`],
      ["adminPassword: @'dbPassword': 'made-up-1234'", `adminPassword: @'dbPassword': '${MASK}'`],
      ['db_password =@service.api-key = made-up-1234', `db_password =@service.api-key = ${MASK}`],
      ['acmeSessionToken:@"dbPassword": "made-up-1234"', `acmeSessionToken:@"dbPassword": "${MASK}"`],
    ]) assert.equal(redactSecretText(text.replace('@', end)), expected.replace('@', end))
  }
  for (const [text, expected] of [
    ['DB_PASSWORD= ACME_API_KEY="made-up-1234"', `DB_PASSWORD= ACME_API_KEY="${MASK}"`],
    ["DB_PASSWORD=\tdbPassword='made-up-1234'", `DB_PASSWORD=\tdbPassword='${MASK}'`],
    ['ACME_PASSWORD= ACME_SESSION_TOKEN="made-up-1234"', `ACME_PASSWORD= ACME_SESSION_TOKEN="${MASK}"`],
    ['adminPassword: "dbPassword": "made-up-1234"', `adminPassword: "dbPassword": "${MASK}"`],
    ["adminPassword: 'dbPassword' : 'made-up-1234'", `adminPassword: 'dbPassword' : '${MASK}'`],
    ['adminPassword: \\"dbPassword\\": \\"made-up-1234\\"', `adminPassword: \\"dbPassword\\": \\"${MASK}\\"`],
    ['acmeSessionToken: "dbPassword": "made-up-1234"', `acmeSessionToken: "dbPassword": "${MASK}"`],
    // Without the second quote before the sign it is a value.
    ['dbPassword: "aPassword=="', `dbPassword: "${MASK}"`],
    ["dbPassword: 'aPassword:1'", `dbPassword: '${MASK}'`],
    // Escaped text: each line for itself, and a value ends at the break.
    ['DB_PASSWORD=made-up-1234\\nACME_API_KEY=\\"made-up-5678\\"', `DB_PASSWORD=${MASK}\\nACME_API_KEY=\\"${MASK}\\"`],
    ['dbPassword: string\\n  acmeApiKey: string\\r\\n', 'dbPassword: string\\n  acmeApiKey: string\\r\\n'],
    ['ACME_PASSWORD=made\\up\\1234 rest', `ACME_PASSWORD=${MASK} rest`],
    ['ACME_PASSWORD=made-up\\nine', `ACME_PASSWORD=${MASK}\\nine`],
  ]) assert.equal(redactSecretText(text), expected)
})

test('a prefixed name takes nothing from what the other rules mask', () => {
  for (const [text, expected] of [
    ['password="function(x"', `password="${MASK}"`],
    ['api_key=true)zzz', `api_key=${MASK}`],
    ['password: string', `password: ${MASK}`],
    ['password = async () => {', `password = ${MASK} () => {`],
    // Two names, one value: the plain name keeps it.
    ['dbPassword: password = "madeup82"', `dbPassword: password = "${MASK}"`],
    ['acmeApiKey=password:madeup82', `acmeApiKey=${MASK}`],
    ['dbPassword=api_key="madeup82" rest', `dbPassword=${MASK}"${MASK}" rest`],
    ['dbPassword: X-Amz-Security-Token="madeup82"', `dbPassword: ${MASK}"${MASK}"`],
    [`dbPassword: a,${generator(41).string(40, ALNUM)}`, `dbPassword: a,${MASK}`],
  ]) assert.equal(redactSecretText(text), expected)
})

test('a long run of prefix-like characters is read in linear time', () => {
  for (const unit of ['A', 'ACME_', 'acme_password', 'secret_', 'API_KEY ', 'password  =', 'password: true ', 'password=' + ' '.repeat(5000), 'ACME_PASSWORD= ', 'ACME_PASSWORD= ' + 'a'.repeat(5000) + '_password=',
    'ACME_PASSWORD=made-up\\n', 'ACME_PASSWORD=\\n', 'ACME_PASSWORD= "']) {
    const text = unit.repeat(2_000_000 / unit.length)
    const started = performance.now()
    redactSecretText(text)
    CREDENTIAL_KEYS.test(text)
    assert.ok(performance.now() - started < 2000, unit)
  }
})

test('a session token key counts only where AWS writes it: quoted, or with the aws prefix', () => {
  const kept = [
    'const sessionToken = createSessionToken(user)',
    'session_token: request.cookies.sid',
    'the aws_secret_access_key field is shown once',
    'AWS_SECRET_ACCESS_KEY=',
  ]
  for (const text of kept) assert.equal(redactSecretText(text), text, text)
})

test('the AWS CLI cache is a sensitive file, like the credentials file', () => {
  assert.equal(isSensitiveFile('/home/u/.aws/cli/cache/1f2e3d4c5b6a.json'), true)
  assert.equal(isSensitiveFile('C:\\Users\\u\\.aws\\cli\\cache\\1f2e3d4c5b6a.json'), true)
  assert.equal(isSensitiveFile('/home/u/.aws/credentials'), true)
  assert.equal(isSensitiveFile('/home/u/project/cli/cache/data.json'), false)
  assert.equal(isSensitiveFile('/home/u/.aws/cli/alias'), false)
})

test('AWS credentials under a prefixed name, an unquoted SDK key, X-Amz-Security-Token and a create-access-key text line are masked', () => {
  const { string } = generator(29)
  const B64 = ALNUM + '+/'
  const keyId = 'AS' + 'IA' + string(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')
  const secret = string(18, B64) + '/' + string(21, B64)
  const token = 'IQoJb3JpZ2lu' + string(300, B64) + '=='
  const masked = [
    // A name with a prefix: `\b` cannot start after an underscore.
    [`TF_VAR_aws_secret_access_key=${secret}`, `TF_VAR_aws_secret_access_key=${MASK}`],
    [`MY_AWS_SESSION_TOKEN=${token}`, `MY_AWS_SESSION_TOKEN=${MASK}`],
    // An unquoted session token key with a quoted value: Node's own printout of SDK credentials, and YAML.
    [`{ accessKeyId: '${keyId}', secretAccessKey: '${secret}', sessionToken: '${token}' }`,
      `{ accessKeyId: '${MASK}', secretAccessKey: '${MASK}', sessionToken: '${MASK}' }`],
    [`SessionToken: "${token}"`, `SessionToken: "${MASK}"`],
    // A presigned URL keeps the rest of its query; a debug header may print bytes.
    [`https://b.s3.amazonaws.com/k?X-Amz-Security-Token=${token.replace(/[+/=]/g, '')}&X-Amz-Signature=abc`,
      `https://b.s3.amazonaws.com/k?X-Amz-Security-Token=${MASK}&X-Amz-Signature=abc`],
    [`{'X-Amz-Security-Token': b'${token}'}`, `{'X-Amz-Security-Token': b'${MASK}'}`],
    // create-access-key --output text, and a one-row table.
    [`ACCESSKEY\t${'AK' + 'IA' + string(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')}\t2026-12-04T00:00:00Z\t${secret}\tActive\tu`,
      `ACCESSKEY\t${MASK}\t2026-12-04T00:00:00Z\t${MASK}\tActive\tu`],
    [`|  ${keyId}  |  ${secret}  |`, `|  ${MASK}  |  ${MASK}  |`],
  ]
  for (const [text, expected] of masked) assert.equal(redactSecretText(text), expected)
  // Kept: code that names the key without a quoted value, and a 40-character run on a line with no key id.
  for (const text of ['sessionToken: string', 'const sessionToken = getToken()', `commit ${string(40, HEX)}`]) {
    assert.equal(redactSecretText(text), text, text)
  }
})

test('the key-id line rule stays bounded on a long line of ids', () => {
  const ids = Array.from({ length: 50000 }, (_, i) => 'AK' + 'IA' + String(i).padStart(16, 'A').replace(/[0-9]/g, (d) => 'ABCDEFGHIJ'[Number(d)])).join(' ')
  const started = performance.now()
  redactSecretText(ids)
  assert.ok(performance.now() - started < 2000, 'linear in the number of ids')
})

// Issue #3115 (LLP 0640): an STS session token is recognized by the prefix its
// encoding starts with, whatever surrounds it, and every 40-character run near
// a key id is masked, not only the first.
const STS_PREFIXES = ['IQoJb3JpZ2lu', 'FwoGZXIvYXdz', 'FQoGZXIvYXdz', 'AQoDYXdz']

test('an STS session token with no field name beside it is masked by its prefix', () => {
  const { string } = generator(31)
  const B64 = ALNUM + '+/'
  for (const prefix of STS_PREFIXES) {
    const token = prefix + string(600, B64) + '='
    const masked = [
      // Printed on a line of its own, quoted in an error, unquoted in YAML,
      // and under a generic name in Terraform and CloudFormation output.
      [`$ echo $TOKEN\n${token}\n$`, `$ echo $TOKEN\n${MASK}\n$`],
      [`An error occurred: the security token '${token}' is invalid`, `An error occurred: the security token '${MASK}' is invalid`],
      [`Credentials:\n  SessionToken: ${token}\n  Expiration: 2026-12-04T14:00:00Z`, `Credentials:\n  SessionToken: ${MASK}\n  Expiration: 2026-12-04T14:00:00Z`],
      [`output "value" {\n  value = "${token}"\n}`, `output "value" {\n  value = "${MASK}"\n}`],
      [`{"value": {"sensitive": false, "type": "string", "value": "${token}"}}`, `{"value": {"sensitive": false, "type": "string", "value": "${MASK}"}}`],
      [`{"OutputKey": "Token", "OutputValue": "${token}"}`, `{"OutputKey": "Token", "OutputValue": "${MASK}"}`],
    ]
    for (const [text, expected] of masked) assert.equal(redactSecretText(text), expected, prefix)
  }
})

test('an STS prefix inside a longer base64 run, or on a run under 300 characters, is kept', () => {
  const { string } = generator(37)
  const B64 = ALNUM + '+/'
  const kept = [
    // A blob that happens to hold the prefix after its start.
    `data:application/octet-stream;base64,${string(64, B64)}IQoJb3JpZ2lu${string(600, B64)}`,
    // Shorter than any session token.
    `IQoJb3JpZ2lu${string(200, B64)}`,
    `prefix IQoJb3JpZ2lu then words`,
  ]
  for (const text of kept) assert.equal(redactSecretText(text), text, text.slice(0, 60))
})

test('every 40-character run near a key id is masked, so a commit SHA between the id and the secret no longer hides it', () => {
  const { string } = generator(41)
  const B64 = ALNUM + '+/'
  const keyId = 'AK' + 'IA' + string(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')
  const secret = string(18, B64) + '/' + string(21, B64)
  const sha = string(40, HEX)
  assert.equal(redactSecretText(`${keyId} ${sha} ${secret}`), `${MASK} ${MASK} ${MASK}`)
  assert.equal(redactSecretText(`${keyId}\t${sha}\t${string(40, HEX)}\t${secret}\tActive`), `${MASK}\t${MASK}\t${MASK}\t${MASK}\tActive`)
  // Still bounded: a run that starts more than 120 characters after the id,
  // or on the next line, or one padded with `=`, is kept.
  const far = `${keyId} ${'.'.repeat(121)}${secret}`
  assert.equal(redactSecretText(far), `${MASK} ${'.'.repeat(121)}${secret}`)
  assert.equal(redactSecretText(`${keyId}\n${sha}`), `${MASK}\n${sha}`)
  const padded = string(40, HEX) + '='
  assert.equal(redactSecretText(`${keyId} ${padded}`), `${MASK} ${padded}`)
  // A run right after the id (no separator) is not one the rule starts on.
  assert.equal(redactSecretText(`${keyId}/${string(39, ALNUM)}`).includes(MASK), true)
})

// Known misses (LLP 0640#misses). These pin what is NOT masked, so nobody
// later believes it is: a bare 40-character secret access key holding `/` or
// `+` with no key id or field name near it, a session token broken across
// lines, and a session token under 300 characters or with a prefix the rule
// does not know. If a rule ever covers one, change its test on purpose.
test('KNOWN MISS: a secret access key with no field name and no key id near it is not masked', () => {
  const { string } = generator(43)
  const B64 = ALNUM + '+/'
  const secret = string(18, B64) + '/' + string(21, B64)
  for (const text of [
    `$ echo $SECRET\n${secret}\n$`,
    `{"OutputKey": "SecretKey", "OutputValue": "${secret}"}`,
    `output "value" {\n  value = "${secret}"\n}`,
  ]) assert.equal(redactSecretText(text), text, text.slice(0, 40))
})

test('KNOWN MISS: a session token or secret broken across lines keeps the pieces the rules cannot see', () => {
  const { string } = generator(47)
  const B64 = ALNUM + '+/'
  const token = 'IQoJb3JpZ2lu' + string(600, B64)
  // Wrapped at 76 characters, as base64 tools wrap: no line is 300 long.
  const wrapped = token.match(/.{1,76}/g)?.join('\n') ?? ''
  const out = redactSecretText(wrapped)
  assert.equal(out.includes(token.slice(76, 152)), true, 'the second line of a wrapped token is kept')
  // A secret split over two lines: neither half is 40 characters.
  const secret = string(18, B64) + '/' + string(21, B64)
  const key = 'AK' + 'IA' + string(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')
  const split = `${key} ${secret.slice(0, 20)}\n${secret.slice(20)}`
  assert.equal(redactSecretText(split), `${MASK} ${secret.slice(0, 20)}\n${secret.slice(20)}`)
})

test('the session-token and key-id rules stay linear on pathological input', () => {
  const B64 = ALNUM + '+/'
  const mb = 1 << 20
  const run = B64.repeat(Math.ceil(mb / B64.length)).slice(0, mb)
  const keyId = 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP'
  const cases = [
    'IQoJb3JpZ2lu' + run,
    '/'.repeat(mb),
    'IQoJb3JpZ2lu '.repeat(mb / 13),
    (keyId + ' ' + 'a'.repeat(40) + ' ').repeat(Math.floor(mb / 62)),
    (keyId + ' ').repeat(Math.floor(mb / 21)) + run,
  ]
  for (const text of cases) {
    const started = performance.now()
    redactSecretText(text)
    assert.ok(performance.now() - started < 2000, `took more than 2 s on 1 MB of ${text.slice(0, 16)}`)
  }
})

test('KNOWN MISS: a session token under 300 characters, or with a prefix the rule does not know, is not masked', () => {
  const { string } = generator(53)
  const B64 = ALNUM + '+/'
  // Shorter than the rule's 300, though it opens with a known prefix.
  const short = 'IQoJb3JpZ2lu' + string(260, B64) + '='
  // Long enough, but its opening is not one of the four prefixes (LLP 0640#sts-token).
  const unknownPrefix = 'IgoJb3JpZ2lu' + string(600, B64) + '='
  for (const token of [short, unknownPrefix]) {
    const text = `An error occurred: the security token '${token}' is invalid`
    assert.equal(redactSecretText(text), text, token.slice(0, 16))
  }
})
