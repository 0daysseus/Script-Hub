const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const test = require('node:test')

const parser = fs.readFileSync(path.join(__dirname, '..', 'Rewrite-Parser.beta.js'), 'utf8')
const ruleParser = fs.readFileSync(path.join(__dirname, '..', 'rule-parser.beta.js'), 'utf8')

async function convert(source, target, httpBodies = {}, sourceType = 'loon-plugin', queryParams = {}, runtime = {}) {
  let doneValue
  const notifications = []
  const logs = []
  const encoded = encodeURIComponent(source)
  const extraQuery = Object.entries(queryParams)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&')
  const sourceUrl = runtime.sourceUrl || 'http://local.text'
  const requestUrl = runtime.requestUrl || `https://script.hub/file/_start_/${sourceUrl}/_end_/?type=${sourceType}&target=${target}&localtext=${encoded}${extraQuery ? `&${extraQuery}` : ''}`

  const context = {
    console: {
      log: (...args) => logs.push(args.join(' ')),
      warn: (...args) => logs.push(args.join(' ')),
      error: (...args) => logs.push(args.join(' ')),
    },
    Date,
    Error,
    JSON,
    Math,
    RegExp,
    String,
    Number,
    Object,
    Array,
    Map,
    Set,
    URL,
    URLSearchParams,
    Promise,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    encodeURIComponent,
    decodeURIComponent,
    parseInt,
    parseFloat,
    isFinite,
    setTimeout,
    clearTimeout,
    $request: { url: requestUrl, method: 'GET', headers: runtime.requestHeaders || {} },
    $response: { body: '' },
    $done: value => {
      doneValue = value
    },
    $argument: runtime.argument || '',
    $environment: { 'surge-version': 'test' },
    $persistentStore: {
      read: key => runtime.store?.[key] ?? null,
      write: () => true,
    },
    $notification: {
      post: (...args) => notifications.push(args),
    },
    $httpClient: {
      get: (options, callback) => {
        const body = Object.prototype.hasOwnProperty.call(httpBodies, options?.url) ? httpBodies[options.url] : ''
        const status = runtime.httpStatus || 200
        callback(null, { status, statusCode: status, headers: {} }, body)
      },
      post: (options, callback) => callback(null, { status: 200, statusCode: 200, headers: {} }, ''),
    },
  }
  context.globalThis = context

  vm.runInNewContext(runtime.parser || parser, context, { filename: runtime.parser ? 'rule-parser.beta.js' : 'Rewrite-Parser.beta.js' })
  for (let i = 0; i < 100 && !doneValue; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(doneValue, `${target} conversion did not finish`)
  const body = doneValue?.response?.body ?? doneValue?.body ?? ''
  return { body, notifications, logs }
}

// Stash http.mock entries are written as JSON strings, which are also YAML double-quoted scalars.
function stashMockEntries(body) {
  const quoted = '("(?:[^"\\\\]|\\\\.)*")'
  const pattern = new RegExp(
    `(#?)\\s*- match: ${quoted}\\n#?\\s+(text|base64): ${quoted}(?:\\n#?\\s+status-code: (\\d+))?(?:\\n#?\\s+headers:\\n#?\\s+"Content-Type": ${quoted})?`,
    'g'
  )
  return [...body.matchAll(pattern)].map(match => ({
    disabled: match[1] === '#',
    match: JSON.parse(match[2]),
    kind: match[3],
    value: JSON.parse(match[4]),
    status: match[5] ? Number(match[5]) : undefined,
    type: match[6] ? JSON.parse(match[6]) : undefined,
  }))
}

function sectionLines(body, sectionName) {
  const headers = ['[Rule]', '[Rewrite]', '[Script]', '[Body Rewrite]', '[Header Rewrite]', '[Map Local]', '[MITM]']
  const header = `[${sectionName}]`
  const start = body.indexOf(header)
  assert.ok(start >= 0, `${header} is missing`)
  const next = headers
    .map(candidate => body.indexOf(candidate, start + header.length))
    .filter(index => index >= 0)
    .sort((a, b) => a - b)[0] ?? body.length
  return body
    .slice(start + header.length, next)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
}

test('native Rewrite actions use the supported target matrix without losing rules', async () => {
  const source = [
    'request if ${url} ~= /move/ then redirect(302, "https://example.com/new")',
    'response if ${url} ~= /json/ then response.json.delete("ad")',
    'response if ${url} ~= /body/ then response.body.replace(/old/, "new")',
    'response if ${url} ~= /header/ then response.header.set("X-Test", "yes")',
    'request if ${url} ~= /mock/ then reject_dict(201)',
  ].join('\n')
  for (const target of ['surge-module', 'shadowrocket-module', 'loon-plugin', 'stash-stoverride']) {
    const { body, notifications } = await convert(source, target)
    assert.doesNotMatch(JSON.stringify(notifications), /不支持以下内容/)
    if (target === 'loon-plugin') {
      for (const line of source.split('\n')) assert.ok(body.includes(line))
    } else if (target === 'stash-stoverride') {
      assert.match(body, /url-rewrite:[\s\S]*https:\/\/example.com\/new 302/)
      assert.match(body, /body-rewrite:[\s\S]*response-jq.*delpaths/)
      assert.match(body, /response-replace-regex.*old.*new/)
      assert.match(body, /header-rewrite:[\s\S]*response-add/)
      assert.match(body, /body response-replace-regex old new/)
      assert.deepEqual(stashMockEntries(body).map(({ match, value, status }) => [match, value, status]), [['mock', '{}', 201]])
      assert.doesNotMatch(body, /reject-dict|echoResponse/)
    } else {
      assert.equal(sectionLines(body, 'Map Local').length, 1)
      assert.equal(sectionLines(body, 'Body Rewrite').length, 2)
      assert.equal(sectionLines(body, 'Header Rewrite').length, 2)
    }
  }
  const unknown = await convert(source, 'unknown-module')
  assert.match(JSON.stringify(unknown.notifications), /当前目标不支持转换：unknown-module/)
})

test('Stash Map Local preserves exact status and escaped text in native mocks and remote URLs in echo arguments', async () => {
  const entries = [
    ['reject_array(404)', '[]', 'text', 404, 'application/json'],
    ['reject(503, "x")', 'x', 'text', 503, 'text/plain'],
    ['reject(204)', '', 'text', 204, 'text/plain'],
    ['response.body.mock("json", "a status-code=503 header=evil data-type=file b", 201)', 'a status-code=503 header=evil data-type=file b', 'text', 201, 'application/json'],
    ['response.body.mock("text", "first\\tsecond\\rthird\\r\\nend", 203)', 'first\tsecond\rthird\r\nend', 'text', 203, 'text/plain'],
    ['response.body.mock("json", `{"s":"a&b=c%20", "n":"quote\\""}`, 201)', '{"s":"a&b=c%20", "n":"quote\\""}', 'text', 201, 'application/json'],
    ['response.body.mock("text", "first\\nsecond\\\\end", 202)', 'first\nsecond\\end', 'text', 202, 'text/plain'],
    ['response.body.mock_file("png", "https://example.com/blank200.png?a=1&b=2", 206)', 'https://example.com/blank200.png?a=1&b=2', 'url', 206, 'image/png'],
  ]
  const source = entries.map(([action], i) => `${action.startsWith('response.') ? 'response' : 'request'} if \${url} ~= /mock${i}/ then ${action}`).join('\n')
  const { body, notifications } = await convert(source, 'stash-stoverride')
  assert.doesNotMatch(JSON.stringify(notifications), /不支持以下内容/)
  const mocks = stashMockEntries(body)
  const textEntries = entries.filter(entry => entry[2] === 'text')
  assert.equal(mocks.length, textEntries.length)
  textEntries.forEach(([, value, , status, type], i) => {
    assert.deepEqual(mocks[i], { disabled: false, match: `mock${i}`, kind: 'text', value, status, type })
  })
  const args = [...body.matchAll(/argument: \|-\n\s+([^\n]+)/g)].map(match => match[1])
  const urlEntries = entries.filter(entry => entry[2] === 'url')
  assert.equal(args.length, urlEntries.length)
  const echo = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'echo-response.js'), 'utf8')
  for (let i = 0; i < urlEntries.length; i++) {
    const [, value, kind, status, type] = urlEntries[i]
    const decoded = new URLSearchParams(decodeURIComponent(args[i]))
    assert.equal(decoded.get(kind), value)
    assert.equal(decoded.get('status-code'), String(status))
    assert.equal(decoded.get('type'), type)
    let output
    vm.runInNewContext(echo, {
      $argument: args[i], $environment: { 'stash-version': 'test' },
      console: { log() {} }, $done: result => { output = result },
      $notification: { post() {} },
      $httpClient: { get: (options, callback) => {
        assert.equal(options.url, value)
        callback(null, { status: 200, headers: { 'content-type': type } }, 'remote-body')
      } },
    })
    for (let j = 0; j < 100 && !output; j++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(output?.response?.status, status)
    assert.equal(output.response.body, kind === 'url' ? 'remote-body' : value)
    assert.ok(Object.values(output.response.headers).some(header => header.startsWith(type)))
  }
})

test('Stash maps canonical Loon reject_dict, reject_array, and empty reject to native actions', async () => {
  const source = [
    'request if ${url} ~= /dict-200/i then reject_dict(200)',
    'request if ${url} ~= /array-200/i then reject_array(200)',
    'request if ${url} ~= /empty-200/i then reject(200)',
    'request if ${url} ~= /dict-404/i then reject_dict(404)',
    'response if ${url} ~= /space-200/i then response.body.mock("text", " ", 200)',
  ].join('\n')
  const { body, notifications } = await convert(source, 'stash-stoverride')
  assert.match(body, /- >-[\s\S]*dict-200 - reject-dict/)
  assert.match(body, /- >-[\s\S]*array-200 - reject-array/)
  assert.match(body, /- >-[\s\S]*empty-200 - reject-200/)
  assert.doesNotMatch(body, /match: "?\(\?i\)(?:dict-200|array-200|empty-200)/)
  // Non-200 and a real single-space body keep their exact status and body as native mocks.
  assert.deepEqual(stashMockEntries(body).map(({ match, value, status }) => [match, value, status]), [
    ['(?i)dict-404', '{}', 404],
    ['(?i)space-200', ' ', 200],
  ])
  assert.doesNotMatch(JSON.stringify(notifications), /不支持以下内容/)
})

test('Stash uses native reject only for exact empty text 404 mocks', async () => {
  const source = [
    'request if ${url} ~= /empty-404/ then reject(404)',
    'request if ${url} ~= /text-404/ then reject(404, "")',
    'response if ${url} ~= /space-404/ then response.body.mock("text", " ", 404)',
    'response if ${url} ~= /json-404/ then response.body.mock("json", "{}", 404)',
    'response if ${url} ~= /body-404/ then response.body.mock("text", "custom", 404)',
  ].join('\n')
  const { body, notifications } = await convert(source, 'stash-stoverride')
  assert.match(body, /empty-404 - reject\n/)
  assert.match(body, /text-404 - reject\n/)
  assert.deepEqual(stashMockEntries(body).map(({ match, value, status }) => [match, value, status]), [
    ['space-404', ' ', 404],
    ['json-404', '{}', 404],
    ['body-404', 'custom', 404],
  ])
  assert.doesNotMatch(body, /argument: \|-/)
  assert.doesNotMatch(JSON.stringify(notifications), /不支持以下内容/)
})

test('real TestFlight source retains its sole body replacement and missing-policy notice', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'fixtures', 'testflight_region_unlock.lpx'), 'utf8')
  for (const target of ['stash-stoverride', 'surge-module', 'shadowrocket-module']) {
    const { body, notifications } = await convert(source, target)
    assert.ok(body.includes('storefrontId'))
    assert.ok(body.includes('143441-19,29'))
    assert.doesNotMatch(JSON.stringify(notifications), /正则缺少|Loon v2:/)
    if (target === 'stash-stoverride') assert.match(JSON.stringify(notifications), /未指定策略/)
    if (target === 'stash-stoverride') assert.equal((body.match(/request-replace-regex/g) || []).length, 1)
    else assert.equal(sectionLines(body, 'Body Rewrite').length, 1)
  }
})

test('body regex arguments preserve commas, quotes, classes, escapes, and paired arrays', async () => {
  const patterns = [String.raw`/"a",/`, String.raw`/[/'",()|]+\/[\]a]/`, String.raw`/\[a\],\"x\"/i`]
  for (const regex of patterns) {
    const source = `request if \${url} ~= /install/ then request.body.replace(${regex}, "replacement")`
    for (const target of ['stash-stoverride', 'surge-module']) {
      const { body, notifications } = await convert(source, target)
      assert.ok(body.includes('replacement'), `${regex}: ${JSON.stringify(notifications)}`)
      assert.doesNotMatch(JSON.stringify(notifications), /不支持以下内容/)
    }
  }
  const source = String.raw`request if ${'${url}'} ~= /install/ then request.body.replace([/"a",/, /[/'",()|]+/], ["one", "two"])`
  const { body, notifications } = await convert(source, 'stash-stoverride')
  assert.equal((body.match(/request-replace-regex/g) || []).length, 2)
  assert.doesNotMatch(JSON.stringify(notifications), /不支持以下内容/)
})

test('real Tieba object argument retains its key and enables the downstream video option', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'fixtures', 'tieba_remove_ads.lpx'), 'utf8')
  const stash = await convert(source, 'stash-stoverride')
  const argument = [...stash.body.matchAll(/argument: \|-\n\s+([^\n]+)/g)].map(match => match[1]).find(value => value.startsWith('per_filter_video_thread='))
  assert.equal(argument, 'per_filter_video_thread=${args.per_filter_video_thread}')
  // The Loon select keeps its string options and its default enables the video filter.
  assert.match(
    stash.body,
    /arguments-version: 1\narguments:\n  per_filter_video_thread:\n    type: select\n    title: "拦截推荐页面视频帖"\n    description: "[^"]+"\n    default: "true"\n    options:\n      - value: "true"\n      - value: "false"/
  )
  assert.doesNotMatch(JSON.stringify(stash.notifications), /不支持以下内容/)
  for (const target of ['surge-module', 'shadowrocket-module']) {
    const { body } = await convert(source, target)
    assert.ok(body.includes('per_filter_video_thread="{{{per_filter_video_thread}}}"'))
  }
  const loon = await convert(source, 'loon-plugin')
  assert.ok(loon.body.includes('{${per_filter_video_thread}}'))
})

