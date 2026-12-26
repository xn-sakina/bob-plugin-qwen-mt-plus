var config = require('./config.js');
var streams = require('./stream.js');

function supportLanguages() {
  return config.supported();
}

function pluginTimeoutInterval() {
  try { return config.timeout($option); }
  catch (_) { return 120; } // 由 translate 返回具体配置错误
}

function serviceError(status, data, key) {
  const detail = (data && data.error) || data || {};
  const code = String(detail.code || detail.type || '');
  let type = 'api';
  let hint = '百炼请求失败，请核对地域和模型权限。';
  if (status === 401 || status === 403 || /InvalidApiKey|InvalidAuthentication/i.test(code)) {
    type = 'secretKey';
    hint = '请核对 API Key、地域、业务空间及模型权限。';
  } else if (status === 429 || /Throttling|RateLimit/i.test(code)) {
    hint = '已达到百炼限流或配额上限，请稍后重试并检查额度。';
  } else if (status === 400 || status === 422 || /InvalidParameter/.test(code)) {
    type = 'param';
    hint = '请检查参数、语言和输入长度，必要时分段翻译或精简术语表。';
  } else if (status >= 500) {
    type = 'network';
    hint = '百炼服务暂时不可用，请稍后重试。';
  }
  const message = [status >= 400 ? 'HTTP ' + status : '', code, hint,
    typeof detail === 'string' ? detail : detail.message
  ].filter(Boolean).join(' ').split(key).join('***').replace(/sk-[\w-]+/gi, '***').slice(0, 400);
  return { type, message };
}

function safeError(error) {
  if (error && error.type && error.message) return { type: error.type, message: error.message };
  return { type: 'unknown', message: '无法处理翻译请求，请检查插件配置或关闭流式输出后重试。' };
}

// 百炼 qwen-mt-plus 公开原价，每百万 Token 的人民币单价，依次为输入和输出。
// https://help.aliyun.com/zh/model-studio/qwen-mt-plus
const rates = {
  'cn-beijing': [1.8, 5.4],
  'ap-southeast-1': [18.055, 54.09],
  'eu-central-1': [1.8, 5.4],
  'us-east-1': [1.8, 5.4]
};

