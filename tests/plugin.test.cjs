const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../src');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const info = JSON.parse(read('info.json'));
const defaults = Object.fromEntries(info.options.map(o => [o.identifier, o.defaultValue || '']));
const json = value => JSON.parse(JSON.stringify(value));
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function decode(bytes) { try { return decoder.decode(bytes); } catch { return null; } }
function mock(options = {}) {
  const requests = [];
  const context = vm.createContext({
    $option: { ...defaults, apiKey: 'sk-test', ...options },
    $data: { fromByteArray: arr => ({ toUTF8: () => decode(Buffer.from(arr)) }) },
    $http: {
      request: req => requests.push(req),
      streamRequest: req => requests.push(req)
    },
    require(name) {
      const wrap = vm.runInContext('(function(module, exports){\n' + read(name) + '\n})', context);
      const mod = { exports: {} };
      wrap(mod, mod.exports);
      return mod.exports;
    }
  });
  vm.runInContext(read('main.js'), context);
  function start(query = {}, verify = false) {
    const updates = [], results = [];
    const end = payload => results.push(json(payload));
    if (verify) context.pluginValidate(end);
    else context.translate({
      text: 'Hi\nBob', from: 'auto', to: 'auto', detectFrom: 'en', detectTo: 'zh-Hans',
      onStream: v => updates.push(json(v).result.content.text), onCompletion: end, ...query
    });
    const request = requests.shift();
    return {
      request, updates, results,
      feed(data, step) {
        const bytes = Buffer.from(data);
        for (let i = 0; i < bytes.length; i += step || bytes.length) {
          const part = bytes.subarray(i, i + (step || bytes.length));
          request.streamHandler({ text: decode(part), rawData: { toByteArray: () => [...part] } });
        }
      },
      finish(data, statusCode = 200) {
        request.handler({ response: { statusCode }, data });
        assert.equal(results.length, 1);
        return results[0];
      }
    };
  }
  return { start, context, requests };
}
const event = obj => 'data: ' + JSON.stringify(obj) + '\r\n\r\n';
const frame = (content, finish_reason = null) => event({ choices: [{ delta: { content }, finish_reason }] });
const full = (content, finish_reason = 'stop') => ({ choices: [{ message: { content }, finish_reason }] });

test('Bob manifest, menu defaults, public functions and language map', () => {
  assert.match(info.identifier, /^[a-z0-9.]+$/);
  assert.equal(info.category, 'translate');
  assert.equal(Object.keys(defaults).length, info.options.length);
  for (const o of info.options) {
    if (o.type === 'menu') assert.ok(o.menuValues.some(v => v.value === o.defaultValue));
    else assert.equal(o.textConfig.type, o.identifier === 'apiKey' ? 'secure' : 'visible');
  }
  const { context, start } = mock();
  assert.equal(context.pluginTimeoutInterval(), 120);
  const codes = context.supportLanguages();
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(codes.includes('auto') && codes.includes('zh-Hant'));
  for (const to of codes.filter(c => c !== 'auto')) assert.ok(start({ to }).request.body.parameters.translation_options.target_lang);
});