test('Stash encodes object defaults without changing literal string arguments', async () => {
  const source = [
    '[Argument]',
    'first=input, "a&b=c%20, d", tag=First',
    'second=input, "引号\\\"/空 格", tag=Second',
    '[Script]',
    'request if ${url} ~= /object/ then script("https://example.com/object.js", {${first}, ${second}})',
    'request if ${url} ~= /literal/ then script("https://example.com/literal.js", "first=literal&second=x")',
  ].join('\n')
  const { body, notifications } = await convert(source, 'stash-stoverride')
  const args = [...body.matchAll(/argument: \|-\n\s+([^\n]+)/g)].map(match => match[1])
  // Override parameters reference user values; their defaults live in the declaration.
  assert.equal(args[0], 'first=${args.first}&second=${args.second}')
  assert.match(body, /  first:\n    type: input\n    title: "First"\n    default: "a&b=c%20, d"/)
  assert.match(body, /  second:\n    type: input\n    title: "Second"\n    default: "引号\\"\/空 格"/)
  assert.equal(args[1], 'first=literal&second=x')
  assert.doesNotMatch(JSON.stringify(notifications), /不支持以下内容/)

  // stashArgs=false keeps the previous fixed-default output for Stash versions without override parameters.
  const legacy = await convert(source, 'stash-stoverride', {}, 'loon-plugin', { stashArgs: 'false' })
  const legacyArgs = [...legacy.body.matchAll(/argument: \|-\n\s+([^\n]+)/g)].map(match => match[1])
  assert.equal(legacyArgs[0], `first=${encodeURIComponent('a&b=c%20, d')}&second=${encodeURIComponent('引号"/空 格')}`)
  assert.doesNotMatch(legacy.body, /arguments-version|\$\{args\./)
})

test('real HTTPDNS source preserves all four top-level USER-AGENT and logical rules', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'fixtures', 'block_httpdns.lpx'), 'utf8')
  const { body, notifications } = await convert(source, 'stash-stoverride')
  for (const agent of ['httpdns*', 'httpsdns*', 'Httpdns*', 'Httpsdns*']) assert.ok(body.includes(`USER-AGENT,${agent},REJECT`))
  assert.equal((body.match(/- USER-AGENT,/g) || []).length, 4)
  assert.equal((body.match(/- AND,/g) || []).length, 2)
  assert.doesNotMatch(JSON.stringify(notifications), /USER-AGENT/)
  const variant = await convert('[Rule]\nuser-agent,"Agent With Space*",REJECT', 'stash-stoverride')
  assert.ok(variant.body.includes('USER-AGENT,Agent With Space*,REJECT'))
})

test('real CosmosPodcast Loon plugin maps reject_dict and jq across every supported target', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'fixtures', 'cosmospodcast_remove_ads.lpx'), 'utf8')
  const jqFragment = '.data |= map(select('

  const stash = await convert(source, 'stash-stoverride')
  assert.equal((stash.body.match(/- reject-dict/g) || []).length, 4)
  assert.ok(stash.body.includes(jqFragment) && stash.body.includes('DISCOVERY_HEADER') && stash.body.includes('DISCOVERY_BANNER'))
  assert.doesNotMatch(stash.body, /echoResponse/)
  assert.doesNotMatch(JSON.stringify(stash.notifications), /不支持以下内容/)

  for (const target of ['surge-module', 'shadowrocket-module']) {
    const { body, notifications } = await convert(source, target)
    const maps = sectionLines(body, 'Map Local')
    assert.equal(maps.length, 4)
    assert.ok(
      maps.every(
        line =>
          line.includes('data-type=text') &&
          line.includes('data="{}"') &&
          line.includes('status-code=200') &&
          line.includes('Content-Type:application/json')
      )
    )
    assert.equal(sectionLines(body, 'Body Rewrite').length, 1)
    assert.ok(body.includes(jqFragment))
    assert.doesNotMatch(JSON.stringify(notifications), /不支持以下内容/)
  }

  const loon = await convert(source, 'loon-plugin')
  assert.equal((loon.body.match(/then reject_dict\(200\)/g) || []).length, 4)
  assert.ok(loon.body.includes(jqFragment) && loon.body.includes('DISCOVERY_BANNER'))
  assert.doesNotMatch(JSON.stringify(loon.notifications), /不支持以下内容/)
})

test('failed multi-action rewrites roll back every intermediate output', async () => {
  const source = [
    'request if ${url} ~= /partial-map/ then reject_dict(200) | unknown()',
    'request if ${url} ~= /partial-url/ then redirect(302, "https://example.com/new") | unknown()',
    'response if ${url} ~= /partial-body/ then response.json.delete("ad") | response.header.set("X-Test", "yes") | unknown()',
    'request if ${url} ~= /kept/ then redirect(302, "https://example.com/kept")',
  ].join('\n')
  for (const target of ['surge-module', 'shadowrocket-module', 'stash-stoverride']) {
    const { body, notifications } = await convert(source, target)
    assert.doesNotMatch(body, /partial-map|partial-url|partial-body/)
    assert.match(body, /example.com\/kept/)
    assert.match(JSON.stringify(notifications), /暂不支持 Loon v2 Action：unknown/)
  }
})

test('Stash rejects control characters in body replacements without aborting later rules', async () => {
  for (const control of ['\\t', '\\r', '\\r\\n']) {
    const { body, notifications } = await convert([
      `response if \${url} ~= /bad-control/ then response.body.replace(/old/, "first${control}second")`,
      'request if ${url} ~= /kept/ then redirect(302, "https://example.com/kept")',
    ].join('\n'), 'stash-stoverride')
    assert.doesNotMatch(body, /bad-control/)
    assert.match(body, /example.com\/kept/)
    assert.match(JSON.stringify(notifications), /包含空白/)
    assert.doesNotMatch(JSON.stringify(notifications), /JSON|SyntaxError/)
  }
})

test('Stash adapter failure rolls back output already converted from the same line', async () => {
  const { body, notifications } = await convert([
    'response if ${url} ~= /partial-file/ then response.header.add("X-Test", "yes") | response.body.mock_file("json", "local.json", 200)',
    'request if ${url} ~= /kept/ then redirect(302, "https://example.com/kept")',
  ].join('\n'), 'stash-stoverride')
  assert.doesNotMatch(body, /partial-file|echoResponse|X-Test/)
  assert.match(body, /example.com\/kept/)
  assert.match(JSON.stringify(notifications), /本地 Map Local/)
})