function tokenCount(value) {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function counts(usage) {
  const u = usage || {};
  const input = tokenCount(u.prompt_tokens == null ? u.input_tokens : u.prompt_tokens);
  const output = tokenCount(u.completion_tokens == null ? u.output_tokens : u.completion_tokens);
  const total = tokenCount(u.total_tokens);
  // 完整分项优先，其次是总数，避免后续空对象覆盖有效统计。
  const rank = input !== undefined && output !== undefined ? 2 : total !== undefined ? 1 : 0;
  return { input, output, total, rank };
}

// 仅在没有可用计数时估算可见文本。服务端隐藏的翻译模板无法在本地复原。
function roughTokens(text) {
  let count = 0;
  const pieces = text.match(/[A-Za-z]+|\d+|[^\s]/gu) || [];
  for (const part of pieces) {
    count += /^[A-Za-z]/.test(part) ? Math.ceil(part.length / 5) :
      /^\d/.test(part) ? Math.ceil(part.length / 3) : 1;
  }
  return count;
}

function roughInput(body) {
  const options = (body.parameters || body).translation_options;
  const texts = [(body.input || body).messages[0].content, options.domains || ''];
  for (const pair of (options.terms || []).concat(options.tm_list || [])) {
    texts.push(pair.source, pair.target);
  }
  return roughTokens(texts.join('\n'));
}

function usageFooter(cfg, usage, text) {
  if (cfg.usageMode !== 'on' && cfg.usageMode !== 'tokens') return '';
  const { input, output, total, rank } = counts(usage);
  const parts = [];
  if (rank === 1) {
    parts.push('合计 ' + total + ' Tokens');
    if (cfg.usageMode === 'on') parts.push('缺少分项，无法估价');
  } else {
    const inCount = rank === 2 ? input : roughInput(cfg.body);
    const outCount = rank === 2 ? output : roughTokens(text);
    if (rank === 0) parts.push('本地粗估');
    parts.push('输入 ' + inCount, '输出 ' + outCount, '合计 ' + (inCount + outCount) + ' Tokens');
    if (cfg.usageMode === 'on' && rates[cfg.region]) {
      const [inRate, outRate] = rates[cfg.region];
      const cost = (inCount * inRate + outCount * outRate) / 1000000;
      parts.push('预估 ¥' + cost.toFixed(7).replace(/0$/, ''));
    }
  }
  const separator = cfg.format === 'markdown' ? '\n\n---\n\n' : '\n\n';
  return separator + parts.join(' · ');
}

function run(query, complete) {
  let closed = false;
  function finish(payload) {
    if (closed) return;
    closed = true;
    complete(payload);
  }
  try {
    const cfg = config.build(query, $option);
    let text = '';
    let usage;
    let stopped = false;
    let done = false;
    let failed;
    let providerError;
    function result(final = false) {
      // 仅在完成时追加一次。保持原文、提示词及所有流式预览不变。
      const display = final ? text + usageFooter(cfg, usage, text) : text;
      const value = {
        from: cfg.from, to: cfg.to,
        content: { format: cfg.format, text: display },
        toParagraphs: [display]
      };
      if (final && usage) value.raw = { usage };
      return { result: value };
    }

    function accept(data, afterDone) {
      const output = data && (data.output || data);
      if (!afterDone && data && (data.error || (data.code && !data.output && !data.choices))) {
        providerError = data;
        throw serviceError(0, data, cfg.key);
      }
      // DashScope 的计数是累计值，取最后的完整分项，不逐帧相加。
      const stats = data && (data.usage || output.usage);
      const choice = output && output.choices && output.choices[0];
      const reason = choice ? choice.finish_reason : output && output.finish_reason;
      const next = choice ? (choice.delta || choice.message || {}).content : output && output.text;
      const changed = !afterDone && typeof next === 'string' && next && next !== text;
      // 只保留与当前全文匹配的用量。stop 帧可能不重复最后一次计数。
      if (changed) usage = undefined;
      if (stats != null && counts(stats).rank >= counts(usage).rank) {
        usage = stats;
      }
      if (afterDone) return;
      if (!choice && typeof next !== 'string') {
        if (stats != null) return;
        throw { type: 'api', message: '百炼响应缺少译文数据。' };
      }
      if (reason === 'length') {
        throw { type: 'api', message: '译文已被截断，请调大最大输出或分段翻译。' };
      }
      if (reason && reason !== 'stop' && reason !== 'null') {
        throw { type: 'api', message: '百炼未正常完成翻译，请检查原文或稍后重试。' };
      }
      if (reason === 'stop' || !cfg.stream) stopped = true;
      // qwen-mt-plus 返回累计全文，可能修订前文，末帧也可能为空或重复。
      if (changed) {
        text = next;
        if (cfg.stream && query.onStream) query.onStream(result());
      }
    }

    const parser = cfg.stream ? streams.create(accept) : null;
    const request = {
      method: 'POST', url: cfg.url, body: cfg.body, timeout: cfg.timeout,
      header: {
        Authorization: 'Bearer ' + cfg.key,
        'Content-Type': 'application/json',
        Accept: parser ? 'text/event-stream' : 'application/json'
      },
      handler(resp) {
        if (closed) return;
        try {
          const status = resp && resp.response && resp.response.statusCode;
          if ((!resp || resp.error) && !(status >= 400)) {
            throw { type: 'network', message: '无法连接百炼或请求已中断，请检查网络、业务空间 ID 和超时设置。' };
          }
          if (!failed) {
            try {
              if (parser) done = parser.end();
              else accept(typeof resp.data === 'string' ? streams.parseJSON(resp.data) : resp.data);
            } catch (e) { failed = safeError(e); }
          }
          if (status >= 400) throw serviceError(status, providerError || resp.data, cfg.key);
          if (failed) throw failed;
          if (parser && !stopped && !done) {
            throw { type: 'network', message: '流式连接提前结束，译文可能不完整。请重试或关闭流式输出。' };
          }
          if (!text.trim()) throw { type: 'api', message: '百炼未返回有效译文。' };
          finish(result(true));
        } catch (e) { finish({ error: safeError(e) }); }
      }
    };
    if (cfg.native) request.header['X-DashScope-SSE'] = 'enable';
    if (query.cancelSignal) request.cancelSignal = query.cancelSignal;
    if (parser) {
      request.streamHandler = function (chunk) {
        if (closed || failed) return;
        try { parser.push(chunk); }
        catch (e) { failed = safeError(e); }
      };
      $http.streamRequest(request);
    } else {
      $http.request(request);
    }
  } catch (e) { finish({ error: safeError(e) }); }
}

function translate(query, completion) {
  run(query, payload => {
    if (query.onCompletion) query.onCompletion(payload);
    else completion(payload);
  });
}

function pluginValidate(completion) {
  run({ text: 'Hello', from: 'en', to: 'zh-Hans', detectFrom: 'en', detectTo: 'zh-Hans' },
    payload => completion(payload.error ? { result: false, error: payload.error } : { result: true }));
}

if (typeof exports !== 'undefined') {
  exports.supportLanguages = supportLanguages;
  exports.translate = translate;
  exports.pluginValidate = pluginValidate;
  exports.pluginTimeoutInterval = pluginTimeoutInterval;
}
