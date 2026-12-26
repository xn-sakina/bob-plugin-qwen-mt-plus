# Bob 与百炼接口调研

## 社区源码

以下为编码前阅读的项目。星数来自调研时的 GitHub API 快照，项目会持续更新。只参考了实现方式，插件没有引入这些项目的运行时代码。

| 插件 | Stars | 核对内容 |
| --- | ---: | --- |
| [OpenAI Translator](https://github.com/nextai-translator/bob-plugin-openai-translator/tree/main/src) | 5,655 | `main.ts`、`transport.ts`、`translate.ts`、`result.ts`。检查流事件解码、跨包 UTF-8、取消信号、验证入口和不同版本的译文结构。 |
| [AKL DeepL Free](https://github.com/akl7777777/bob-plugin-akl-deepl-free-translate/blob/main/src/main.js) | 627 | 语言列表与翻译入口共用映射，简繁中文需按供应商约定处理。 |
| [DeepL Translate](https://github.com/geekdada/bob-plugin-deepl-translate/blob/master/src/main.ts) | 205 | 检查目标语言、可选参数、供应商错误和结果回调。 |
| [Gemini Translate](https://github.com/BrianShenCC/bob-plugin-gemini-translate/blob/main/src/request.js) | 84 | 检查普通请求与流式请求如何切换。网络分块可能跨事件，必须缓存未完成的内容。 |
| [OpenL Translate](https://github.com/AgaveTech/bob-plugin-openl-translate/tree/master/src) | 79 | 核对多文件加载、选项菜单、双向语言转换及服务端异常。 |

## Bob 接口

- 依据 [info.json 定义](https://bobtranslate.com/plugin/quickstart/info)配置安全密钥框、菜单、带占位符的多行文本框。使用 [内置千问图标 130](https://bobtranslate.com/plugin/addition/icon)，最低 Bob 1.14。
- 使用 [翻译接口](https://bobtranslate.com/plugin/quickstart/translate) 的 `supportLanguages`、`translate`、`pluginValidate` 和 `pluginTimeoutInterval`。对照 [Bob 语言表](https://bobtranslate.com/plugin/addition/language) 和 [百炼语言表](https://help.aliyun.com/zh/model-studio/machine-translation)建立映射。
- [Bob HTTP 文档](https://bobtranslate.com/plugin/api/http)说明流式数据由 `streamHandler` 下发，`handler` 负责请求结束。按 [Bob 1.21 兼容规则](https://bobtranslate.com/blog/2026-09-21-markdown-plugin)同时返回 `content` 和单元素 `toParagraphs`。流式和最终回调均传完整文本。
- [官方打包规范](https://bobtranslate.com/plugin/quickstart/pack)要求 ZIP 根目录直接包含入口与配置。使用 [官方安装方式](https://bobtranslate.com/guide/advance/plugin)双击导入，再添加翻译服务。

## 百炼 Qwen-MT-Plus

1. [模型信息](https://help.aliyun.com/zh/model-studio/qwen-mt-plus)列出北京、新加坡、弗吉尼亚、法兰克福。按 [地域](https://help.aliyun.com/zh/model-studio/regions)和 [Base URL](https://help.aliyun.com/zh/model-studio/base-url)选择对应的公共或业务空间域名，使用 Bearer 鉴权。只向内置的阿里云域名发送，不自动切换地域或重试。
2. [翻译指南](https://help.aliyun.com/zh/model-studio/machine-translation)和 [API 参考](https://help.aliyun.com/zh/model-studio/qwen-mt-api)同时提供 DashScope 原生协议与 OpenAI 兼容协议。v1.2.0 在开启流式和用量时默认用原生接口，其他情形使用兼容接口。每次只传一条 `user` 消息，不发送系统消息或对话历史。兼容接口 `/compatible-mode/v1/chat/completions` 的 `translation_options`、`top_k`、`repetition_penalty` 都在顶层。`extra_body` 是 Python SDK 的传参方式。
3. `translation_options` 使用英文语种全名，源语种可为 `auto`，目标语种必须具体。专业翻译可附 `terms`、`tm_list`、`domains`。可选自定义提示词与原文组成同一条消息，结构化参数优先。
4. [DashScope 原生 HTTP](https://help.aliyun.com/zh/model-studio/qwen-mt-api) 使用 `/api/v1/services/aigc/text-generation/generation` 和 `X-DashScope-SSE: enable`，将原文放入 `input.messages`，把翻译和采样参数放入 `parameters`。读取 `output.choices[0].message.content`，同时兼容顶层 `choices` 和 `output.text`。输入、输出计数读取 `usage.input_tokens` 与 `usage.output_tokens`。只保留与最终文本对应的计数，避免把每一帧的累计值再次相加。原生接口可用 `finish_reason: stop` 结束，无需等待 `[DONE]`。
5. 兼容接口的普通响应读取 `choices[0].message.content`。流式响应按 SSE 事件读取 `choices[0].delta.content`。Plus 返回截至当前的**累计全文**，因此每次替换，允许修订前文。忽略空文本和重复帧，处理仅含用量的空 `choices`，以 `stop` 或 `[DONE]` 判断完成，遇到 `length` 明确提示截断。
6. 每次请求拥有独立的解码器和结果状态。Bob 无法直接解码某个分块时，利用 `rawData` 保存未完的 UTF-8 字节。流式请求也可能收到普通 JSON 错误，统一检查 HTTP 状态及百炼错误对象。不会将请求头、原文或整段服务响应写入日志。