test('Stash native mocks keep non-200 tiny GIFs and Base64 bodies', async () => {
  const { body, notifications } = await convert([
    'request if ${url} ~= /gif-404/ then reject_img(404)',
    'response if ${url} ~= /png-base64/ then response.header.add("X-Test", "yes") | response.body.mock("png", "YWJj", 201, true)',
  ].join('\n'), 'stash-stoverride')
  assert.deepEqual(stashMockEntries(body), [
    { disabled: false, match: 'gif-404', kind: 'base64', value: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', status: 404, type: 'image/gif' },
    { disabled: false, match: 'png-base64', kind: 'base64', value: 'YWJj', status: 201, type: 'image/png' },
  ])
  assert.match(body, /png-base64 response-add X-Test yes/)
  assert.doesNotMatch(JSON.stringify(notifications), /不支持以下内容/)
})

test('Stash keeps commented intermediate mocks disabled and preserves their source notes', async () => {
  const source = '#request if ${url} ~= /disabled-mock/ then reject(404, "off")\n# retained note\nrequest if ${url} ~= /enabled-mock/ then reject(201, "on")'
  const { body } = await convert(source, 'stash-stoverride')
  assert.match(body, /# retained note/)
  assert.match(body, /#\s+- match: "disabled-mock"/)
  assert.match(body, /# retained note\n    - match: "enabled-mock"/)
  assert.deepEqual(stashMockEntries(body).map(({ disabled, match }) => [disabled, match]), [
    [true, 'disabled-mock'],
    [false, 'enabled-mock'],
  ])
  const removed = await convert(source, 'stash-stoverride', {}, 'loon-plugin', { del: 'true' })
  assert.doesNotMatch(removed.body, /disabled-mock/)
})

test('Stash keeps real Rewrite and trigger limitations explicit', async () => {
  const { body, notifications } = await convert([
    'response if ${url} ~= /bad-file/ then response.body.mock_file("json", "local.json", 200)',
    'response if ${url} ~= /bad-condition/ && ${response.status} == 200 then response.json.delete("ad")',
    'response if ${url} ~= /bad-space/ then response.body.replace(/old/, "two words")',
    'bad-dns = type=dns, script-path=https://example.com/dns.js',
    'request if ${url} ~= /good-gif/ then reject_img(200)',
  ].join('\n'), 'stash-stoverride')
  assert.doesNotMatch(body, /bad-file|bad-condition|bad-space|dns\.js/)
  assert.match(body, /good-gif - reject-img/)
  const text = JSON.stringify(notifications)
  assert.match(text, /本地 Map Local/)
  assert.match(text, /包含空白/)
  assert.match(text, /无法等价转换|只转换单一/)
  assert.match(text, /bad-dns = type=dns/)
})

test('legacy Surge Script converts to native Loon v2 Script syntax', async () => {
  const { body, notifications } = await convert(
    [
      '#!name=Legacy script',
      '#!arguments=region:CN,enabled:true',
      '[Script]',
      'api = type=http-request, pattern=^https?:\\/\\/example\\.com\\/api, script-path=https://example.com/a.js, timeout=15, requires-body=true, argument=region={{{region}}}, enabled={{{enabled}}}',
    ].join('\n'),
    'loon-plugin',
    {},
    'surge-module'
  )
  const scripts = sectionLines(body, 'Script')
  assert.equal(scripts.length, 1)
  assert.match(scripts[0], /^request if /)
  assert.ok(body.includes('script("https://example.com/a.js"'))
  assert.ok(body.includes('{$' + '{region}}'))
  assert.ok(body.includes('with tag="api", timeout=15, enable=$' + '{enabled}, requires_body=true'))
  assert.ok(!body.includes('script-path=https://example.com/a.js'))
  assert.doesNotMatch(JSON.stringify(notifications), /Loon v2.*失败|无法转换/)
})

test('Loon dynamic enable uses an explicit Surge module toggle convention', async () => {
  const { body, notifications } = await convert(
    [
      '#!name=Dynamic enable',
      '[Argument]',
      'UnblockURLinWeChat_script=switch, false, true, tag=微信外链脚本, desc=控制微信外链脚本是否启用',
      'MainTabFilter=switch, true, false, tag=微博顶部脚本, desc=控制微博顶部脚本是否启用',
      '[Script]',
      'response if ${url} ~= /^https:\\/\\/(?:weixin110\\.qq|security\\.wechat)\\/cgi-bin\\/mmspamsupport-bin\\/newredirectconfirmcgi\\?/i then script("https://kelee.one/Resource/JavaScript/Weixin/Weixin_external_links_unlock.js") with enable=${UnblockURLinWeChat_script}, tag="[微信]外部链接解锁", requires_body=true',
      'response if ${url} ~= /^https:\\/\\/m?api\\.weibo\\.c(n|om)\\/2\\/groups\\/allgroups\\/v2\\?/i then script("https://raw.githubusercontent.com/fmz200/wool_scripts/main/Scripts/weibo/weibo_ads.js") with enable=${MainTabFilter}, tag="[微博]顶部Tab页分组", timeout=60, requires_body=true',
    ].join('\n'),
    'surge-module'
  )

  assert.ok(body.includes('#!arguments=UnblockURLinWeChat_script:#,MainTabFilter:""\n'))
  assert.match(body, /UnblockURLinWeChat_script: 微信外链脚本\\n控制微信外链脚本是否启用\\n可选值: 留空启用, # 禁用/)
  assert.match(body, /MainTabFilter: 微博顶部脚本\\n控制微博顶部脚本是否启用\\n可选值: 留空启用, # 禁用/)
  assert.ok(body.includes('{{{UnblockURLinWeChat_script}}}[微信]外部链接解锁 = type=http-response'))
  assert.ok(body.includes('{{{MainTabFilter}}}[微博]顶部Tab页分组 = type=http-response'))
  assert.ok(!body.includes('enable={{{UnblockURLinWeChat_script}}}'))
  assert.ok(!body.includes('enable={{{MainTabFilter}}}'))
  assert.match(JSON.stringify(notifications), /跨目标转换提示/)

  const sourceDefaultsApplied = body
    .replaceAll('{{{UnblockURLinWeChat_script}}}', '#')
    .replaceAll('{{{MainTabFilter}}}', '')
  assert.ok(sourceDefaultsApplied.includes('#[微信]外部链接解锁 = type=http-response'))
  assert.ok(sourceDefaultsApplied.includes('[微博]顶部Tab页分组 = type=http-response'))
})

test('legacy QX body Script converts to a native Loon v2 response Script', async () => {
  const { body } = await convert(
    '^https?:\\/\\/example\\.com\\/api url script-response-body https://example.com/response.js',
    'loon-plugin',
    {},
    'qx-rewrite'
  )
  assert.ok(body.includes('response if $' + '{url} ~= /^https?:\\/\\/example\\.com\\/api/i'))
  assert.ok(body.includes('script("https://example.com/response.js")'))
  assert.ok(!body.includes('script-path=https://example.com/response.js'))
})

test('native Loon v2 Script accepts name, timeout, and argument edits', async () => {
  const source = [
    '#!arguments=region:CN,enabled:true,unused:drop',
    'request if ${url} ~= /\\/api/ then script("https://example.com/a.js", {${region}}) with tag="api", timeout=10, enable=${enabled}',
  ].join('\n')
  const { body } = await convert(
    source,
    'loon-plugin',
    {},
    'loon-plugin',
    { njsnametarget: 'api', njsname: 'renamed', timeoutt: 'api', timeoutv: '25', arg: 'api', argv: '"region=US"' }
  )
  assert.ok(body.includes('script("https://example.com/a.js", "region=US")'))
  assert.ok(body.includes('tag="renamed", timeout=25, enable=$' + '{enabled}'))
  assert.match(body, /\[Argument\][\s\S]*enabled=switch/)
  assert.doesNotMatch(body, /region=input/)
  assert.doesNotMatch(body, /unused=/)

  const preserved = await convert(source, 'loon-plugin', {}, 'loon-plugin', {
    njsnametarget: 'api',
    njsname: 'renamed',
  })
  assert.match(preserved.body, /\[Argument\][\s\S]*region=input/)
  assert.match(preserved.body, /\[Argument\][\s\S]*enabled=switch/)
  assert.doesNotMatch(preserved.body, /unused=/)
})

test('del=true removes commented Rewrite entries without reattaching them as marks', async () => {
  const source = [
    '#!name=delete commented rewrite',
    '[Rewrite]',
    '#https://example.com/disabled url reject',
    'https://example.com/enabled url reject',
  ].join('\n')
  const preserved = await convert(source, 'surge-module', {}, 'surge-module')
  assert.match(preserved.body, /example\.com\/disabled/)

  const { body } = await convert(source, 'surge-module', {}, 'surge-module', { del: 'true' })
  assert.doesNotMatch(body, /example\.com\/disabled/)
  assert.match(body, /example\.com\/enabled - reject/)
})

test('del=true removes commented Script entries without reattaching them as marks', async () => {
  const { body } = await convert(
    [
      '#!name=delete commented script',
      '[Script]',
      '#disabled = type=http-request, pattern=disabled.example, script-path=https://example.com/disabled.js',
      'enabled = type=http-request, pattern=enabled.example, script-path=https://example.com/enabled.js',
    ].join('\n'),
    'loon-plugin',
    {},
    'surge-module',
    { del: 'true' }
  )
  assert.doesNotMatch(body, /disabled\.js|disabled\.example/)
  assert.match(body, /enabled\.js/)
})

test('x-filtered Rewrite and Script entries remain commented in Loon preview until del=true', async () => {
  const source = [
    '#!name=filter preview',
    '[Rewrite]',
    'response if \${url} ~= /\\/settings/ then response.body.mock("text", "https://example.com/v0.6.0/disabled")',
    '[Script]',
    'http-response ^https:\\/\\/example\\.com\\/api requires-body=1, script-path=https://example.com/v0.6.0/disabled.js',
  ].join('\n')

  const preserved = await convert(source, 'loon-plugin', {}, 'loon-plugin', { x: '0.6.0' })
  assert.match(preserved.body, /#response if .*v0\.6\.0\/disabled/)
  assert.match(preserved.body, /#response if .*script\("https:\/\/example\.com\/v0\.6\.0\/disabled\.js"/)
  assert.match(JSON.stringify(preserved.notifications), /已根据关键词排除以下内容/)

  const removed = await convert(source, 'loon-plugin', {}, 'loon-plugin', { x: '0.6.0', del: 'true' })
  assert.doesNotMatch(removed.body, /v0\.6\.0\/disabled/)
  assert.match(JSON.stringify(removed.notifications), /已根据关键词排除以下内容/)
})

test('Notify keeps force-on, force-off, and follow-link modes distinct', async () => {
  const source = [
    '#!name=notify mode',
    '[Rewrite]',
    'response if \${url} ~= /v0.6.0/ then response.body.mock("text", "https://example.com/v0.6.0")',
  ].join('\n')
  const query = { x: 'v0.6.0', noNtf: 'true' }

  const forcedOn = await convert(source, 'surge-module', {}, 'loon-plugin', query, { argument: 'Notify=开启' })
  assert.equal(forcedOn.notifications.length, 1)

  const forcedOff = await convert(source, 'surge-module', {}, 'loon-plugin', { ...query, noNtf: 'false' }, { argument: 'Notify=关闭通知' })
  assert.equal(forcedOff.notifications.length, 0)

  const followLink = await convert(source, 'surge-module', {}, 'loon-plugin', query, { argument: 'Notify=跟随链接' })
  assert.equal(followLink.notifications.length, 0)

  const followLinkDefault = await convert(source, 'surge-module', {}, 'loon-plugin', { x: 'v0.6.0' }, { argument: 'Notify=跟随链接' })
  assert.equal(followLinkDefault.notifications.length, 1)

  const followLinkOn = await convert(source, 'surge-module', {}, 'loon-plugin', { ...query, noNtf: 'false' }, { argument: 'Notify=跟随链接' })
  assert.equal(followLinkOn.notifications.length, 1)

  const storedOff = await convert(source, 'surge-module', {}, 'loon-plugin', { ...query, noNtf: 'false' }, { store: { ScriptHub通知: '关闭' } })
  assert.equal(storedOff.notifications.length, 0)
})

test('Rewrite notification modes suppress source 404 notices consistently', async () => {
  const runtime = { sourceUrl: 'https://example.com/missing.sgmodule', httpStatus: 404 }

  const forcedOff = await convert('', 'surge-module', {}, 'surge-module', { noNtf: 'true' }, { ...runtime, argument: 'Notify=关闭通知' })
  assert.equal(forcedOff.notifications.length, 0)

  const forcedOn = await convert('', 'surge-module', {}, 'surge-module', { noNtf: 'true' }, { ...runtime, argument: 'Notify=开启通知' })
  assert.equal(forcedOn.notifications.length, 1)

  const followLink = await convert('', 'surge-module', {}, 'surge-module', {}, { ...runtime, argument: 'Notify=跟随链接' })
  assert.equal(followLink.notifications.length, 1)
})

test('del toggles commented Body Rewrite entries consistently', async () => {
  const source = [
    '#!name=delete commented body rewrite',
    '[Body Rewrite]',
    '#http-response ^disabled url reject',
    'http-response ^enabled url reject',
  ].join('\n')

  const preserved = await convert(source, 'surge-module', {}, 'surge-module')
  assert.match(preserved.body, /#http-response \^disabled url reject/)
  assert.match(preserved.body, /http-response \^enabled url reject/)

  const filtered = await convert(source, 'surge-module', {}, 'surge-module', { x: 'enabled' })
  assert.match(filtered.body, /#http-response \^enabled url reject/)

  const removed = await convert(source, 'surge-module', {}, 'surge-module', { del: 'true' })
  assert.doesNotMatch(removed.body, /disabled/)
  assert.match(removed.body, /http-response \^enabled url reject/)

  const loon = await convert(source, 'loon-plugin', {}, 'loon-plugin')
  assert.match(loon.body, /disabled/)
  const loonRemoved = await convert(source, 'loon-plugin', {}, 'loon-plugin', { del: 'true' })
  assert.doesNotMatch(loonRemoved.body, /disabled/)
})

test('commented native Loon v2 Rewrite stays independent from the next rule', async () => {
  const source = [
    '#!name=delete commented native rewrite',
    '[Rewrite]',
    '#response if ${url} ~= /disabled/ then response.body.mock("text", "off")',
    'response if ${url} ~= /enabled/ then response.body.mock("text", "on")',
  ].join('\n')

  const surge = await convert(source, 'surge-module')
  assert.equal((surge.body.match(/disabled/g) || []).length, 1)
  assert.match(surge.body, /#disabled data-type/)
  assert.doesNotMatch(surge.body, /#response if .*disabled/)

  const surgeRemoved = await convert(source, 'surge-module', {}, 'loon-plugin', { del: 'true' })
  assert.doesNotMatch(surgeRemoved.body, /disabled/)

  const loon = await convert(source, 'loon-plugin')
  assert.equal((loon.body.match(/disabled/g) || []).length, 1)
  assert.match(loon.body, /#response if .*disabled/)

  const loonRemoved = await convert(source, 'loon-plugin', {}, 'loon-plugin', { del: 'true' })
  assert.doesNotMatch(loonRemoved.body, /disabled/)
})

test('Loon v2 response maps to Surge without guessing body buffering', async () => {
  const { body } = await convert(
    'response if ${url} ~= /\\/api\\/v1\\/data/i then script("https://example.com/a.js") with requires_body=true, binary_body_mode=true, timeout=12',
    'surge-module'
  )
  assert.match(body, /type=http-response/)
  assert.match(body, /requires-body=true/)
  assert.match(body, /binary-body-mode=true/)
  assert.match(body, /timeout=12/)
  assert.doesNotMatch(body, /engine=webview/)
})

test('Loon v2 malformed Boolean placeholder is rejected by the parser', async () => {
  const malformedValue = '${' + ' '.repeat(20000) + 'x}y'
  const { notifications } = await convert(
    'response if ${url} ~= /\\/api\\/v1\\/data/i then script("https://example.com/a.js") with requires_body=' + malformedValue,
    'surge-module'
  )
  assert.match(JSON.stringify(notifications), /requires_body 必须是 Boolean/)
})

test('Loon v2 response maps to Shadowrocket without Surge-only engine', async () => {
  const { body } = await convert(
    'response if ${url} ~= /\\/api\\/v1\\/data/i then script("https://example.com/a.js") with requires_body=true, binary_body_mode=true',
    'shadowrocket-module'
  )
  assert.match(body, /type=http-response/)
  assert.match(body, /requires-body=true/)
  assert.match(body, /binary-body-mode=true/)
  assert.doesNotMatch(body, /engine=/)
})

test('Loon v2 response maps to a Loon plugin', async () => {
  const { body } = await convert(
    'response if ${url} == "https://example.com/data" then script("https://example.com/a.js", {${region}, ${level}}) with tag="wallet", requires_body=true, binary_body_mode=true, img_url="https://example.com/icon.png"',
    'loon-plugin'
  )
  assert.match(body, /\[Script\]/)
  assert.match(body, /response if \$\{url\} == "https:\/\/example\.com\/data"/)
  assert.match(body, /script\("https:\/\/example\.com\/a\.js", \{\$\{region\}, \$\{level\}\}\)/)
  assert.match(body, /requires_body=true/)
  assert.match(body, /binary_body_mode=true/)
  assert.match(body, /tag="wallet"/)
  assert.match(body, /img_url="https:\/\/example\.com\/icon\.png"/)
})

test('Loon keeps v2 compound conditions when Loon is the target', async () => {
  const { body, notifications } = await convert(
    'response if ${url} ~= /\\/api\\/v1/i && ${response.status} == 200 && ${response.header[\'Content-Type\']} ~= /application\\/json/i then script("https://example.com/a.js") with requires_body=true, binary_body_mode=true',
    'loon-plugin'
  )
  assert.ok(body.includes("response if ${url} ~= /\\/api\\/v1/i && ${response.status} == 200"))
  assert.ok(body.includes("${response.header['Content-Type']} ~= /application\\/json/i"))
  assert.match(body, /requires_body=true, binary_body_mode=true/)
  assert.doesNotMatch(JSON.stringify(notifications), /无法等价转换|不支持以下内容/)
})

test('Loon v2 response maps to Stash and Generic maps to a tile', async () => {
  const { body } = await convert(
    [
      'response if ${url} ~= /\\/api\\/v1\\/data/i then script("https://example.com/a.js") with requires_body=true, binary_body_mode=true, timeout=9',
      'generic then script("https://example.com/tile.js", "hello") with tag="Tile", timeout=15, img_url="https://example.com/icon.png"',
    ].join('\n'),
    'stash-stoverride'
  )
  assert.ok(body.includes('- match: (?i)\\/api\\/v1\\/data'))
  assert.match(body, /require-body: true/)
  assert.match(body, /binary-mode: true/)
  assert.match(body, /- name: "Tile_\d+"/)
  assert.match(body, /icon: "https:\/\/example\.com\/icon\.png"/)
  assert.match(body, /providers:/)
})

test('Loon removes arguments only when their excluded Script is deleted', async () => {
  const source = [
    '#!name=script argument pruning',
    '#!arguments=removed:old,kept:new,unused:drop',
    '[Script]',
    'removed = type=http-request, pattern=removed.example, script-path=https://example.com/removed.js, argument=removed={{{removed}}}',
    'kept = type=http-request, pattern=kept.example, script-path=https://example.com/kept.js, argument=kept={{{kept}}}',
  ].join('\n')

  const preserved = await convert(source, 'loon-plugin', {}, 'loon-plugin', { x: 'removed.js' })
  assert.match(preserved.body, /#request if .*removed\.js/)
  assert.match(preserved.body, /\n#removed=input,[^\n]*/)
  assert.match(preserved.body, /\nkept=input,[^\n]*/)
  assert.doesNotMatch(preserved.body, /\n#kept=input,/)
  assert.doesNotMatch(preserved.body, /unused=/)

  const deleted = await convert(source, 'loon-plugin', {}, 'loon-plugin', { x: 'removed.js', del: 'true' })
  assert.doesNotMatch(deleted.body, /removed\.js/)
  assert.doesNotMatch(deleted.body, /removed=input/)
  assert.match(deleted.body, /kept=input/)
  assert.doesNotMatch(deleted.body, /unused=/)
})

test('excluded Argument declarations stay available until del=true removes their Script', async () => {
  const source = [
    '#!name=argument declaration pruning',
    '[Argument]',
    'removed=input,old,tag=removed, desc=removed',
    'kept=input,new,tag=kept, desc=kept',
    '[Script]',
    'removed = type=http-request, pattern=removed.example, script-path=https://example.com/removed.js, argument=removed={{{removed}}}',
    'kept = type=http-request, pattern=kept.example, script-path=https://example.com/kept.js, argument=kept={{{kept}}}',
  ].join('\n')

  const preserved = await convert(source, 'loon-plugin', {}, 'loon-plugin', { x: 'removed' })
  assert.match(preserved.body, /\n#removed=input,"old"/)
  assert.match(preserved.body, /#request if .*removed\.js/)

  const deleted = await convert(source, 'loon-plugin', {}, 'loon-plugin', { x: 'removed', del: 'true' })
  assert.doesNotMatch(deleted.body, /removed=input/)
  assert.doesNotMatch(deleted.body, /removed\.js/)
  assert.match(deleted.body, /kept=input,"new"/)
})

test('active Scripts keep a shared excluded argument enabled', async () => {
  const source = [
    '#!name=shared argument state',
    '[Argument]',
    'shared=input,old,tag=shared, desc=shared',
    '[Script]',
    'removed = type=http-request, pattern=removed.example, script-path=https://example.com/removed.js, argument=shared={{{shared}}}',
    'kept = type=http-request, pattern=kept.example, script-path=https://example.com/kept.js, argument=shared={{{shared}}}',
  ].join('\n')

  const { body } = await convert(source, 'loon-plugin', {}, 'loon-plugin', { x: 'removed' })
  assert.match(body, /\nshared=input,"old"/)
  assert.doesNotMatch(body, /\n#shared=input,/)
})

test('an explicitly excluded Argument stays commented when its Script is active', async () => {
  const source = [
    '#!name=argument-only filter',
    '[Argument]',
    'shared=input,old,tag=manual-only, desc=manual-only',
    '[Script]',
    'kept = type=http-request, pattern=kept.example, script-path=https://example.com/kept.js, argument=shared={{{shared}}}',
  ].join('\n')

  const preserved = await convert(source, 'loon-plugin', {}, 'loon-plugin', { x: 'manual-only' })
  assert.match(preserved.body, /\n#shared=input,"old"/)
  assert.match(preserved.body, /request if .*kept\.js/)

  const deleted = await convert(source, 'loon-plugin', {}, 'loon-plugin', { x: 'manual-only', del: 'true' })
  assert.doesNotMatch(deleted.body, /shared=input/)
  assert.match(deleted.body, /request if .*kept\.js/)
})

test('argument filtering preserves legacy and pre-commented declarations', async () => {
  const source = [
    '#!name=argument declaration variants',
    '#!arguments=legacy:manual-only',
    '[Argument]',
    '#pre=input,old,tag=pre-commented, desc=pre-commented',
    '[Script]',
    'legacy = type=http-request, pattern=legacy.example, script-path=https://example.com/legacy.js, argument=legacy={{{legacy}}}',
    'pre = type=http-request, pattern=pre.example, script-path=https://example.com/pre.js, argument=pre={{{pre}}}',
  ].join('\n')

  const { body } = await convert(source, 'loon-plugin', {}, 'loon-plugin', { x: 'manual-only' })
  assert.match(body, /\n#legacy=input,"manual-only"/)
  assert.match(body, /\n#pre=input,"old"/)
  assert.match(body, /request if .*legacy\.js/)
  assert.match(body, /request if .*pre\.js/)
})

test('keep selectors restore pre-commented arguments without corrupting metadata', async () => {
  const source = [
    '#!name=argument keep selector',
    '#!arguments=legacy:keep-me',
    '[Argument]',
    '#pre=input,old,tag=keep-me, desc=keep-me',
    '[Script]',
    'legacy = type=http-request, pattern=legacy.example, script-path=https://example.com/legacy.js, argument=legacy={{{legacy}}}',
    'kept = type=http-request, pattern=kept.example, script-path=https://example.com/kept.js, argument=pre={{{pre}}}',
  ].join('\n')

  const { body } = await convert(source, 'loon-plugin', {}, 'loon-plugin', { y: 'keep-me' })
  assert.match(body, /(^|\n)legacy=input,"keep-me"/)
  assert.match(body, /(^|\n)pre=input,"old"/)
  assert.doesNotMatch(body, /(^|\n)#pre=input,"old"/)
  assert.match(body, /request if .*kept\.js/)
  assert.doesNotMatch(body, /(^|\n)#request if .*kept\.js/)
})

test('empty keyword selectors do not filter every line', async () => {
  const source = ['#!name=empty selector', '[Rule]', 'DOMAIN,example.com,DIRECT'].join('\n')

  const { body } = await convert(source, 'surge-module', {}, 'surge-module', { x: '', y: '' })
  assert.match(body, /DOMAIN,example\.com,DIRECT/)
  assert.doesNotMatch(body, /#DOMAIN,example\.com,DIRECT/)
})

test('Loon 3.5.3 DOMAIN-WILDCARD rules are preserved for Loon, Surge, and Stash targets', async () => {
  const source = [
    '#!name=domain wildcard',
    '[Rule]',
    'DOMAIN-WILDCARD,*.example.com,DIRECT',
    'DOMAIN-WILDCARD,api?.example.com,REJECT',
    'DOMAIN-WILDCARD,node[0-9].example.com,DIRECT',
  ].join('\n')

  const loon = await convert(source, 'loon-plugin')
  assert.match(loon.body, /DOMAIN-WILDCARD,\*\.example\.com,DIRECT/)
  assert.match(loon.body, /DOMAIN-WILDCARD,api\?\.example\.com,REJECT/)
  assert.match(loon.body, /DOMAIN-WILDCARD,node\[0-9\]\.example\.com,DIRECT/)
  assert.doesNotMatch(JSON.stringify(loon.notifications), /不支持以下内容|DOMAIN-WILDCARD/)

  const surge = await convert(source, 'surge-module')
  assert.match(surge.body, /DOMAIN-WILDCARD,\*\.example\.com,DIRECT/)
  assert.match(surge.body, /DOMAIN-WILDCARD,api\?\.example\.com,REJECT/)
  assert.match(surge.body, /DOMAIN-WILDCARD,node\[0-9\]\.example\.com,DIRECT/)
  assert.doesNotMatch(JSON.stringify(surge.notifications), /不支持以下内容|DOMAIN-WILDCARD/)

  const stash = await convert(source, 'stash-stoverride')
  assert.match(stash.body, /- DOMAIN-WILDCARD,\*\.example\.com,DIRECT/)
  assert.match(stash.body, /- DOMAIN-WILDCARD,api\?\.example\.com,REJECT/)
  assert.match(stash.body, /- DOMAIN-WILDCARD,node\[0-9\]\.example\.com,DIRECT/)
  assert.doesNotMatch(JSON.stringify(stash.notifications), /不支持以下内容|DOMAIN-WILDCARD/)

  const unsupported = await convert(source, 'shadowrocket-module')
  assert.doesNotMatch(unsupported.body, /DOMAIN-WILDCARD/)
  assert.match(JSON.stringify(unsupported.notifications), /shadowrocket不支持以下内容/)
  assert.match(JSON.stringify(unsupported.notifications), /DOMAIN-WILDCARD/)
})

test('Loon Mac process rules are preserved only when the Loon Mac UA is present', async () => {
  const source = [
    'PROCESS-NAME,Xcode,DIRECT',
    'AND,((PROCESS-NAME,*Helper*),(DOMAIN-SUFFIX,example.com)),PROXY',
    'DOMAIN-SUFFIX,example.com,DIRECT',
  ].join('\n')
  const macHeaders = { 'User-Agent': 'Loon/991 CFNetwork/3896.100.1.1.1 Darwin/27.0.0 Platform/macOS' }
  const iosHeaders = { 'User-Agent': 'Loon/991 CFNetwork/3896.100.1.1.1 Darwin/27.0.0' }

  const mac = await convert(source, 'loon-rule-set', {}, 'rule-set', {}, { parser: ruleParser, requestHeaders: macHeaders })
  assert.match(mac.body, /#不支持的规则数量:0/)
  assert.match(mac.body, /PROCESS-NAME,Xcode(?:\n|$)/)
  assert.match(mac.body, /AND,\(\(PROCESS-NAME,\*Helper\*\),\(DOMAIN-SUFFIX,example\.com\)\),PROXY/)

  const genericMac = await convert(source, 'rule-set', {}, 'rule-set', {}, { parser: ruleParser, requestHeaders: macHeaders })
  assert.match(genericMac.body, /PROCESS-NAME,Xcode(?:\n|$)/)

  const ios = await convert(source, 'loon-rule-set', {}, 'rule-set', {}, { parser: ruleParser, requestHeaders: iosHeaders })
  const iosActiveRules = ios.body.slice(ios.body.indexOf('#-----------------以下为解析后的规则-----------------#'))
  assert.match(ios.body, /#不支持的规则数量:2/)
  assert.match(ios.body, /#PROCESS-NAME,Xcode,DIRECT(?:\n|$)/)
  assert.match(ios.body, /#AND,\(\(PROCESS-NAME,\*Helper\*\),\(DOMAIN-SUFFIX,example\.com\)\),PROXY/)
  assert.doesNotMatch(iosActiveRules, /PROCESS-NAME|AND,\(\(PROCESS-NAME/)

  const plugin = await convert([
    '#!name=Loon Mac process rules',
    '[Rule]',
    'PROCESS-NAME,Xcode,DIRECT',
    'AND,((PROCESS-NAME,*Helper*),(DOMAIN-SUFFIX,example.com)),PROXY',
  ].join('\n'), 'loon-plugin')
  assert.match(plugin.body, /PROCESS-NAME,Xcode,DIRECT/)
  assert.match(plugin.body, /AND,\(\(PROCESS-NAME,\*Helper\*\),\(DOMAIN-SUFFIX,example\.com\)\),PROXY/)
  assert.doesNotMatch(JSON.stringify(plugin.notifications), /Loon不支持以下内容/)

  const surge = await convert([
    '#!name=Loon Mac process rules',
    '[Rule]',
    'PROCESS-NAME,Xcode,DIRECT',
  ].join('\n'), 'surge-module')
  assert.match(surge.body, /PROCESS-NAME,Xcode,DIRECT/)
  assert.doesNotMatch(JSON.stringify(surge.notifications), /surge不支持以下内容|PROCESS-NAME,Xcode,DIRECT/)
})

test('rule-set empty keyword selectors do not filter every rule', async () => {
  const source = 'example.com\napi.example.com'

  const { body } = await convert(source, 'surge-rule-set', {}, 'rule-set', { x: '', y: '' }, { parser: ruleParser })
  assert.match(body, /DOMAIN,example\.com/)
  assert.match(body, /DOMAIN,api\.example\.com/)
  assert.doesNotMatch(body, /;#DOMAIN,example\.com/)
  assert.doesNotMatch(body, /;#DOMAIN,api\.example\.com/)
})

test('Beta keeps equivalent Clash logical rules in Loon rule sets', async () => {
  const source = 'AND,((DOMAIN-SUFFIX,bc.googleusercontent.com),(DST-PORT,7100),(NETWORK,UDP))'
  const { body } = await convert(source, 'loon-rule-set', {}, 'rule-set', {}, { parser: ruleParser })
  const { body: surgeBody } = await convert(source, 'surge-rule-set', {}, 'rule-set', {}, { parser: ruleParser })

  assert.match(body, /#规则数量:1/)
  assert.match(body, /#不支持的规则数量:0/)
  assert.match(body, /AND,\(\(DOMAIN-SUFFIX,bc\.googleusercontent\.com\),\(DEST-PORT,7100\),\(PROTOCOL,UDP\)\)/)
  assert.match(surgeBody, /AND,\(\(DOMAIN-SUFFIX,bc\.googleusercontent\.com\),\(DST-PORT,7100\),\(NETWORK,UDP\)\)/)
})

test('rule-set notification modes suppress source 404 notices consistently', async () => {
  const runtime = { parser: ruleParser, sourceUrl: 'https://example.com/missing.list', httpStatus: 404 }

  const forcedOff = await convert('', 'surge-rule-set', {}, 'rule-set', { noNtf: 'true' }, { ...runtime, argument: 'Notify=关闭通知' })
  assert.equal(forcedOff.notifications.length, 0)

  const forcedOn = await convert('', 'surge-rule-set', {}, 'rule-set', { noNtf: 'true' }, { ...runtime, argument: 'Notify=开启通知' })
  assert.equal(forcedOn.notifications.length, 1)

  const followLink = await convert('', 'surge-rule-set', {}, 'rule-set', {}, { ...runtime, argument: 'Notify=跟随链接' })
  assert.equal(followLink.notifications.length, 1)
})

test('Loon v2 cron preserves dynamic cron and timeout parameters', async () => {
  const { body } = await convert(
    'cron ${cron_expr} then script("https://example.com/cron.js") with timeout=${timeout_seconds}, enable=${cron_enabled}',
    'surge-module'
  )
  assert.match(body, /type=cron/)
  assert.match(body, /cronexp="\{\{\{cron_expr\}\}\}"/)
  assert.match(body, /timeout=\{\{\{timeout_seconds\}\}\}/)
  assert.match(body, /\{\{\{cron_enabled\}\}\}/)
})

test('Loon argument options are preserved in Surge arguments-desc', async () => {
  const { body } = await convert(
    [
      'blockUpload=switch, false, true, tag=隐藏上传按钮, desc=用于隐藏YouTube底栏的上传按钮',
      'captionLang=select, zh-Hans, zh-Hant, tag=字幕语言, desc=字幕语言',
    ].join('\n'),
    'surge-module'
  )
  assert.match(body, /#!arguments=blockUpload:false,captionLang:zh-Hans/)
  assert.match(body, /blockUpload: 隐藏上传按钮\\n用于隐藏YouTube底栏的上传按钮\\n可选值: false, true/)
  assert.match(body, /captionLang: 字幕语言\\n字幕语言\\n可选值: zh-Hans, zh-Hant/)
})

test('Beta does not double-wrap declared Surge template arguments', async () => {
  const source = [
    '#!name=哔哩哔哩增强',
    '#!arguments=空降助手策略:DIRECT',
    '[Rule]',
    'DOMAIN,bsbsb.top,{{{空降助手策略}}}',
    'DOMAIN,undeclared.example,{{{undeclared}}}',
  ].join('\n')

  for (const target of ['surge-module', 'shadowrocket-module']) {
    const { body } = await convert(source, target, {}, 'surge-module')
    assert.match(body, /DOMAIN,bsbsb\.top,\{\{\{空降助手策略\}\}\}/)
    assert.match(body, /DOMAIN,undeclared\.example,\{\{\{undeclared\}\}\}/)
    assert.doesNotMatch(body, /\{\{\{\{\{/)
  }
})

test('Loon v2 network-changed maps to a Surge event script', async () => {
  const { body } = await convert(
    'network-changed then script("https://example.com/network.js") with tag="Network"',
    'surge-module'
  )
  assert.match(body, /type=event, event-name=network-changed, script-path=https:\/\/example\.com\/network\.js/)
})

test('Loon v2 network-changed and supported Surge events map to Stash event scripts', async () => {
  const loon = await convert(
    'network-changed then script("https://example.com/network.js") with tag="Network", timeout=15',
    'stash-stoverride'
  )
  assert.doesNotMatch(loon.body, /- match:/)
  assert.match(
    loon.body,
    /event:\n  script:\n    - name: "Network_\d+"\n      event: network-changed\n      timeout: 15/
  )
  assert.match(loon.body, /script-providers:\n  "Network_\d+":\n    url: https:\/\/example\.com\/network\.js/)
  assert.doesNotMatch(JSON.stringify(loon.notifications), /不支持以下内容|诊断项/)

  const surge = await convert(
    [
      '[Script]',
      'boot = type=event, event-name=engine-started, script-path=https://example.com/boot.js',
      'custom = type=event, event-name=unknown-event, script-path=https://example.com/unknown.js',
    ].join('\n'),
    'stash-stoverride',
    {},
    'surge-module'
  )
  assert.match(surge.body, /event:\n  script:\n    - name: "boot_\d+"\n      event: engine-started/)
  assert.doesNotMatch(surge.body, /unknown\.js/)
  assert.match(JSON.stringify(surge.notifications), /unknown-event/)
})

test('Loon keeps native v2 and legacy Script order when mixed', async () => {
  const { body } = await convert(
    [
      'response if ${url} ~= /\\/v2-first/ then script("https://example.com/v2-first.js")',
      'http-response /\\/legacy/ script-path=https://example.com/legacy.js',
      'response if ${url} ~= /\\/v2-last/ then script("https://example.com/v2-last.js")',
    ].join('\n'),
    'loon-plugin'
  )
  const first = body.indexOf('https://example.com/v2-first.js')
  const legacy = body.indexOf('https://example.com/legacy.js')
  const last = body.indexOf('https://example.com/v2-last.js')
  assert.ok(first >= 0 && legacy >= 0 && last >= 0)
  assert.ok(first < legacy && legacy < last)
})

test('legacy binary-body-mode keeps Surge compatibility fallback', async () => {
  const { body } = await convert(
    'http-response /\\/wasm\\/ script-path=https://example.com/wasm.js, binary-body-mode=true',
    'surge-module'
  )
  assert.match(body, /requires-body=true/)
  assert.match(body, /engine=webview/)
})

test('Stash comments an unsupported dynamic disable instead of silently enabling it', async () => {
  const { body } = await convert(
    'response if ${url} ~= /\\/api/ then script("https://example.com/a.js") with enable=${enabled}',
    'stash-stoverride'
  )
  assert.match(body, /#    - match:/)
  assert.doesNotMatch(body, /providers:\n(?:(?!#).)*"a_/s)
})

test('unsupported Loon v2 compound conditions are reported', async () => {
  const { body, notifications } = await convert(
    'response if ${url} ~= /\\/api/ && ${response.status} == 200 then script("https://example.com/a.js")',
    'surge-module'
  )
  assert.doesNotMatch(body, /type=http-response/)
  const notificationText = JSON.stringify(notifications)
  assert.match(notificationText, /Loon v2/)
  assert.match(notificationText, /无法等价转换|只转换单一/)
})

test('Loon v2 native reject and JSON actions map completely to Surge', async () => {
  const jqUrl = 'https://example.com/filter.jq'
  const { body, notifications } = await convert(
    [
      'request if ${url} ~= /^https:\\/\\/example\\.com\\/dict/i then reject_dict(200)',
      'request if ${url} ~= /^https:\\/\\/example\\.com\\/missing/i then reject(404)',
      'response if ${url} ~= /^https:\\/\\/example\\.com\\/update/i then response.json.replace(["data.a", "data.b"], [0, 0])',
      'response if ${url} ~= /^https:\\/\\/example\\.com\\/update/i then response.json.delete(["data.ad", "data.banner"])',
      'response if ${url} ~= /^https:\\/\\/example\\.com\\/update/i then response.json.jq(".data.rows |= map(select(.model_type != \\"ads\\"))")',
      `response if \${url} ~= /^https:\\/\\/example\\.com\\/home/i then response.json.jq_file("${jqUrl}")`,
    ].join('\n'),
    'surge-module',
    { [jqUrl]: '.data.items |= map(select(.ad | not))' }
  )

  assert.match(body, /\[Map Local\]/)
  assert.ok(body.includes('data-type=text data="{}" status-code=200 header="Content-Type:application/json"'))
  assert.ok(body.includes('data-type=text data="" status-code=404'))
  assert.match(body, /\[Body Rewrite\]/)
  assert.ok(body.includes('getpath(["data"]) // {}') && body.includes('has("a")'))
  assert.ok(body.includes('delpaths([["data","ad"]])'))
  assert.ok(body.includes('model_type != "ads"'))
  assert.ok(body.includes('.data.items |= map(select(.ad | not))'))
  assert.doesNotMatch(JSON.stringify(notifications), /不支持以下内容|Loon v2.*失败/)
})

test('Loon v2 native Rewrite is preserved in the Loon target section', async () => {
  const { body } = await convert(
    'response if ${url} ~= /^https:\\/\\/example\\.com\\/data/i then response.json.delete("data.ad")',
    'loon-plugin'
  )
  assert.match(body, /\[Rewrite\]/)
  assert.ok(body.includes('response if ${url} ~=') && body.includes('response.json.delete("data.ad")'))
  assert.doesNotMatch(body, /\[Script\][\s\S]*response if \$\{url\}/)
})

test('legacy URL rewrites upgrade to native Loon v2 actions', async () => {
  const { body, notifications } = await convert(
    [
      '^https?:\\/\\/example\\.com\\/blocked url reject',
      '^https?:\\/\\/example\\.com\\/dict url - reject-dict',
      '^https?:\\/\\/example\\.com\\/redirect url 302 https://example.com/new',
      '^https?:\\/\\/example\\.com\\/replace url header https://example.com/rewritten',
    ].join('\n'),
    'loon-plugin',
    {},
    'qx-rewrite'
  )
  const rewrites = sectionLines(body, 'Rewrite')
  assert.ok(rewrites.some(line => line.includes('reject(200)')))
  assert.ok(rewrites.some(line => line.includes('reject_dict(200)')))
  assert.ok(rewrites.some(line => line.includes('redirect(302, "https://example.com/new")')))
  assert.ok(rewrites.some(line => line.includes('url.replace("https://example.com/rewritten")')))
  assert.doesNotMatch(body, /url reject(?:-|$)|url https:\/\/example\.com\/new 302/)
  assert.doesNotMatch(JSON.stringify(notifications), /无法转换|不支持以下内容/)
})

test('legacy Loon body, header, and mock rewrites upgrade to native v2 actions', async () => {
  const { body, notifications } = await convert(
    [
      '^https?:\\/\\/example\\.com\\/body request-body-replace-regex "old" "new"',
      '^https?:\\/\\/example\\.com\\/header response-header-add X-Test yes',
      '^https?:\\/\\/example\\.com\\/mock mock-response-body data-type=json data="{}" status-code=201',
    ].join('\n'),
    'loon-plugin',
    {},
    'loon-plugin',
    { jqEnabled: 'true' }
  )
  const rewrites = sectionLines(body, 'Rewrite')
  assert.ok(rewrites.some(line => line.includes('request.body.replace(/old/, "new")')))
  assert.ok(rewrites.some(line => line.includes('response.header.add("X-Test", "yes")')))
  assert.ok(rewrites.some(line => line.includes('response.body.mock("json", "{}", 201)')))
  assert.doesNotMatch(body, /request-body-replace-regex|response-header-add|mock-response-body/)
  assert.doesNotMatch(JSON.stringify(notifications), /无法转换|不支持以下内容/)
})

test('Loon v2 header.replace and body.replace support regex literals and batches', async () => {
  const { body, notifications } = await convert(
    'response if ${url} ~= /\\/api\\// then response.header.replace(["X-A", "X-B"], [/old/i, /disabled/], ["new", "enabled"]) | response.body.replace([/false/, /disabled/], ["true", "enabled"])',
    'surge-module'
  )
  assert.equal(sectionLines(body, 'Body Rewrite').length, 2)
  assert.equal(sectionLines(body, 'Header Rewrite').length, 2)
  assert.match(body, /"\(\?i\)old" "new"/)
  assert.match(body, /"disabled" "enabled"/)
  assert.doesNotMatch(JSON.stringify(notifications), /无法等价转换|暂不支持 Loon v2 Action/)
})

test('Loon v2 response body mock and mock_file map to Surge Map Local', async () => {
  const { body, notifications } = await convert(
    [
      'response if ${url} ~= /\\/inline\\// then response.body.mock("json", `{"code":0}`, 201)',
      'response if ${url} ~= /\\/asset\\// then response.body.mock_file("png", "https://example.com/a.png", 204)',
      'response if ${url} ~= /\\/base64\\// then response.body.mock("png", "iVBORw0KGgo=", 200, true)',
    ].join('\n'),
    'surge-module'
  )
  const mapLines = sectionLines(body, 'Map Local')
  assert.equal(mapLines.length, 3)
  assert.ok(mapLines.some(line => line.includes('data-type=text') && line.includes('data="{\\"code\\":0}"') && line.includes('status-code=201')))
  assert.ok(mapLines.some(line => line.includes('data-type=file') && line.includes('data="https://example.com/a.png"') && line.includes('status-code=204')))
  assert.ok(mapLines.some(line => line.includes('data-type=base64') && line.includes('data="iVBORw0KGgo="')))
  assert.match(body, /Content-Type:application\/json/)
  assert.match(body, /Content-Type:image\/png/)
  assert.doesNotMatch(JSON.stringify(notifications), /无法等价转换|暂不支持 Loon v2 Action/)
})

test('Surge Map Local Base64 responses infer a valid Loon body type', async () => {
  const { body, notifications } = await convert(
    [
      '[Map Local]',
      '^https?:\\/\\/api\\.vistopia\\.com\\.cn\\/api\\/v2\\/home\\/advertisement(\\?|$) data-type=base64 data="eyJzdGF0dXMiOiJzdWNjZXNzIiwiZGF0YSI6W119" status-code=200 header="Content-Type: application/json"',
      '^https?:\\/\\/api\\.vistopia\\.com\\.cn\\/api\\/v2\\/other\\/pop-up(\\?|$) data-type=base64 data="eyJzdGF0dXMiOiJlcnJvciIsImRhdGEiOm51bGx9" status-code=404 header="Content-Type: application/json"',
      '^https?:\\/\\/example\\.com\\/image data-type=base64 data="iVBORw0KGgo=" status-code=201 header="Content-Type: image/png"',
    ].join('\n'),
    'loon-plugin',
    {},
    'surge-module'
  )
  const rewrites = sectionLines(body, 'Rewrite')
  assert.ok(rewrites.some(line => line.includes('advertisement') && line.includes('response.body.mock("json"') && line.includes(', 200, true)')))
  assert.ok(rewrites.some(line => line.includes('pop-up') && line.includes('response.body.mock("json"') && line.includes(', 404, true)')))
  assert.ok(rewrites.some(line => line.includes('example\\.com') && line.includes('response.body.mock("png"') && line.includes(', 201, true)')))
  assert.doesNotMatch(body, /response\.body\.mock\("base64"|data-type=base64|mock-response-body/)
  assert.doesNotMatch(JSON.stringify(notifications), /无法等价转换|暂不支持 Loon v2 Action/)
})

test('Loon v2 request body mock converts inline text and diagnoses unsupported resources', async () => {
  const { body, notifications } = await convert(
    [
      'request if ${url} ~= /\\/inline\\// then request.body.mock("json", `{"ok":true}`)',
      'request if ${url} ~= /\\/resource\\// then request.body.mock_file("json", "request.json")',
    ].join('\n'),
    'surge-module'
  )
  assert.match(body, /http-request .*"\(\?s\)\^\.\*\$" "\{\\"ok\\":true\}"/)
  assert.match(JSON.stringify(notifications), /request\.body\.mock_file.*资源文件无法直接转换/)
})

test('QX echo-response upgrades to a native Loon v2 response mock', async () => {
  const { body } = await convert(
    '^https?:\\/\\/example\\.com\\/script url echo-response text/json echo-response https://example.com/mock.js',
    'loon-plugin',
    {},
    'qx-rewrite'
  )
  assert.match(body, /response\.body\.mock_file\("json", "https:\/\/example\.com\/mock\.js", 200\)/)
  assert.doesNotMatch(body, /mock-response-body|data-type=file/)
})

test('Loon mock data and data-path values are always quoted', async () => {
  const { body } = await convert(
    [
      '^https?:\\/\\/example\\.com\\/path mock-response-body data-type=json data-path="https://example.com/data.json"',
      '^https?:\\/\\/example\\.com\\/body mock-response-body data-type=text data="hello"',
      '^https?:\\/\\/example\\.com\\/empty mock-response-body data-type=text data=""',
    ].join('\n'),
    'loon-plugin'
  )
  assert.match(body, /response\.body\.mock_file\("json", "https:\/\/example\.com\/data\.json", 200\)/)
  assert.match(body, /response\.body\.mock\("text", "hello", 200\)/)
  assert.match(body, /response\.body\.mock\("text", "", 200\)/)
  assert.doesNotMatch(body, /mock-response-body|data-path=https:\/\/example\.com\/data\.json/)
})

test('Beta keeps Loon-supported AND rules instead of filtering them as policies', async () => {
  const { body, notifications } = await convert(
    [
      'AND, ((DOMAIN-KEYWORD, chatgpt-async-webps-prod-), (DOMAIN-SUFFIX, webpubsub.azure.com))',
      'AND, ((DOMAIN-KEYWORD, openaicom-api-), (DOMAIN-SUFFIX, azurefd.net))',
    ].join('\n'),
    'loon-plugin',
    {},
    'surge-module'
  )
  assert.match(body, /\[Rule\]/)
  assert.ok(body.includes('AND,((DOMAIN-KEYWORD,chatgpt-async-webps-prod-),(DOMAIN-SUFFIX,webpubsub.azure.com))'))
  assert.ok(body.includes('AND,((DOMAIN-KEYWORD,openaicom-api-),(DOMAIN-SUFFIX,azurefd.net))'))
  assert.doesNotMatch(JSON.stringify(notifications), /不是loon内置策略/)
})

test('Beta does not attach pre-matching flags to AND rules containing PROTOCOL', async () => {
  const source = 'AND, ((PROTOCOL, STUN), (DOMAIN-KEYWORD, smzdm.)), REJECT'
  for (const target of ['surge-module', 'shadowrocket-module']) {
    const { body, logs } = await convert(source, target, {}, 'loon-plugin', { sni: '.', pm: '.' })

    assert.match(body, /AND,\(\(PROTOCOL,STUN\),\(DOMAIN-KEYWORD,smzdm\.(?:,extended-matching)?\)\),REJECT/)
    assert.doesNotMatch(body, /AND,.*pre-matching/)
    assert.doesNotMatch(logs.join('\n'), /标志 .*不支持应用于规则类型/)
    if (target === 'surge-module') {
      assert.match(body, /DOMAIN-KEYWORD,smzdm\.,extended-matching/)
      assert.equal(logs.filter(line => /PROTOCOL/.test(line)).length, 1)
    } else {
      assert.doesNotMatch(body, /DOMAIN-KEYWORD,smzdm\.,extended-matching/)
      assert.equal(logs.filter(line => /PROTOCOL/.test(line)).length, 0)
    }
  }
})

test('Beta validates nested logical children before adding pre-matching', async () => {
  const source = 'OR, ((DOMAIN, allowed.example), (AND, ((PROTOCOL, STUN), (DOMAIN-SUFFIX, inner.example)), REJECT)), REJECT'
  const { body, logs } = await convert(source, 'surge-module', {}, 'loon-plugin', { sni: '.', pm: '.' })

  assert.doesNotMatch(body, /pre-matching/)
  assert.match(body, /DOMAIN,allowed\.example,extended-matching/)
  assert.match(body, /DOMAIN-SUFFIX,inner\.example,extended-matching/)
  assert.doesNotMatch(body, /PROTOCOL,STUN,extended-matching|PROTOCOL,STUN,pre-matching/)
  assert.equal(logs.filter(line => /PROTOCOL/.test(line)).length, 1)
})

test('Beta keeps pre-matching on fully supported logical rules', async () => {
  const source = 'AND, ((DOMAIN, allowed.example), (DOMAIN-SUFFIX, inner.example)), REJECT'
  const { body, logs } = await convert(source, 'surge-module', {}, 'loon-plugin', { pm: '.' })

  assert.match(body, /AND,\(\(DOMAIN,allowed\.example\),\(DOMAIN-SUFFIX,inner\.example\)\),REJECT,pre-matching/)
  assert.doesNotMatch(logs.join('\n'), /标志 .*不支持应用于规则类型/)
})

test('Beta scopes no-resolve to supported child rule types', async () => {
  const source = 'AND, ((IP-CIDR, 10.0.0.0\/8), (DOMAIN, allowed.example)), REJECT'
  const { body, logs } = await convert(source, 'surge-module', {}, 'loon-plugin', { nore: 'true' })

  assert.match(body, /IP-CIDR,10\.0\.0\.0\/8,no-resolve/)
  assert.match(body, /DOMAIN,allowed\.example\)/)
  assert.doesNotMatch(body, /DOMAIN,allowed\.example,no-resolve/)
  assert.doesNotMatch(logs.join('\n'), /标志 .*不支持应用于规则类型/)
})

test('Beta maps Surge local host proxy selection to Loon use-in-proxy', async () => {
  const { body } = await convert(
    [
      '[General]',
      'use-local-host-item-for-proxy = true',
      '[Host]',
      '91.108.56.100 = 91.108.56.147,91.108.56.135,91.108.56.130',
    ].join('\n'),
    'loon-plugin',
    {},
    'surge-module'
  )
  assert.match(body, /\[Host\]/)
  assert.match(
    body,
    /91\.108\.56\.100 = 91\.108\.56\.147,91\.108\.56\.135,91\.108\.56\.130, use-in-proxy=true/
  )
  assert.doesNotMatch(body, /use-local-host-item-for-proxy/)
})

test('Loon v2 keeps jq fallback operators inside quoted actions', async () => {
  const source = 'response if ${url} ~= /^https:\\/\\/acs\\.m\\.goofish\\.com\\/gw\\/adapter\\//i then response.json.jq(".data.items |= map(select((.template.name? // \\"\\") | test(\\"^my_fy[0-9]+_header$\\")))")'
  const { body, notifications } = await convert(source, 'surge-module')
  assert.equal(sectionLines(body, 'Body Rewrite').length, 1)
  assert.ok(body.includes('.template.name? //'))
  assert.doesNotMatch(JSON.stringify(notifications), /不支持以下内容|Action 缺少结束括号/)
})

test('Beta makes query-key URL matching order-insensitive across converted regex targets', async () => {
  const pattern = String.raw`^https:\/\/poi\.map\.xiaojukeji\.com\/mapapi\/startinfo\?api_version`
  const normalized = String.raw`^https:\/\/poi\.map\.xiaojukeji\.com\/mapapi\/startinfo\?(?:[^#?&]+&)*api_version`
  const source = [
    '#!name=query order compatibility',
    '[Rewrite]',
    `response if \${url} ~= /${pattern}/i then response.json.delete("rec_destination")`,
    '[URL Rewrite]',
    `${pattern} url reject`,
    '[Header Rewrite]',
    `${pattern} response-header-del X-Test`,
    '[Body Rewrite]',
    `http-response-jq ${pattern} '.'`,
    '[Script]',
    `http-response ${pattern} requires-body=true, script-path=https://example.com/a.js`,
  ].join('\n')

  const shuffledUrl =
    'https://poi.map.xiaojukeji.com/mapapi/startinfo?acc_key=redacted&access_key_id=1&api_version=1.0.4'
  const matcher = new RegExp(normalized, 'i')
  assert.ok(matcher.test(shuffledUrl))
  assert.ok(!matcher.test('https://poi.map.xiaojukeji.com/mapapi/startinfo?not_api_version=1'))

  for (const target of ['surge-module', 'shadowrocket-module', 'stash-stoverride']) {
    const { body } = await convert(source, target)
    assert.ok(body.includes(normalized), `${target} did not normalize the query matcher`)
  }

  const loon = await convert(source, 'loon-plugin')
  assert.ok(loon.body.includes(pattern))
  assert.ok(!loon.body.includes(normalized))
})

test('real 什么值得买 Loon plugin converts all native actions for Surge', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'fixtures', 'smzdm_remove_ads.lpx'), 'utf8')
  const jqUrl = 'https://kelee.one/Resource/JQLang/smzdm/home_smzdm_remove_ads.jq'
  const jq = fs.readFileSync(path.join(__dirname, 'fixtures', 'smzdm_home_remove_ads.jq'), 'utf8')
  const { body, notifications } = await convert(source, 'surge-module', { [jqUrl]: jq })
  assert.equal(sectionLines(body, 'Rule').length, 1)
  assert.equal(sectionLines(body, 'Body Rewrite').length, 28)
  assert.equal(sectionLines(body, 'Map Local').length, 7)
  assert.equal(sectionLines(body, 'MITM').length, 1)
  assert.match(body, /zz_content/)
  assert.match(body, /Content-Type:application\/json/)
  assert.doesNotMatch(JSON.stringify(notifications), /无法等价转换|不支持以下内容|失败/)
})

test('readable Loon .lpx source is not mistaken for an encrypted plugin', async () => {
  const sourceUrl = 'https://example.com/plain.lpx?token=1'
  const source = ['#!name=Plain Loon plugin', '[Rule]', 'DOMAIN-SUFFIX,example.com,DIRECT'].join('\n')
  const { body, notifications } = await convert(
    '',
    'surge-module',
    { [sourceUrl]: source },
    'loon-plugin',
    {},
    { sourceUrl }
  )

  assert.match(body, /example\.com/)
  assert.doesNotMatch(body, /Script Hub 重写转换: ❌/)
  assert.doesNotMatch(JSON.stringify(notifications), /加密私有插件|插件头内容/)
})

test('Loon .lpx source without a readable header is identified as encrypted', async () => {
  const sourceUrl = 'https://example.com/private.lpx'
  const { body, notifications } = await convert(
    '',
    'surge-module',
    { [sourceUrl]: 'encrypted payload' },
    'loon-plugin',
    {},
    { sourceUrl }
  )

  assert.match(body, /⚠️ 读取不到 Loon 插件头内容，判定为 Loon 加密的私有插件\(.lpx\)/)
  assert.match(JSON.stringify(notifications), /⚠️ 读取不到 Loon 插件头内容|加密的私有插件/)
})

test('Beta host modules route the Shadowrocket target into the converter', () => {
  const moduleFiles = [
    '../modules/script-hub.beta.surge.sgmodule',
    '../modules/script-hub.beta.egern.yaml',
    '../modules/script-hub.beta.loon.plugin',
    '../modules/script-hub.beta.rocket.module',
    '../modules/script-hub.beta.stash.stoverride',
    '../modules/script-hub.beta.qx.conf',
  ]
  for (const relative of moduleFiles) {
    const moduleText = fs.readFileSync(path.join(__dirname, relative), 'utf8')
    assert.match(moduleText, /shadowrocket-module/, relative)
    assert.match(moduleText, /Rewrite-Parser\.beta\.js/, relative)
  }
})

test('Beta Loon module uses native Loon v2 Script syntax', () => {
  const moduleText = fs.readFileSync(path.join(__dirname, '../modules/script-hub.beta.loon.plugin'), 'utf8')
  const scriptLines = moduleText
    .split(/\r?\n/)
    .filter(line => /^request if \$\{url\}/.test(line))
  assert.equal(scriptLines.length, 4)
  assert.ok(scriptLines.every(line => / then script\(".*\.beta\.js"\) with /.test(line)))
  assert.ok(scriptLines.some(line => /shadowrocket-module/.test(line)))
  assert.doesNotMatch(moduleText, /^http-request .*script-path=/m)
  assert.doesNotMatch(moduleText, /force-http-engine-hosts\s*=/)
})

test('Surge module arguments become Stash override parameters', async () => {
  const source = [
    '#!name=Args',
    '#!system=ios',
    '#!arguments=hostname:api.example.com,hosts:"a.example.com,b.example.com",region:HK,flag:true,ScriptOn:"",ScriptOff:"#",timeout:30',
    '#!arguments-desc=hostname: MITM 主机\\nregion: 地区',
    '[Header Rewrite]',
    'http-request ^https:\\/\\/h\\.example\\.com header-replace X-Region {{{region}}}',
    '[Body Rewrite]',
    'http-response ^https:\\/\\/b\\.example\\.com "foo" "{{{region}}}"',
    '[Script]',
    '{{{ScriptOn}}}on = type=http-response, pattern=^https:\\/\\/on\\.example\\.com, script-path=https://example.com/on.js, timeout={{{timeout}}}, engine=webview, argument="region={{{region}}}&flag={{{flag}}}"',
    '{{{ScriptOff}}}off = type=http-request, pattern=^https:\\/\\/off\\.example\\.com, script-path=https://example.com/off.js',
    'sole = type=cron, cronexp="0 8 * * *", script-path=https://example.com/cron.js, argument={{{flag}}}',
    '[MITM]',
    'hostname = %APPEND% {{{hostname}}}, {{{hosts}}}',
  ].join('\n')
  const { body, notifications } = await convert(source, 'stash-stoverride', {}, 'surge-module')
  assert.doesNotMatch(body, /^(?:system|arguments-desc):/m)
  assert.match(body, /  hostname:\n    type: input\n    title: "MITM 主机"\n    default: "api.example.com"/)
  assert.match(body, /  region:\n    type: input\n    title: "地区"\n    default: "HK"/)
  // A Boolean used alone as a string argument must stay a string.
  assert.match(body, /  flag:\n    type: select\n    title: "flag"\n    default: "true"\n    options:\n      - value: "true"\n      - value: "false"/)
  assert.match(body, /  timeout:\n    type: input\n    title: "timeout"\n    value-type: integer\n    default: 30/)
  assert.doesNotMatch(body, /^  (?:hosts|ScriptOn|ScriptOff):/m)
  assert.match(body, /mitm:\n    - "\$\{args\.hostname\}"\n    - "a\.example\.com"\n    - "b\.example\.com"/)
  assert.match(body, /h\\\.example\\\.com request-replace X-Region \$\{args\.region\}/)
  assert.match(body, /b\\\.example\\\.com response-replace-regex foo \$\{args\.region\}\n/)
  assert.match(body, /- match: \^https:\\\/\\\/on[^\n]*\n      name: "on_\d+"\n      type: response\n      engine: webkit\n      timeout: \$\{args\.timeout\}\n      argument: \|-\n        region=\$\{args\.region\}&flag=\$\{args\.flag\}/)
  assert.match(body, /#    - match: \^https:\\\/\\\/off/)
  assert.match(body, /argument: \|-\n        \$\{args\.flag\}/)
  const text = JSON.stringify(notifications)
  assert.match(text, /参数 ScriptOff 动态启停脚本，已按默认值禁用/)
  assert.match(text, /参数 hosts 已按默认值展开/)
})

test('Loon Argument types, lists, and dynamic enable map to Stash parameters', async () => {
  const source = [
    '[Argument]',
    'region = select,"CN","US",tag=地区,desc=选择地区',
    'enabled = switch,true,tag=启用',
    'disabled = switch,false,tag=停用',
    'level = select,1,2,type=number,tag=等级',
    'cronExp = input,"0 8 * * *",tag=执行时间',
    '[Script]',
    'http-response ^https:\\/\\/a\\.example\\.com script-path=https://example.com/a.js, tag=A, argument=[{region},{level},{enabled}], enable={enabled}',
    'cron {cronExp} script-path=https://example.com/c.js, tag=C',
    'request if ${url} ~= /^https:\\/\\/v2\\.example\\.com/ then script("https://example.com/v2.js", {${region}}) with enable=${disabled}, tag="V2"',
  ].join('\n')
  const { body, notifications } = await convert(source, 'stash-stoverride')
  assert.match(body, /  region:\n    type: select\n    title: "地区"\n    description: "选择地区"\n    default: "CN"\n    options:\n      - value: "CN"\n      - value: "US"/)
  assert.match(body, /  level:\n    type: select\n    title: "等级"\n    default: "1"\n    options:\n      - value: "1"\n      - value: "2"/)
  assert.match(body, /  enabled:\n    type: switch\n    title: "启用"\n    default: true/)
  assert.match(body, /argument: \|-\n        region=\$\{args\.region\}&level=\$\{args\.level\}&enabled=\$\{args\.enabled\}/)
  assert.match(body, /cron: \$\{args\.cronExp\}/)
  assert.match(body, /\n    - match: \^https:\\\/\\\/a\\\.example/)
  assert.match(body, /#    - match: \^https:\\\/\\\/v2\\\.example/)
  assert.doesNotMatch(body, /"V2_\d+":/)
  const text = JSON.stringify(notifications)
  assert.match(text, /参数 enabled 动态启停脚本，已按默认值启用/)
  assert.match(text, /参数 disabled 动态启停脚本，已按默认值禁用/)

  // Loon -> Loon keeps every select option and the declared number type.
  const loon = await convert(source, 'loon-plugin')
  assert.match(loon.body, /region=select,"CN","US",tag=地区/)
  assert.match(loon.body, /level=select,1,2,type=number,tag=等级/)
})

test('Stash hosts, panels, metadata, quoted headers, and empty sections', async () => {
  const surge = await convert([
    '#!name=Hosts',
    '#!homepage=https://example.com',
    '#!requirement=CORE_VERSION>=20',
    '[Host]',
    'one.example.com = 1.2.3.4',
    '*.multi.example.com = 1.1.1.1, 2.2.2.2',
    'dns.example.com = server:8.8.8.8',
    '[Panel]',
    'info = script-name=info, title="网络信息", content="加载中", icon=wifi, icon-color=#ff0000, update-interval=600',
    '[Script]',
    'info = type=generic, script-path=https://example.com/info.js, argument=a=1',
    'off = type=http-request, pattern=^https:\\/\\/off, script-path=https://example.com/off.js, enable=false',
  ].join('\n'), 'stash-stoverride', {}, 'surge-module')
  assert.match(surge.body, /^homepage: \|-/m)
  assert.doesNotMatch(surge.body, /^requirement:/m)
  assert.match(surge.body, /hosts:\n  "one\.example\.com": "1\.2\.3\.4"\n  "\*\.multi\.example\.com": \["1\.1\.1\.1", "2\.2\.2\.2"\]/)
  assert.match(JSON.stringify(surge.notifications), /dns\.example\.com = server:8\.8\.8\.8/)
  assert.match(surge.body, /tiles:\n  - name: "info_\d+"\n    interval: 600\n    title: "网络信息"\n    content: "加载中"\n    icon: "wifi"\n    backgroundColor: "#ff0000"/)
  // Every request script is disabled, so the script key and its http parent must not become YAML null.
  assert.doesNotMatch(surge.body, /^\s*script:\s*$/m)
  assert.doesNotMatch(surge.body, /^http:\s*$/m)

  const loon = await convert([
    '[Host]',
    'proxy.example.com = 5.6.7.8, use-in-proxy=true',
    '[Rewrite]',
    '^https:\\/\\/h\\.example\\.com header-replace User-Agent Unknown',
    '[MITM]',
    'hostname = h.example.com',
  ].join('\n'), 'stash-stoverride')
  assert.match(loon.body, /hosts:\n  "proxy\.example\.com": "5\.6\.7\.8"/)
  assert.match(loon.body, /proxy-hosts:\n  "proxy\.example\.com": "5\.6\.7\.8"/)
  assert.match(loon.body, /h\\\.example\\\.com request-replace User-Agent Unknown\n/)
})

test('Stash installs a Loon or Surge module URL directly and passes other clients through', async () => {
  const source = '#!name=Direct\n[Rule]\nDOMAIN,ad.example.com,REJECT'
  for (const [requestUrl, type] of [
    ['https://raw.githubusercontent.com/u/r/main/Direct.plugin', 'loon'],
    ['https://raw.githubusercontent.com/u/r/main/Direct.lpx?raw=true', 'loon'],
    ['https://github.com/u/r/blob/main/Direct.sgmodule?raw=true', 'surge'],
  ]) {
    const stash = await convert('', 'unused', { [requestUrl]: source }, 'unused', {}, {
      requestUrl,
      requestHeaders: { 'User-Agent': 'Stash/3.7.0 Clash/1.9.0' },
    })
    assert.match(stash.body, /^name: \|-\n  Direct/m, `${type} ${requestUrl}`)
    assert.match(stash.body, /rules:\n  - DOMAIN,ad\.example\.com,REJECT/)

    const browser = await convert('', 'unused', { [requestUrl]: source }, 'unused', {}, {
      requestUrl,
      requestHeaders: { 'user-agent': 'script-hub/1.0.0' },
    })
    assert.equal(browser.body, '')
  }
})

test('Surge JSON arguments substitute the last key and line requirements stay conditional', async () => {
  const source = [
    '#!arguments=auto_hd:true,on_the_go:true',
    '[Script]',
    'response = type=http-response,pattern=^https:\\/\\/r\\.example\\.com,script-path=https://example.com/r.js,argument="{"autoHd":{{{auto_hd}}},"onTheGo":{{{on_the_go}}}}"',
    `hd = type=http-request,pattern=^https:\\/\\/hd\\.example\\.com,script-path=https://example.com/hd.js,argument="{"autoHd":{{{auto_hd}}}}" #!REQUIREMENT "'{{{auto_hd}}}' == 'true'"`,
  ].join('\n')
  const stash = await convert(source, 'stash-stoverride', {}, 'surge-module')
  const args = [...stash.body.matchAll(/argument: \|-\n\s+([^\n]+)/g)].map(match => match[1])
  assert.deepEqual(args, ['{"autoHd":${args.auto_hd},"onTheGo":${args.on_the_go}}', '{"autoHd":${args.auto_hd}}'])
  assert.match(stash.body, /^  on_the_go:\n    type: switch/m)
  assert.match(stash.body, /\n    - match: \^https:\\\/\\\/hd/)
  assert.match(JSON.stringify(stash.notifications), /#!REQUIREMENT.*已按参数默认值启用/)

  const disabled = await convert(source.replace('auto_hd:true', 'auto_hd:false'), 'stash-stoverride', {}, 'surge-module')
  assert.match(disabled.body, /#    - match: \^https:\\\/\\\/hd/)

  const surge = await convert(source, 'surge-module', {}, 'surge-module')
  assert.match(surge.body, /argument="\{"autoHd":\{\{\{auto_hd\}\}\}\}" #!REQUIREMENT "'\{\{\{auto_hd\}\}\}' == 'true'"/)
})

test('jq-path references load the jq file instead of becoming a literal filter', async () => {
  const jqUrl = 'https://example.com/filter.jq'
  const jqFile = '# header\n.a = "x # not a comment" # trailing\n| del(.ad)\n'
  const expected = '.a = "x # not a comment"  | del(.ad)'
  const source = [
    `response if \${url} ~= /^https:\\/\\/v2\\.example\\.com/ then response.json.jq("jq-path=${jqUrl}")`,
    `^https:\\/\\/quoted\\.example\\.com response-body-json-jq jq-path="${jqUrl}"`,
    `^https:\\/\\/bare\\.example\\.com response-body-json-jq jq-path=${jqUrl}`,
  ].join('\n')
  const stash = await convert(source, 'stash-stoverride', { [jqUrl]: jqFile })
  assert.doesNotMatch(stash.body, /jq-path/)
  for (const host of ['v2', 'quoted', 'bare']) {
    assert.ok(stash.body.includes(`${host}\\.example\\.com response-jq ${expected}\n`), host)
  }
  assert.doesNotMatch(JSON.stringify(stash.notifications), /不支持以下内容/)

  // A file that cannot be loaded is reported instead of emitting an empty filter.
  const missing = await convert(source, 'stash-stoverride', {}, 'loon-plugin', {}, { httpStatus: 404 })
  assert.doesNotMatch(missing.body, /response-jq/)
  assert.match(JSON.stringify(missing.notifications), /jq_file 下载失败/)

  // Loon -> Loon upgrades the legacy file reference to json.jq_file.
  const loon = await convert(source, 'loon-plugin', { [jqUrl]: jqFile })
  assert.match(loon.body, /quoted\\\.example\\\.com\/i? then response\.json\.jq_file\("https:\/\/example\.com\/filter\.jq"\)/)
  assert.match(loon.body, /bare\\\.example\\\.com\/i? then response\.json\.jq_file\("https:\/\/example\.com\/filter\.jq"\)/)
  assert.doesNotMatch(loon.body, /(?:quoted|bare)\\\.example\\\.com\/i? then response\.json\.jq\(/)
})

test('Stash conversion downloads only the override response scripts through the done fix', async () => {
  const source = `#!name=Done fix
[Script]
yt.response = type=http-response,pattern=^https:\\/\\/example\\.com\\/next,requires-body=1,binary-body-mode=1,script-path=https://raw.githubusercontent.com/a/b/main/response.js
yt.request = type=http-request,pattern=^https:\\/\\/example\\.com\\/log,script-path=https://raw.githubusercontent.com/a/b/main/request.js

[MITM]
hostname = %APPEND% example.com
`
  const fixed = await convert(source, 'stash-stoverride', {}, 'surge-module')
  assert.match(
    fixed.body,
    /url: http:\/\/script\.hub\/convert\/_start_\/https:\/\/raw\.githubusercontent\.com\/a\/b\/main\/response\.js\/_end_\/response\.js\?type=stash-script&target=stash-script&stashDoneFix=true$/m
  )
  assert.match(fixed.body, /url: https:\/\/raw\.githubusercontent\.com\/a\/b\/main\/request\.js$/m)

  const disabled = await convert(source, 'stash-stoverride', {}, 'surge-module', { stashDoneFix: 'false' })
  assert.doesNotMatch(disabled.body, /stashDoneFix/)
  assert.match(disabled.body, /url: https:\/\/raw\.githubusercontent\.com\/a\/b\/main\/response\.js$/m)

  const surge = await convert(source, 'surge-module', {}, 'surge-module')
  assert.doesNotMatch(surge.body, /stashDoneFix/)
})

test('Stash deduplicates metadata keys when both #!category and #!tag are present', async () => {
  const both = await convert(
    [
      '#!name=AdBlock',
      '#!desc=Desc',
      '#!category=PrimaryCategory',
      '#!tag=TagOne, TagTwo',
      '[Rule]',
      'DOMAIN,ad.example.com,REJECT',
    ].join('\n'),
    'stash-stoverride'
  )
  assert.equal((both.body.match(/^category:/gm) || []).length, 1)
  assert.match(both.body, /^category: \|-\n  PrimaryCategory$/m)
  assert.doesNotMatch(both.body, /TagOne/)

  const tagOnly = await convert(
    ['#!name=TagOnly', '#!tag=FallbackCategory', '[Rule]', 'DOMAIN,ad.example.com,REJECT'].join('\n'),
    'stash-stoverride'
  )
  assert.equal((tagOnly.body.match(/^category:/gm) || []).length, 1)
  assert.match(tagOnly.body, /^category: \|-\n  FallbackCategory$/m)

  const loon = await convert(
    ['#!name=LoonMeta', '#!category=PrimaryCategory', '#!tag=NativeTag', '[Rule]', 'DOMAIN,ad.example.com,REJECT'].join(
      '\n'
    ),
    'loon-plugin'
  )
  assert.equal((loon.body.match(/^#!tag=/gm) || []).length, 1)
  assert.match(loon.body, /^#!tag=NativeTag$/m)
})

test('commented legacy Loon body rewrites stay commented in Stash and drop under del=true', async () => {
  const source = [
    '[Rewrite]',
    '#^https?:\\/\\/www\\.pushplus\\.plus.* response-body-replace-regex (<head>) $1<style type="text/css"> div.x {display: none! important} </style />',
    '# ^https?:\\/\\/vv\\.video\\.qq\\.com\\/getvinfo response-body-replace-regex &a=\\d &a=0',
    '#^https?:\\/\\/jq\\.example\\.com\\/off response-body-json-jq .ad = []',
    '^https?:\\/\\/live\\.example\\.com\\/ok response-body-replace-regex foo bar',
  ].join('\n')

  const kept = await convert(source, 'stash-stoverride')
  assert.doesNotMatch(kept.body, /^\s+- >-\n\s+#\^https?/m)
  assert.doesNotMatch(kept.body, /pushplus/)
  assert.match(kept.body, /# - >-\n\s+#   \^https\?:\\\/\\\/vv\\\.video\\\.qq\\\.com\\\/getvinfo response-replace-regex &a=\\d &a=0/)
  assert.match(kept.body, /# - >-\n\s+#   \^https\?:\\\/\\\/jq\\\.example\\\.com\\\/off response-jq \.ad = \[\]/)
  assert.match(kept.body, /    - >-\n      \^https\?:\\\/\\\/live\\\.example\\\.com\\\/ok response-replace-regex foo bar/)
  assert.doesNotMatch(JSON.stringify(kept.notifications), /不支持以下内容/)

  const deleted = await convert(source, 'stash-stoverride', {}, 'loon-plugin', { del: 'true' })
  assert.doesNotMatch(deleted.body, /pushplus|getvinfo|jq\.example\.com/)
  assert.match(deleted.body, /live\\\.example\\\.com\\\/ok response-replace-regex foo bar/)
})

test('Stash translates jq IN(...) filters to jaq-compatible any(...) expressions', async () => {
  const source = [
    '[Rewrite]',
    'response if ${url} ~= /^https:\\/\\/a\\.example\\.com\\// then response.json.jq(`.data |= with_entries(if .key | IN("show", "event_list") then .value = [] else . end)`)',
    'response if ${url} ~= /^https:\\/\\/b\\.example\\.com\\// then response.json.jq(`.items |= map(select(IN(.kind; "ad", "promo") | not)) | .note = "literal IN(1, 2)"`)',
    'response if ${url} ~= /^https:\\/\\/c\\.example\\.com\\// then response.json.jq(`def IN(s): any(s == .; .); .x | IN("a", "b")`)',
  ].join('\n')

  const stash = await convert(source, 'stash-stoverride')
  assert.ok(stash.body.includes('.key | any(("show", "event_list") == .; .)'))
  assert.ok(stash.body.includes('any((.kind) == ("ad", "promo"); .) | not'))
  assert.ok(stash.body.includes('.note = "literal IN(1, 2)"'))
  assert.ok(stash.body.includes('def IN(s): any(s == .; .); .x | IN("a", "b")'))
  assert.doesNotMatch(JSON.stringify(stash.notifications), /不支持以下内容/)

  const surge = await convert(source, 'surge-module')
  assert.ok(surge.body.includes('.key | IN("show", "event_list")'))
})

test('Stash normalizes nested logical rule operators and supports documented Stash rule types', async () => {
  const source = [
    '[Rule]',
    'AND, ((IP-CIDR, 110.249.199.75/32, no-resolve), (DEST-PORT, 6443)), REJECT-NO-DROP',
    'AND, ((SRC-IP-CIDR, 192.168.1.0/24), (DOMAIN-SUFFIX, example.com)), DIRECT',
    'DOMAIN-REGEX,^ad\\..*\\.example\\.com$,REJECT',
    'GEOIP,CN,DIRECT,no-resolve',
    'PROTOCOL,QUIC,REJECT',
    'NETWORK,UDP,DIRECT',
    'SRC-IP-CIDR,192.168.1.0/24,DIRECT',
    'SRC-PORT,52000,DIRECT',
    'PROCESS-NAME,Telegram,DIRECT',
    'URL-REGEX,^https://direct\\.example\\.com/,DIRECT',
  ].join('\n')

  const stash = await convert(source, 'stash-stoverride')
  assert.match(stash.body, /- AND,\(\(IP-CIDR,110\.249\.199\.75\/32,no-resolve\),\(DST-PORT,6443\)\),REJECT\n/)
  assert.match(stash.body, /- AND,\(\(SRC-IP,192\.168\.1\.0\/24\),\(DOMAIN-SUFFIX,example\.com\)\),DIRECT\n/)
  assert.match(stash.body, /- DOMAIN-REGEX,\^ad\\\.\.\*\\\.example\\\.com\$,REJECT/)
  assert.match(stash.body, /- GEOIP,CN,DIRECT,no-resolve/)
  assert.match(stash.body, /- PROTOCOL,QUIC,REJECT/)
  assert.match(stash.body, /- NETWORK,UDP,DIRECT/)
  assert.match(stash.body, /- SRC-IP,192\.168\.1\.0\/24,DIRECT/)
  assert.match(stash.body, /- SRC-PORT,52000,DIRECT/)
  assert.match(stash.body, /- PROCESS-NAME,Telegram,DIRECT/)
  assert.match(stash.body, /- URL-REGEX,\^https:\/\/direct\\\.example\\\.com\/,DIRECT/)
  assert.doesNotMatch(stash.body, /DEST-PORT|SRC-IP-CIDR/)
  assert.doesNotMatch(JSON.stringify(stash.notifications), /不支持以下内容/)
})

test('Stash avoids duplicate script-providers for shared request/response URLs and quotes star cron expressions', async () => {
  const source = [
    '[Script]',
    'shared-req = type=http-request, pattern=^https:\\/\\/example\\.com\\/a, script-path=https://example.com/shared.js',
    'shared-res = type=http-response, pattern=^https:\\/\\/example\\.com\\/b, script-path=https://example.com/shared.js, requires-body=1',
    'tick = type=cron, cronexp="*/5 * * * *", script-path=https://example.com/tick.js, engine=webview',
  ].join('\n')

  const stash = await convert(source, 'stash-stoverride', {}, 'surge-module')
  const providerNames = [...stash.body.slice(stash.body.indexOf('script-providers:')).matchAll(/^  "([^"]+)":$/gm)].map(
    m => m[1]
  )
  assert.equal(providerNames.length, new Set(providerNames).size)
  assert.equal(providerNames.length, 3)
  assert.match(stash.body, /url: https:\/\/example\.com\/shared\.js$/m)
  assert.match(stash.body, /url: http:\/\/script\.hub\/convert\/_start_\/https:\/\/example\.com\/shared\.js\/_end_\/shared\.js\?type=stash-script&target=stash-script&stashDoneFix=true$/m)
  assert.match(stash.body, /cron: "\*\/5 \* \* \* \*"\n      engine: webkit/)
})

test('Loon v2 URL regex capture bindings (as name) map to redirect and url.replace targets', async () => {
  const source = [
    '[Rewrite]',
    'request if ${url} ~= /^https:\\/\\/spclient\\.example\\.com\\/artist\\/(.*)&platform=iphone/i as urlMatch then url.replace("https://spclient.example.com/artist/${urlMatch.1}&platform=ipad")',
    'request if ${url} ~= /^(http:\\/\\/vg\\.example\\.com\\/topic\\?a=)false(&b=1$)/i as urlMatch then redirect(302, "${urlMatch.1}true${urlMatch.2}")',
    'request if ${url} ~= /^https:\\/\\/num\\.example\\.com\\/(\\d+)/ as m then redirect(307, "https://num.example.com/${m.1}0")',
    'request if ${url} ~= /^https:\\/\\/bad-header\\.example\\.com\\/(\\d+)/ as item then request.header.set("X-Id", "${item.1}")',
    'request if ${url} ~= /^https:\\/\\/bad-ref\\.example\\.com\\/(.*)/ as item then redirect(302, "https://x/${other.1}")',
  ].join('\n')

  const stash = await convert(source, 'stash-stoverride')
  assert.ok(stash.body.includes('https://spclient.example.com/artist/$1&platform=ipad transparent'))
  assert.ok(stash.body.includes('$1true$2 302'))
  assert.ok(stash.body.includes('https://num.example.com/${1}0 307'))
  assert.doesNotMatch(stash.body, /bad-header|bad-ref/)
  assert.match(JSON.stringify(stash.notifications), /仅支持用于 url\.replace 和 redirect/)
  assert.match(JSON.stringify(stash.notifications), /无法等价转换的 Loon v2 变量：\$\{other\.1\}/)

  const surge = await convert(source, 'surge-module')
  assert.ok(surge.body.includes('https://spclient.example.com/artist/$1&platform=ipad header'))
  assert.ok(surge.body.includes('$1true$2 302'))
})

test('Loon v2 json.replace and json.add accept JSON object and array literals', async () => {
  const source = [
    '[Rewrite]',
    'response if ${url} ~= /^https:\\/\\/obj\\.example\\.com\\/cfg$/i then response.json.replace("data", {})',
    'response if ${url} ~= /^https:\\/\\/arr\\.example\\.com\\/cfg$/i then response.json.add("items", [1, {"ok": true}])',
    'response if ${url} ~= /^https:\\/\\/batch\\.example\\.com\\/cfg$/i then response.json.replace(["a", "b"], [{}, []])',
  ].join('\n')

  for (const target of ['stash-stoverride', 'surge-module', 'shadowrocket-module']) {
    const { body, notifications } = await convert(source, target)
    assert.ok(body.includes('setpath(["data"]; {})'), target)
    assert.ok(body.includes('setpath(["items"]; [1,{"ok":true}])'), target)
    assert.ok(body.includes('setpath(["a"]; {})'), target)
    assert.ok(body.includes('setpath(["b"]; [])'), target)
    assert.doesNotMatch(JSON.stringify(notifications), /不支持以下内容/)
  }
})

test('Stash sanitizes invalid regex letter escapes and \\Z across rewrite, mock, script, and rule entries', async () => {
  const source = [
    '[Rule]',
    'DOMAIN-REGEX,^ad\\.kfc\\.com.\\cn$,REJECT',
    'URL-REGEX,^https?:\\/\\/direct\\.example\\.com.\\cn\\/ok\\Z,DIRECT',
    'URL-REGEX,^https?:\\/\\/rej\\.example\\.com.\\cn\\/ad,REJECT',
    '[Rewrite]',
    'request if ${url} ~= /^https?:\\/\\/res\\.kfc\\.com.\\cn\\/advertisement\\//i then reject(404)',
    'response if ${url} ~= /^https?:\\/\\/body\\.example\\.com.\\cn\\//i then response.body.replace(/bad\\qtoken/, "ok")',
    'request if ${url} ~= /^https?:\\/\\/hdr\\.example\\.com.\\cn\\//i then request.header.replace_regex("X-Test", /foo\\mbar/, "baz")',
    'response if ${url} ~= /^https?:\\/\\/mock\\.example\\.com.\\cn\\//i then response.body.mock("json", `{"ok":1}`, 200)',
    'request if ${url} ~= /^https?:\\/\\/keep\\.example\\.com\\/\\\\c\\/\\d+\\/\\w+/i then reject(200)',
    '[Script]',
    'http-response ^https?:\\/\\/js\\.example\\.com.\\cn\\/api\\Z script-path=https://example.com/a.js, tag=s1',
  ].join('\n')

  const stash = await convert(source, 'stash-stoverride')
  assert.match(stash.body, /- DOMAIN-REGEX,\^ad\\\.kfc\\\.com\.cn\$,REJECT/)
  assert.match(stash.body, /- URL-REGEX,\^https\?:\\\/\\\/direct\\\.example\\\.com\.cn\\\/ok\\z,DIRECT/)
  assert.ok(stash.body.includes('(?i)^https?:\\/\\/res\\.kfc\\.com.cn\\/advertisement\\/ - reject\n'))
  assert.ok(stash.body.includes('^https?:\\/\\/rej\\.example\\.com.cn\\/ad - reject'))
  assert.ok(stash.body.includes('(?i)^https?:\\/\\/body\\.example\\.com.cn\\/ response-replace-regex badqtoken ok'))
  assert.ok(stash.body.includes('(?i)^https?:\\/\\/hdr\\.example\\.com.cn\\/ request-replace-regex X-Test foombar baz'))
  assert.ok(stash.body.includes('match: "(?i)^https?:\\\\/\\\\/mock\\\\.example\\\\.com.cn\\\\/"'))
  assert.ok(stash.body.includes('(?i)^https?:\\/\\/keep\\.example\\.com\\/\\\\c\\/\\d+\\/\\w+ - reject-200'))
  assert.ok(stash.body.includes('- match: ^https?:\\/\\/js\\.example\\.com.cn\\/api\\z'))
  assert.doesNotMatch(stash.body, /(?<!\\)\\c/)
})

test('getHn splits concatenated hostname directives without truncating or corrupting MITM entries', async () => {
  const source = [
    '[MITM]',
    'hostname = %APPEND% a.example.com, b.51job*.comhostname = c.example.com, d.example.comhostname = %APPEND% e.example.com',
  ].join('\n')

  const stash = await convert(source, 'stash-stoverride')
  for (const host of ['a.example.com', 'b.51job*.com', 'c.example.com', 'd.example.com', 'e.example.com']) {
    assert.ok(stash.body.includes(`- "${host}"`), `missing host ${host}`)
  }
  assert.doesNotMatch(stash.body, /comhostname/)
})

test('Stash normalizes invalid DOMAIN/DOMAIN-SUFFIX payloads (leading hyphen, dot, wildcard, IPv4) and drops unfixable domains', async () => {
  const source = [
    '[Rule]',
    'DOMAIN-SUFFIX,-normal-lq.zijieapi.com,REJECT',
    'DOMAIN-SUFFIX,.leading.example.com,REJECT',
    'DOMAIN-SUFFIX,a*b.example.com,REJECT',
    'DOMAIN,1.2.3.4,REJECT',
    'DOMAIN-SUFFIX,a..b.example.com,REJECT',
    'DOMAIN,-bad.example.com,REJECT',
    'AND,((DOMAIN-SUFFIX,-nested-lq.zijieapi.com),(DOMAIN,.ok.example.com)),REJECT',
    'AND,((DOMAIN,bad-.example.com),(DOMAIN,ok.example.com)),REJECT',
    'DOMAIN-SUFFIX,_dmarc.example.com,DIRECT',
  ].join('\n')

  const stash = await convert(source, 'stash-stoverride')
  assert.match(stash.body, /- DOMAIN-WILDCARD,\*-normal-lq\.zijieapi\.com,REJECT\n/)
  assert.match(stash.body, /- DOMAIN-SUFFIX,leading\.example\.com,REJECT\n/)
  assert.match(stash.body, /- DOMAIN-WILDCARD,a\*b\.example\.com,REJECT\n/)
  assert.match(stash.body, /- IP-CIDR,1\.2\.3\.4\/32,REJECT,no-resolve\n/)
  assert.match(stash.body, /- AND,\(\(DOMAIN-WILDCARD,\*-nested-lq\.zijieapi\.com\),\(DOMAIN,ok\.example\.com\)\),REJECT\n/)
  assert.match(stash.body, /- DOMAIN-SUFFIX,_dmarc\.example\.com,DIRECT\n/)
  assert.doesNotMatch(stash.body, /DOMAIN-SUFFIX,-normal-lq|a\.\.b\.example\.com|DOMAIN,-bad\.example\.com|bad-\.example\.com/)
  assert.match(JSON.stringify(stash.notifications), /a\.\.b\.example\.com/)
  assert.match(JSON.stringify(stash.notifications), /bad-\.example\.com/)
})

test('Stash maps Surge/Loon PROTOCOL aliases (HTTPS->TLS, UDP-QUIC->QUIC) and drops unsupported protocols', async () => {
  const source = [
    '[Rule]',
    'AND,((DOMAIN,api.m.jd.com,extended-matching),(DEST-PORT,443),(NOT,((PROTOCOL,HTTPS)))),REJECT-NO-DROP',
    'AND,((DOMAIN-SUFFIX,jd.com),(PROTOCOL,UDP-QUIC)),REJECT',
    'PROTOCOL,HTTPS,DIRECT',
    'PROTOCOL,UDP-QUIC,REJECT',
    'PROTOCOL,DOH,REJECT',
    'AND,((DOMAIN,dns.example.com),(PROTOCOL,DOQ)),REJECT',
    'PROTOCOL,TLS,DIRECT',
  ].join('\n')

  const stash = await convert(source, 'stash-stoverride', {}, 'surge-module')
  assert.match(stash.body, /- AND,\(\(DOMAIN,api\.m\.jd\.com\),\(DST-PORT,443\),\(NOT,\(\(PROTOCOL,TLS\)\)\)\),REJECT\n/)
  assert.match(stash.body, /- AND,\(\(DOMAIN-SUFFIX,jd\.com\),\(PROTOCOL,QUIC\)\),REJECT\n/)
  assert.match(stash.body, /- PROTOCOL,TLS,DIRECT\n/)
  assert.match(stash.body, /- PROTOCOL,QUIC,REJECT\n/)
  assert.doesNotMatch(stash.body, /PROTOCOL,(?:HTTPS|UDP-QUIC|DOH|DOQ)/)
  assert.match(JSON.stringify(stash.notifications), /PROTOCOL,DOH,REJECT/)
  assert.match(JSON.stringify(stash.notifications), /PROTOCOL,DOQ/)

  const surge = await convert(source, 'surge-module', {}, 'surge-module')
  assert.match(surge.body, /PROTOCOL,HTTPS,DIRECT/)
})
