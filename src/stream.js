// Bob 的网络分块与 UTF-8 字符、SSE 事件的边界均无关。
// 只在 Bob 无法直接解码时使用字节路径，最多保留一个字符的未完成部分。
function decoder() {
  let tail = [];
  return {
    read(chunk) {
      if (!tail.length && chunk.text && !chunk.text.includes('\uFFFD')) return chunk.text;
      if (!chunk.rawData) {
        if (!tail.length && typeof chunk.text === 'string') return chunk.text;
        throw { type: 'api', message: '流式数据缺少原始字节。' };
      }
      const bytes = tail.concat(chunk.rawData.toByteArray());
      if (!bytes.length) return '';
      let start = bytes.length - 1;
      while (start > 0 && (bytes[start] & 0xc0) === 0x80) start--;
      const head = bytes[start];
      const width = head < 128 ? 1 : head < 0xe0 ? 2 : head < 0xf0 ? 3 : 4;
      const end = start + width > bytes.length ? start : bytes.length;
      tail = bytes.slice(end);
      if (!end) return '';
      const text = $data.fromByteArray(bytes.slice(0, end)).toUTF8();
      if (typeof text !== 'string') throw { type: 'api', message: '无法解码百炼返回的 UTF-8 数据。' };
      return text;
    },
    check() {
      if (tail.length) throw { type: 'network', message: '连接中断，末尾字符不完整。' };
    }
  };
}

function parseJSON(s) {
  try { return JSON.parse(s); }
  catch (_) { throw { type: 'api', message: '无法解析百炼响应，请检查地域和网络，或关闭流式输出后重试。' }; }
}

function create(accept) {
  const utf8 = decoder();
  let buffer = '';
  let fields = [];
  let json = false;
  let started = false;
  let done = false;

  function dispatch() {
    const payload = fields.join('\n').trim();
    fields = [];
    if (!payload) return;
    if (payload === '[DONE]') done = true;
    else if (done) {
      // 只接收连接关闭前迟到的统计，绝不允许尾帧覆盖已结束的译文。
      let event;
      try { event = JSON.parse(payload); } catch (_) { return; }
      if (event && (event.usage || (event.output && event.output.usage))) accept(event, true);
    }
    else accept(parseJSON(payload));
  }

  function feed(text, final) {
    buffer += text;
    if (!started) {
      buffer = buffer.trimStart();
      if (!buffer) return;
      started = true;
      // 即使请求 SSE，错误响应也经常是普通 JSON。
      json = buffer[0] === '{';
    }
    if (!json) {
      let pos = 0;
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch !== '\n' && ch !== '\r') continue;
        if (!final && ch === '\r' && i + 1 === buffer.length) break;
        const line = buffer.slice(pos, i);
        if (ch === '\r' && buffer[i + 1] === '\n') i++;
        pos = i + 1;
        if (!line) dispatch();
        else if (line.startsWith('data:')) fields.push(line.slice(5).replace(/^ /, ''));
      }
      buffer = buffer.slice(pos);
    }
    if (buffer.length > 1048576 || fields.length > 16384) {
      throw { type: 'api', message: '百炼响应异常，单个数据块过长。' };
    }
  }

  return {
    push(chunk) { feed(utf8.read(chunk), false); },
    end() {
      utf8.check();
      if (json) accept(parseJSON(buffer));
      else {
        feed('\n\n', true);
        dispatch();
      }
      return done;
    }
  };
}

exports.create = create;
exports.parseJSON = parseJSON;