test('compatible request uses a single user message and forwards cancellation', () => {
  const cancelSignal = {};
  const r = mock({ usageProtocol: 'openai' }).start({ cancelSignal }).request;
  assert.equal(r.cancelSignal, cancelSignal);
  assert.equal(r.url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.equal(r.header.Authorization, 'Bearer sk-test');
  assert.equal(r.header['Content-Type'], 'application/json');
  assert.deepEqual(json(r.body), {
    messages: [{ role: 'user', content: 'Hi\nBob' }], model: 'qwen-mt-plus', stream: true,
    stream_options: { include_usage: true }, translation_options: { source_lang: 'auto', target_lang: 'Chinese' }
  });
});

test('workspace endpoint, glossary, memory, domain, prompt and numeric limits', () => {
  const { start, context } = mock({
    usageProtocol: 'openai', workspace: 'llm-demo', region: 'eu-central-1', domains: 'Use IT terminology.',
    terms: ' Bob => 鲍勃\n\n  UI => 界面', tm_list: '[{"source":"Hi","target":"你好"}]',
    prompt: '{source_lang} → {target_lang}\n{text}', max_tokens: '8192', top_p: '1',
    seed: '0', top_k: '0', temperature: '0', repetition_penalty: '1.01', timeout: '240',
    include_usage: 'on'
  });
  const r = start({ from: 'en', to: 'zh-Hant', text: '$& {text}' }).request;
  assert.equal(context.pluginTimeoutInterval(), 240);
  assert.equal(r.timeout, 240);
  assert.match(r.url, /^https:\/\/llm-demo\.eu-central-1\.maas\.aliyuncs\.com\//);
  assert.deepEqual(json(r.body), {
    messages: [{ role: 'user', content: 'English → Traditional Chinese\n$& {text}' }],
    translation_options: { source_lang: 'English', target_lang: 'Traditional Chinese',
      terms: [{ source: 'Bob', target: '鲍勃' }, { source: 'UI', target: '界面' }],
      tm_list: [{ source: 'Hi', target: '你好' }], domains: 'Use IT terminology.' },
    model: 'qwen-mt-plus', stream: true, stream_options: { include_usage: true },
    max_tokens: 8192, temperature: 0, seed: 0, top_p: 1, top_k: 0, repetition_penalty: 1.01
  });
});

test('invalid settings never send a request', () => {
  for (const options of [{ apiKey: '' }, { seed: '2147483648' }, { max_tokens: '8193' },
    { workspace: 'a.b/c' }, { region: 'eu-central-1' }, { region: 'bogus' }, { top_p: '0' },
    { top_k: '-1' }, { temperature: '2' }, { repetition_penalty: 'NaN' }, { timeout: '29' },
    { terms: 'foo' }, { terms: '[{' }, { tm_list: '[{"source":"hi"}]' }]) {
    const t = mock(options).start();
    assert.equal(t.request, undefined);
    assert.ok(t.results[0].error.message);
  }
  assert.equal(mock().start({ detectTo: 'wyw' }).results[0].error.type, 'unsupportedLanguage');
});

test('SSE handles arbitrary UTF-8 and CRLF splits, corrections, duplicates, usage and DONE', () => {
  const data = ': ping\r\n\r\n' + frame('') + frame('中') + frame('中国') + frame('中文🌙\n測試') +
    frame('中文🌙\n測試', 'stop') + frame('', 'stop') + event({ choices: [], usage: { total_tokens: 9 } }) + 'data: [DONE]';
  for (const size of [1, 2, 3, 5, 7, 8, 13, 23, 67, 4096]) {
    const t = mock({ include_usage: 'on' }).start();
    t.feed(data, size);
    const r = t.finish();
    assert.deepEqual(t.updates, ['中', '中国', '中文🌙\n測試']);
    assert.equal(r.result.raw.usage.total_tokens, 9);
    assert.deepEqual(r.result.toParagraphs, ['中文🌙\n測試\n\n合计 9 Tokens · 缺少分项，无法估价']);
    t.feed(frame('late'));
    t.finish();
    assert.equal(t.updates.length, 3);
  }
});

test('normal JSON mode, markdown, region and Bob source detection', () => {
  const t = mock({ source: 'bob', region: 'ap-southeast-1', format: 'markdown', stream: 'off', include_usage: 'off' }).start();
  assert.match(t.request.url, /dashscope-intl/);
  assert.equal(t.request.body.translation_options.source_lang, 'English');
  assert.equal(t.request.body.stream_options, undefined);
  assert.equal(t.request.streamHandler, undefined);
  assert.deepEqual(t.finish(JSON.stringify(full('# 嗨\n\nBob'))).result.content,
    { format: 'markdown', text: '# 嗨\n\nBob' });
});

test('errors include status, omit keys and reject incomplete responses', () => {
  const t = mock().start();
  t.feed(JSON.stringify({ error: { code: 'InvalidApiKey', message: 'bad sk-test' } }), 2);
  const error = t.finish(undefined, 401).error;
  assert.equal(error.type, 'secretKey');
  assert.doesNotMatch(error.message, /sk-test/);
  assert.match(error.message, /401/);
  assert.match(mock({ stream: 'off' }).start().finish({ message: 'quota' }, 429).error.message, /限流/);
  assert.match(mock({ stream: 'off' }).start().finish(full('cut', 'length')).error.message, /截断/);
  for (const response of [frame('cut'), frame('cut', 'length'), 'data: {bad}\n\n',
    event({ error: { message: 'rate limited' } }), frame('', 'stop'), frame('cut', 'content_filter')]) {
    const s = mock().start();
    s.feed(response);
    assert.ok(s.finish().error);
  }
  const n = mock().start();
  n.request.handler({ error: { message: 'offline' } });
  assert.equal(n.results[0].error.type, 'network');
});

test('concurrent streams, multiline events, SSE without DONE and plain JSON fallback', () => {
  const { start } = mock({ include_usage: 'off' });
  const a = start(), b = start(), c = start();
  a.feed('data: {"choices":\ndata: [{"delta":{"content":"A"}}]}\n\n');
  b.feed(frame('B', 'stop').trimEnd());
  c.feed(JSON.stringify(full('C')));
  a.feed('data: [DONE]\n\n');
  assert.equal(b.finish().result.content.text, 'B');
  assert.equal(c.finish().result.content.text, 'C');
  assert.equal(a.finish().result.content.text, 'A');
});

test('Bob validation runs the configured translation and reports success or failure', () => {
  const t = mock().start({}, true);
  assert.equal(t.request.body.input.messages[0].content, 'Hello');
  t.feed(frame('你好', 'stop'));
  assert.deepEqual(t.finish(), { result: true });
  assert.equal(mock({ apiKey: '' }).start({}, true).results[0].result, false);
});

const usage = { prompt_tokens: 56, completion_tokens: 9, total_tokens: 65 };

test('the same translation request provides the final footer without changing prompts or previews', () => {
  const { start, requests } = mock();
  const t = start();
  const plain = mock({ include_usage: 'off' }).start();
  assert.deepEqual(json(t.request.body.input.messages), json(plain.request.body.messages));
  assert.deepEqual(json(t.request.body.parameters.translation_options), json(plain.request.body.translation_options));
  assert.equal(plain.request.body.stream_options, undefined);
  t.feed(frame('你') + frame('你好', 'stop') + event({ choices: [], usage }) + 'data: [DONE]\n\n', 2);
  const r = t.finish().result;
  assert.deepEqual(t.updates, ['你', '你好']);
  assert.equal(r.content.text, '你好\n\n输入 56 · 输出 9 · 合计 65 Tokens · 预估 ¥0.0001494');
  assert.deepEqual(r.toParagraphs, [r.content.text]);
  assert.deepEqual(r.raw.usage, usage);
  assert.equal(requests.length, 0);
});

test('non-streaming Markdown uses regional prices and emits no extra request', () => {
  for (const region of ['cn-beijing', 'us-east-1', 'eu-central-1', 'ap-southeast-1']) {
    const { start, requests } = mock({ region, workspace: 'llm-test', format: 'markdown', stream: 'off' });
    const t = start();
    assert.equal(t.request.body.stream_options, undefined);
    const r = t.finish({ ...full('**译文**'), usage: { prompt_tokens: 1000, completion_tokens: 1000 } }).result;
    const price = region === 'ap-southeast-1' ? '0.072145' : '0.007200';
    assert.equal(r.content.text, '**译文**\n\n---\n\n输入 1000 · 输出 1000 · 合计 2000 Tokens · 预估 ¥' + price);
    assert.equal(requests.length, 0);
  }
});

test('tokens-only, metadata-only and disabled settings keep the cost hidden', () => {
  for (const mode of ['tokens', 'raw', 'off']) {
    const t = mock({ usageProtocol: 'openai', include_usage: mode }).start();
    assert.equal(!!t.request.body.stream_options, mode !== 'off');
    t.feed(event({ choices: [{ delta: { content: '译文' }, finish_reason: 'stop' }], usage }));
    const r = t.finish().result;
    assert.equal(r.content.text, mode === 'tokens' ? '译文\n\n输入 56 · 输出 9 · 合计 65 Tokens' : '译文');
    assert.deepEqual(t.updates, ['译文']);
    if (mode === 'raw') assert.deepEqual(r.raw.usage, usage);
  }
});

test('missing or malformed metering cannot produce a fake zero fee or trigger another call', () => {
  for (const usage of [undefined, {}, { prompt_tokens: -1, completion_tokens: 2 }]) {
    const { start, requests } = mock({ stream: 'off' });
    const t = start();
    const text = t.finish({ ...full('译文'), usage }).result.content.text;
    assert.match(text, /译文\n\n本地粗估 · 输入 2 · 输出 2 · 合计 4 Tokens · 预估 ¥0.0000144/);
    assert.equal(requests.length, 0);
  }
});

test('all source modes follow Bob auto-selected and explicitly selected targets', () => {
  for (const source of ['follow', 'bob', 'auto']) {
    const { start } = mock({ source });
    assert.equal(start({ detectFrom: 'zh-Hans', detectTo: 'en' }).request.body.parameters.translation_options.target_lang, 'English');
    assert.equal(start({ detectFrom: 'ja', detectTo: 'zh-Hans' }).request.body.parameters.translation_options.target_lang, 'Chinese');
    assert.equal(start({ to: 'de', detectTo: 'en' }).request.body.parameters.translation_options.target_lang, 'German');
  }
});

test('metering accepts decimal strings and input/output aliases without losing earlier counts', () => {
  for (const data of [
    { prompt_tokens: "56", completion_tokens: "9" },
    { input_tokens: 56, output_tokens: 9 }
  ]) {
    const { start, requests } = mock();
    const t = start();
    t.feed(frame('译文', 'stop') + event({ usage: data }) +
      event({ choices: [], usage: {} }) + 'data: [DONE]\n\n', 3);
    const r = t.finish().result;
    assert.match(r.content.text, /输入 56 · 输出 9 · 合计 65 Tokens · 预估 ¥0.0001494/);
    assert.deepEqual(r.raw.usage, data);
    assert.equal(requests.length, 0);
  }
});

test('missing usage before DONE yields a labeled local estimate, never a second request', () => {
  for (const tail of ['', 'data: [DONE]\n\n',
    event({ choices: [], usage: { prompt_tokens: '', completion_tokens: null } }) + 'data: [DONE]\n\n']) {
    const { start, requests } = mock({ usageProtocol: 'openai' });
    const t = start();
    t.feed(frame('译文', 'stop') + tail);
    const result = t.finish().result;
    assert.equal(result.content.text, '译文\n\n本地粗估 · 输入 2 · 输出 2 · 合计 4 Tokens · 预估 ¥0.0000144');
    assert.equal(result.raw?.usage?.total_tokens, undefined);
    assert.equal(requests.length, 0);
  }
});

function nativeFrame(content, finish_reason, n) {
  const output = { choices: [{ message: { role: 'assistant', content }, finish_reason }] };
  const usage = n === undefined ? null : { input_tokens: 56, output_tokens: n, total_tokens: 56 + n };
  return 'id:123\nevent:result\n' + event({ output, usage });
}

test('upgraded services select native SSE with one message and all translation settings', () => {
  const cancelSignal = {};
  for (const usageProtocol of [undefined, '', 'dashscope']) {
    const t = mock({ usageProtocol, include_usage: 'on', terms: 'Hi => 你好', top_k: '4', max_tokens: '400',
      seed: '0', domains: 'IT', region: 'ap-southeast-1', workspace: 'llm-example' }).start({ cancelSignal });
    const r = t.request;
    assert.equal(r.url, 'https://llm-example.ap-southeast-1.maas.aliyuncs.com/api/v1/services/aigc/text-generation/generation');
    assert.equal(r.header['X-DashScope-SSE'], 'enable');
    assert.equal(r.header.Authorization, 'Bearer sk-test');
    assert.equal(r.cancelSignal, cancelSignal);
    assert.deepEqual(json(r.body), {
      model: 'qwen-mt-plus', input: { messages: [{ role: 'user', content: 'Hi\nBob' }] },
      parameters: { result_format: 'message', top_k: 4, max_tokens: 400, seed: 0,
        translation_options: { source_lang: 'auto', target_lang: 'Chinese', domains: 'IT',
          terms: [{ source: 'Hi', target: '你好' }] } }
    });
  }
});

test('default native stream reads final cumulative counters, stop without DONE, no duplicate output', () => {
  for (const size of [1, 9, 1024]) {
    const { start, requests } = mock();
    const t = start();
    t.feed(nativeFrame('你', 'null', 1) + nativeFrame('你好🌙', null, 4) +
      nativeFrame('你好🌙', 'stop', 9), size);
    const result = t.finish().result;
    assert.deepEqual(t.updates, ['你', '你好🌙']);
    assert.equal(result.content.text, '你好🌙\n\n输入 56 · 输出 9 · 合计 65 Tokens · 预估 ¥0.0001494');
    assert.deepEqual(result.raw.usage, { input_tokens: 56, output_tokens: 9, total_tokens: 65 });
    assert.equal(requests.length, 0);
  }
});

test('native supports flat choices and output.text, rejects missing stop, length and errors', () => {
  for (const data of [
    { ...full('正文'), usage: { input_tokens: 56, output_tokens: 9 } },
    { output: { text: '正文', finish_reason: 'stop' }, usage }
  ]) {
    const t = mock().start();
    t.feed(event(data));
    assert.match(t.finish().result.content.text, /^正文\n\n输入 56 · 输出 9/);
  }
  for (const input of [nativeFrame('还没完成', 'null', 1), nativeFrame('截断', 'length', 5),
    'event:error\n' + event({ code: 'InvalidParameter', message: 'parameter' })]) {
    const t = mock().start();
    t.feed(input);
    assert.ok(t.finish().error);
  }
});

test('post-DONE usage is accepted without allowing trailing text to replace final translation', () => {
  const t = mock({ usageProtocol: 'openai' }).start();
  t.feed(frame('正常', 'stop') + 'data: [DONE]\n\n' + frame('不能覆盖') + event({ choices: [], usage }), 4);
  assert.match(t.finish().result.content.text, /^正常\n\n输入 56 · 输出 9/);
  assert.deepEqual(t.updates, ['正常']);
});

test('fallback counts visible prompts and terms, never treats partial usage as final', () => {
  const { start, requests } = mock({ terms: 'Hi => 你好', prompt: 'Keep {text}', include_usage: 'tokens' });
  const t = start();
  t.feed(nativeFrame('进', 'null', 1) + nativeFrame('进行', 'stop'));
  const r = t.finish().result;
  assert.equal(r.content.text, '进行\n\n本地粗估 · 输入 6 · 输出 2 · 合计 8 Tokens');
  assert.equal(r.raw, undefined);
  assert.equal(requests.length, 0);
});

test('empty stop after the last metered text keeps the exact matching snapshot', () => {
  const t = mock().start();
  t.feed(nativeFrame('完整', 'null', 9) + nativeFrame('', 'stop'));
  assert.equal(t.finish().result.raw.usage.total_tokens, 65);
});
