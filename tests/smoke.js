// Run with macOS jsc in the extracted plugin root. No network access.
function require(name) {
  const mod = { exports: {} };
  Function('module', 'exports', readFile(name))(mod, mod.exports);
  return mod.exports;
}

const meta = JSON.parse(readFile('info.json'));
var $option = {};
for (const option of meta.options) $option[option.identifier] = option.defaultValue || '';
$option.apiKey = 'sk-placeholder';
check($option.include_usage === 'on', 'usage enabled by default');

var pending;
var $http = { streamRequest: function (request) { pending = request; } };
load('main.js');

function check(condition, message) {
  if (!condition) throw Error(message);
}

function replay(events, expected, tokens, native = false) {
  $option.usageProtocol = native ? 'dashscope' : 'openai';
  const frames = [], finals = [];
  translate({
    text: '早上好', from: 'zh-Hans', to: 'en', detectFrom: 'zh-Hans', detectTo: 'en',
    onStream: data => frames.push(data.result.content.text),
    onCompletion: data => finals.push(data)
  });
  const params = native ? pending.body.parameters : pending.body;
  check(params.translation_options.source_lang === 'Chinese', 'source language');
  check(native ? pending.header['X-DashScope-SSE'] === 'enable' : pending.body.stream_options.include_usage, 'protocol');
  const wire = events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') +
    (native ? '' : 'data: [DONE]\n\n');
  for (let i = 0; i < wire.length; i += 37) pending.streamHandler({ text: wire.slice(i, i + 37) });
  pending.handler({ response: { statusCode: 200 } });
  check(finals.length === 1, 'completion count');
  const display = finals[0].result.content.text;
  check(display.startsWith(expected + '\n\n输入 '), 'translation');
  check(display.includes('合计 ' + tokens + ' Tokens · 预估 ¥'), 'usage and cost');
  print(display.slice(expected.length + 2));
  check(frames[frames.length - 1] === expected, 'stream');
  check(finals[0].result.raw.usage.total_tokens === tokens, 'usage');
  print('JavaScriptCore OK: ' + events.length + ' events, ' + frames.length + ' previews, one completion');
}

replay([
  { choices: [{ delta: { content: 'Good' } }] },
  { choices: [{ delta: { content: 'Good morning.' }, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }
], 'Good morning.', 10);

replay([
  { output: { choices: [{ message: { content: 'Good' }, finish_reason: 'null' }] },
    usage: { input_tokens: 7, output_tokens: 1, total_tokens: 8 } },
  { output: { choices: [{ message: { content: 'Good morning.' }, finish_reason: 'stop' }] },
    usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } }
], 'Good morning.', 10, true);

if (typeof arguments !== "undefined" && arguments.length) {
  const events = JSON.parse(readFile(arguments[0]));
  const last = events.filter(event => event.choices.length).pop().choices[0];
  replay(events, last.delta.content, events[events.length - 1].usage.total_tokens);
}
if (typeof arguments !== "undefined" && arguments.length > 1) {
  let outcome;
  pluginValidate(result => { outcome = result; });
  pending.streamHandler({ text: readFile(arguments[1]) });
  pending.handler({ response: { statusCode: 401 } });
  check(outcome.result === false && outcome.error.type === 'secretKey', 'HTTP 401');
  print('JavaScriptCore OK: HTTP 401 mapped to secretKey');
}
if (typeof arguments !== "undefined" && arguments.length > 2) {
  const native = JSON.parse(readFile(arguments[2]));
  replay([native], native.choices[0].message.content, native.usage.total_tokens, true);
}
