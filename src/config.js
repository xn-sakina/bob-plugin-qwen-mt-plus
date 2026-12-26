const languages = require('./languages.js');

const gateways = {
  'cn-beijing': 'dashscope.aliyuncs.com',
  'ap-southeast-1': 'dashscope-intl.aliyuncs.com',
  'us-east-1': 'dashscope-us.aliyuncs.com',
  'eu-central-1': null
};

function invalid(message, type = 'param') {
  throw { type, message };
}

function endpoint(options) {
  const region = options.region || 'cn-beijing';
  if (!Object.prototype.hasOwnProperty.call(gateways, region)) invalid('请选择百炼地域。');
  const id = (options.workspace || '').trim();
  if (id && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(id)) {
    invalid('请填写业务空间 ID（例如 llm-xxx），无需填写网址。');
  }
  const host = id ? id + '.' + region + '.maas.aliyuncs.com' : gateways[region];
  if (!host) invalid('德国地域需要填写业务空间 ID。');
  return 'https://' + host;
}

function pairs(value, label) {
  const text = value.trim();
  let list;
  if (text[0] === '[' || text[0] === '{') {
    try { list = JSON.parse(text); }
    catch (_) { invalid(label + '的 JSON 格式有误，请检查引号和逗号。'); }
    if (!Array.isArray(list)) invalid(label + '需要 JSON 数组。');
  } else {
    list = text.split(/\r\n?|\n/).filter(line => line.trim()).map(line => {
      const i = line.indexOf('=>');
      return i < 0 ? null : { source: line.slice(0, i).trim(), target: line.slice(i + 2).trim() };
    });
  }
  return list.map((pair, i) => {
    if (!pair || typeof pair.source !== 'string' || !pair.source.trim() ||
        typeof pair.target !== 'string' || !pair.target.trim()) {
      invalid(label + '第 ' + (i + 1) + ' 项有误，请填写「原文 => 译文」或含 source 和 target 的对象。');
    }
    return { source: pair.source, target: pair.target };
  });
}

const rules = {
  max_tokens: [n => Number.isInteger(n) && n >= 1 && n <= 8192, '1 到 8192 的整数'],
  seed: [n => Number.isInteger(n) && n >= 0 && n <= 2147483647, '0 到 2147483647 的整数'],
  temperature: [n => n >= 0 && n < 2, '大于等于 0 且小于 2 的数'],
  top_p: [n => n > 0 && n <= 1, '大于 0 且不超过 1 的数'],
  top_k: [n => Number.isSafeInteger(n) && n >= 0, '非负整数'],
  repetition_penalty: [n => n > 0, '正数'],
  timeout: [n => Number.isInteger(n) && n >= 30 && n <= 300, '30 到 300 的整数']
};

function numeric(options, name) {
  const raw = String(options[name] == null ? '' : options[name]).trim();
  if (!raw) return undefined;
  const n = Number(raw);
  const [valid, description] = rules[name];
  if (!/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) || !Number.isFinite(n) || !valid(n)) {
    invalid(name + ' 需要填写' + description + '。');
  }
  return n;
}

function language(code) {
  if (!Object.prototype.hasOwnProperty.call(languages, code)) {
    invalid('Qwen-MT-Plus 不支持该语种，请更改翻译方向。', 'unsupportedLanguage');
  }
  return languages[code];
}

function build(query, options) {
  const key = (options.apiKey || '').trim();
  if (!key || /\s/.test(key)) invalid('请填写一个有效的百炼 API Key。', 'secretKey');
  const origin = endpoint(options);
  if (!query.text || !query.text.trim()) invalid('待翻译的文本为空。');

  let from = query.from || query.detectFrom || 'auto';
  if (options.source === 'bob') from = query.detectFrom;
  if (options.source === 'auto') from = 'auto';
  const to = query.to && query.to !== 'auto' ? query.to : query.detectTo;
  if (!to || to === 'auto') invalid('请在 Bob 选择明确的目标语言。', 'unsupportedLanguage');
  const translation = { source_lang: language(from), target_lang: language(to) };
  for (const [name, title] of [['terms', '术语表'], ['tm_list', '翻译记忆']]) {
    if ((options[name] || '').trim()) {
      const list = pairs(options[name], title);
      if (list.length) translation[name] = list;
    }
  }
  const domains = (options.domains || '').trim();
  if (domains) translation.domains = domains;

  let content = query.text;
  const prompt = (options.prompt || '').trim();
  if (prompt) {
    const template = prompt.includes('{text}') ? prompt : prompt + '\n\n{text}';
    content = template.replace(/\{(text|source_lang|target_lang)\}/g,
      (_, token) => token === 'text' ? query.text : translation[token]);
  }

  const model = 'qwen-mt-plus';
  const messages = [{ role: 'user', content }];
  const params = { translation_options: translation };
  for (const name of Object.keys(rules)) {
    if (name === 'timeout') continue;
    const value = numeric(options, name);
    if (value !== undefined) params[name] = value;
  }
  // 沿用 1.0 的 on 值，已开启流式用量的服务升级后直接显示费用。
  const usageMode = options.include_usage || 'on';
  const stream = options.stream !== 'off';
  const native = stream && usageMode !== 'off' && options.usageProtocol !== 'openai';
  // 发送前选定一种协议。原生 HTTP 通过请求头启用 SSE，不传 SDK 的 stream 参数。
  const url = origin + (native ? '/api/v1/services/aigc/text-generation/generation'
                               : '/compatible-mode/v1/chat/completions');
  const body = native
    ? { model, input: { messages }, parameters: { ...params, result_format: 'message' } }
    : { model, messages, ...params, stream };
  if (!native && stream && usageMode !== 'off') body.stream_options = { include_usage: true };
  return {
    native, stream, usageMode, region: options.region || 'cn-beijing',
    from: from === 'auto' ? query.detectFrom : from, to,
    format: options.format === 'markdown' ? 'markdown' : 'plain',
    key, url, body, timeout: numeric(options, 'timeout') || 120
  };
}

exports.build = build;
exports.supported = () => Object.keys(languages);
exports.timeout = options => numeric(options, 'timeout') || 120;
