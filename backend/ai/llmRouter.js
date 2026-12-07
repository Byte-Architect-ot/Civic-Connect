const axios = require('axios');
const { GoogleGenAI } = require('@google/genai');

/**
 * Unified Free LLM & Embedding Router for NagrikSetu.
 * Supports:
 *  1. Google Gemini Free Tier (@google/genai) — gemini-3.5-flash-lite / gemini-3.8-flash + gemini-embedding-001
 *  2. Local Ollama (http://localhost:11434)   — qwen3.5:9b / llama3.3 + nomic-embed-text
 *  3. Free OpenAI-compatible Groq fallback    — llama-3.1-8b-instant / llama-3.3-70b-versatile (when GROQ_API_KEY is set)
 */

const DEFAULTS = {
  provider: (process.env.LLM_PROVIDER || 'auto').toLowerCase(),
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  geminiVisionModel: process.env.GEMINI_VISION_MODEL || process.env.GEMINI_MODEL || 'gemini-3.8-flash',
  geminiEmbedModel: process.env.GEMINI_EMBED_MODEL || 'gemini-embedding-001',
  ollamaBaseUrl: (process.env.OLLAMA_BASE_URL || 'http://localhost:11434').replace(/\/$/, ''),
  ollamaModel: process.env.OLLAMA_MODEL || 'qwen3.5:9b',
  ollamaEmbedModel: process.env.OLLAMA_EMBED_MODEL || 'nomic-embed-text',
  groqBaseUrl: (process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, ''),
  groqModel: process.env.GROQ_MODEL || 'qwen/qwen3.8-27b',
  hfEmbedUrl:
    process.env.HF_API_URL ||
    'https://router.huggingface.co/hf-inference/models/sentence-transformers/all-MiniLM-L6-v2/pipeline/feature-extraction',
  temperature: parseFloat(process.env.LLM_TEMPERATURE || '0.3'),
  topP: parseFloat(process.env.LLM_TOP_P || '0.9'),
  maxTokens: parseInt(process.env.LLM_MAX_TOKENS || '1024', 10),
  maxRetries: parseInt(process.env.LLM_MAX_RETRIES || '4', 10),
  baseRetryDelayMs: parseInt(process.env.LLM_RETRY_DELAY_MS || '1500', 10),
};

let geminiClient = null;
function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY || DEFAULTS.geminiApiKey;
  if (!apiKey) return null;
  if (!geminiClient) {
    geminiClient = new GoogleGenAI({ apiKey });
  }
  return geminiClient;
}

function hasGeminiKey() {
  const k = process.env.GEMINI_API_KEY || DEFAULTS.geminiApiKey;
  return Boolean(k && !k.includes('MY_GEMINI_API_KEY'));
}

function hasGroqKey() {
  return Boolean(process.env.GROQ_API_KEY);
}

let ollamaProbeCache = { checkedAt: 0, reachable: false };
async function isOllamaReachable(force = false) {
  const now = Date.now();
  if (!force && now - ollamaProbeCache.checkedAt < 10000) {
    return ollamaProbeCache.reachable;
  }
  try {
    const ollamaUrl = (process.env.OLLAMA_BASE_URL || DEFAULTS.ollamaBaseUrl).replace(/\/$/, '');
    const res = await axios.get(`${ollamaUrl}/api/tags`, { timeout: 1200 });
    ollamaProbeCache = { checkedAt: now, reachable: res.status === 200 };
  } catch {
    ollamaProbeCache = { checkedAt: now, reachable: false };
  }
  return ollamaProbeCache.reachable;
}

function resolveProvider(preferred) {
  const choice = (preferred || process.env.LLM_PROVIDER || DEFAULTS.provider).toLowerCase();
  if (choice === 'gemini') {
    if (!hasGeminiKey()) throw new Error('LLM_PROVIDER=gemini selected, but GEMINI_API_KEY is not set.');
    return 'gemini';
  }
  if (choice === 'ollama') {
    return 'ollama';
  }
  if (choice === 'groq') {
    if (!hasGroqKey()) throw new Error('LLM_PROVIDER=groq selected, but GROQ_API_KEY is not set.');
    return 'groq';
  }
  // auto: Gemini -> Ollama (when reachable or no Groq key) -> Groq
  if (hasGeminiKey()) return 'gemini';
  if (ollamaProbeCache.reachable) return 'ollama';
  if (hasGroqKey()) return 'groq';
  return 'ollama';
}

async function resolveProviderAsync(preferred) {
  const choice = (preferred || process.env.LLM_PROVIDER || DEFAULTS.provider).toLowerCase();
  if (choice && choice !== 'auto') {
    return resolveProvider(choice);
  }
  if (hasGeminiKey()) return 'gemini';
  if (await isOllamaReachable()) return 'ollama';
  if (hasGroqKey()) return 'groq';
  return 'ollama';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitOrTransient(err) {
  const status = err?.status || err?.statusCode || err?.response?.status;
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 429 ||
    status === 503 ||
    status === 502 ||
    msg.includes('429') ||
    msg.includes('rate limit') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout')
  );
}

/**
 * Execute an async operation with exponential backoff retries (for 429 / transient errors).
 */
async function withRetry(fn, { maxRetries = DEFAULTS.maxRetries, baseDelayMs = DEFAULTS.baseRetryDelayMs } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt === maxRetries || !isRateLimitOrTransient(err)) {
        throw err;
      }
      const retryAfterSec = parseFloat(err?.response?.headers?.['retry-after'] || '0');
      const jitter = Math.floor(Math.random() * 250);
      const backoff = baseDelayMs * Math.pow(2, attempt) + jitter;
      const delay = retryAfterSec > 0 ? Math.min(Math.ceil(retryAfterSec * 1000) + 250, 25000) : backoff;
      console.warn(`[llmRouter] Transient error (${err.message}). Retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})...`);
      await sleep(delay);
    }
  }
  throw lastError;
}

function toGeminiPayload(messages = [], images = []) {
  const systemParts = [];
  const contents = [];

  for (const msg of messages) {
    if (!msg) continue;
    if (msg.role === 'system') {
      if (msg.content) systemParts.push(String(msg.content));
      continue;
    }
    const role = msg.role === 'assistant' ? 'model' : 'user';
    const parts = [];
    if (msg.content) {
      parts.push({ text: String(msg.content) });
    }
    if (Array.isArray(msg.images)) {
      for (const img of msg.images) {
        if (img?.dataBase64 && img?.mimeType) {
          parts.push({ inlineData: { data: img.dataBase64, mimeType: img.mimeType } });
        }
      }
    }
    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  }

  if (Array.isArray(images) && images.length > 0) {
    const imageParts = images
      .filter((img) => img?.dataBase64 && img?.mimeType)
      .map((img) => ({ inlineData: { data: img.dataBase64, mimeType: img.mimeType } }));
    if (imageParts.length > 0) {
      const last = contents[contents.length - 1];
      if (last && last.role === 'user') {
        last.parts.push(...imageParts);
      } else {
        contents.push({ role: 'user', parts: imageParts });
      }
    }
  }

  return {
    systemInstruction: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    contents: contents.length > 0 ? contents : [{ role: 'user', parts: [{ text: '' }] }],
  };
}

function toOllamaMessages(messages = [], images = []) {
  const formatted = messages.map((msg) => {
    const out = {
      role: msg.role === 'tool' ? 'tool' : msg.role,
      content: String(msg.content || ''),
    };
    if (Array.isArray(msg.images) && msg.images.length > 0) {
      out.images = msg.images.map((i) => i.dataBase64).filter(Boolean);
    }
    return out;
  });

  if (Array.isArray(images) && images.length > 0) {
    const b64s = images.map((i) => i.dataBase64).filter(Boolean);
    if (b64s.length > 0) {
      const lastUser = [...formatted].reverse().find((m) => m.role === 'user');
      if (lastUser) {
        lastUser.images = [...(lastUser.images || []), ...b64s];
      } else {
        formatted.push({ role: 'user', content: 'Analyze this image.', images: b64s });
      }
    }
  }
  return formatted;
}

function toOpenAIMessages(messages = [], images = [], jsonSchema = null) {
  const formatted = messages.map((msg) => {
    const role = msg.role === 'tool' ? 'user' : msg.role;
    return {
      role,
      content: String(msg.content || ''),
    };
  });

  if (Array.isArray(images) && images.length > 0) {
    const contentParts = [{ type: 'text', text: formatted[formatted.length - 1]?.content || 'Analyze this image.' }];
    for (const img of images) {
      if (img?.dataBase64 && img?.mimeType) {
        contentParts.push({
          type: 'image_url',
          image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` },
        });
      }
    }
    if (formatted.length > 0 && formatted[formatted.length - 1].role === 'user') {
      formatted[formatted.length - 1].content = contentParts;
    } else {
      formatted.push({ role: 'user', content: contentParts });
    }
  }

  if (jsonSchema) {
    const schemaInstruction = `\nRespond ONLY with a valid JSON object strictly matching this JSON Schema:\n${JSON.stringify(jsonSchema)}`;
    if (formatted[0]?.role === 'system') {
      formatted[0].content = `${formatted[0].content}${schemaInstruction}`;
    } else {
      formatted.unshift({ role: 'system', content: schemaInstruction });
    }
  }

  return formatted;
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

/**
 * Non-streaming text or structured JSON generation.
 */
async function generateText(options = {}) {
  const {
    messages = [],
    prompt,
    systemPrompt,
    images = [],
    provider: preferredProvider,
    model: preferredModel,
    temperature = DEFAULTS.temperature,
    topP = DEFAULTS.topP,
    maxTokens = DEFAULTS.maxTokens,
    jsonSchema = null,
    useVisionModel = false,
  } = options;

  const provider = await resolveProviderAsync(preferredProvider);
  const fullMessages = [...messages];
  if (systemPrompt) {
    fullMessages.unshift({ role: 'system', content: systemPrompt });
  }
  if (prompt) {
    fullMessages.push({ role: 'user', content: prompt });
  }

  const startMs = Date.now();

  if (provider === 'gemini') {
    const ai = getGeminiClient();
    const model =
      preferredModel ||
      (useVisionModel || images.length > 0 ? DEFAULTS.geminiVisionModel : DEFAULTS.geminiModel);

    const { systemInstruction, contents } = toGeminiPayload(fullMessages, images);
    const config = {
      temperature,
      topP,
      maxOutputTokens: maxTokens,
    };
    if (systemInstruction) config.systemInstruction = systemInstruction;
    if (jsonSchema) {
      config.responseMimeType = 'application/json';
      config.responseJsonSchema = jsonSchema;
    }

    const response = await withRetry(() =>
      ai.models.generateContent({
        model,
        contents,
        config,
      })
    );

    const latencyMs = Date.now() - startMs;
    const text = response?.text || '';
    const usageMeta = response?.usageMetadata || {};
    const inputTokens = usageMeta.promptTokenCount ?? estimateTokens(JSON.stringify(fullMessages));
    const outputTokens = usageMeta.candidatesTokenCount ?? estimateTokens(text);

    return {
      text,
      provider: 'gemini',
      model,
      latencyMs,
      inputTokens,
      outputTokens,
      totalTokens: usageMeta.totalTokenCount ?? inputTokens + outputTokens,
    };
  }

  if (provider === 'groq') {
    const model =
      preferredModel ||
      (images.length > 0 ? 'meta-llama/llama-4-scout-17b-16e-instruct' : process.env.GROQ_MODEL || DEFAULTS.groqModel);
    const openAiMessages = toOpenAIMessages(fullMessages, images, jsonSchema);
    const payload = {
      model,
      messages: openAiMessages,
      temperature,
      top_p: topP,
      max_tokens: maxTokens,
      stream: false,
    };
    if (jsonSchema) {
      payload.response_format = { type: 'json_object' };
    }

    const res = await withRetry(() =>
      axios.post(`${DEFAULTS.groqBaseUrl}/chat/completions`, payload, {
        headers: {
          Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
          'Content-Type': 'application/json',
        },
        timeout: 60000,
      })
    );

    const latencyMs = Date.now() - startMs;
    const data = res.data || {};
    const text = data.choices?.[0]?.message?.content || '';
    const inputTokens = data.usage?.prompt_tokens ?? estimateTokens(JSON.stringify(openAiMessages));
    const outputTokens = data.usage?.completion_tokens ?? estimateTokens(text);

    return {
      text,
      provider: 'groq',
      model,
      latencyMs,
      inputTokens,
      outputTokens,
      totalTokens: data.usage?.total_tokens ?? inputTokens + outputTokens,
    };
  }

  // Local Ollama (/api/chat)
  const model = preferredModel || DEFAULTS.ollamaModel;
  const ollamaUrl = (process.env.OLLAMA_BASE_URL || DEFAULTS.ollamaBaseUrl).replace(/\/$/, '');
  const ollamaMessages = toOllamaMessages(fullMessages, images);

  const payload = {
    model,
    messages: ollamaMessages,
    stream: false,
    options: {
      temperature,
      top_p: topP,
      num_predict: maxTokens,
    },
  };
  if (jsonSchema) {
    payload.format = jsonSchema;
  }

  const res = await withRetry(() =>
    axios.post(`${ollamaUrl}/api/chat`, payload, { timeout: 120000 })
  );

  const latencyMs = Date.now() - startMs;
  const data = res.data || {};
  const text = data.message?.content || '';
  const inputTokens = data.prompt_eval_count ?? estimateTokens(JSON.stringify(ollamaMessages));
  const outputTokens = data.eval_count ?? estimateTokens(text);

  return {
    text,
    provider: 'ollama',
    model,
    latencyMs,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

/**
 * Streaming text generation yielding incremental token chunks and final metrics.
 */
async function* streamText(options = {}) {
  const {
    messages = [],
    prompt,
    systemPrompt,
    images = [],
    provider: preferredProvider,
    model: preferredModel,
    temperature = DEFAULTS.temperature,
    topP = DEFAULTS.topP,
    maxTokens = DEFAULTS.maxTokens,
    useVisionModel = false,
  } = options;

  const provider = await resolveProviderAsync(preferredProvider);
  const fullMessages = [...messages];
  if (systemPrompt) {
    fullMessages.unshift({ role: 'system', content: systemPrompt });
  }
  if (prompt) {
    fullMessages.push({ role: 'user', content: prompt });
  }

  const startMs = Date.now();
  let ttftMs = null;
  let fullText = '';

  if (provider === 'gemini') {
    const ai = getGeminiClient();
    const model =
      preferredModel ||
      (useVisionModel || images.length > 0 ? DEFAULTS.geminiVisionModel : DEFAULTS.geminiModel);

    const { systemInstruction, contents } = toGeminiPayload(fullMessages, images);
    const config = { temperature, topP, maxOutputTokens: maxTokens };
    if (systemInstruction) config.systemInstruction = systemInstruction;

    const stream = await withRetry(() =>
      ai.models.generateContentStream({ model, contents, config })
    );

    let lastUsage = null;
    for await (const chunk of stream) {
      const piece = chunk?.text || '';
      if (piece) {
        if (ttftMs === null) ttftMs = Date.now() - startMs;
        fullText += piece;
        yield { type: 'chunk', text: piece };
      }
      if (chunk?.usageMetadata) lastUsage = chunk.usageMetadata;
    }

    const latencyMs = Date.now() - startMs;
    const inputTokens = lastUsage?.promptTokenCount ?? estimateTokens(JSON.stringify(fullMessages));
    const outputTokens = lastUsage?.candidatesTokenCount ?? estimateTokens(fullText);

    yield {
      type: 'done',
      text: fullText,
      provider: 'gemini',
      model,
      latencyMs,
      ttftMs: ttftMs ?? latencyMs,
      inputTokens,
      outputTokens,
      totalTokens: lastUsage?.totalTokenCount ?? inputTokens + outputTokens,
    };
    return;
  }

  if (provider === 'groq') {
    const model = preferredModel || process.env.GROQ_MODEL || DEFAULTS.groqModel;
    const openAiMessages = toOpenAIMessages(fullMessages, images);

    const response = await withRetry(async () => {
      const r = await fetch(`${DEFAULTS.groqBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: openAiMessages,
          temperature,
          top_p: topP,
          max_tokens: maxTokens,
          stream: true,
        }),
      });
      if (!r.ok) {
        const errBody = await r.text();
        const err = new Error(`Groq stream error (${r.status}): ${errBody}`);
        err.status = r.status;
        const ra = r.headers.get('retry-after');
        if (ra) err.response = { headers: { 'retry-after': ra } };
        throw err;
      }
      return r;
    });

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let usage = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const payloadStr = trimmed.slice(5).trim();
        if (payloadStr === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payloadStr);
          const piece = parsed.choices?.[0]?.delta?.content || '';
          if (piece) {
            if (ttftMs === null) ttftMs = Date.now() - startMs;
            fullText += piece;
            yield { type: 'chunk', text: piece };
          }
          if (parsed.usage) usage = parsed.usage;
        } catch (_) {
          // ignore partial SSE chunks
        }
      }
    }

    const latencyMs = Date.now() - startMs;
    const inputTokens = usage?.prompt_tokens ?? estimateTokens(JSON.stringify(openAiMessages));
    const outputTokens = usage?.completion_tokens ?? estimateTokens(fullText);

    yield {
      type: 'done',
      text: fullText,
      provider: 'groq',
      model,
      latencyMs,
      ttftMs: ttftMs ?? latencyMs,
      inputTokens,
      outputTokens,
      totalTokens: usage?.total_tokens ?? inputTokens + outputTokens,
    };
    return;
  }

  // Local Ollama NDJSON streaming via fetch()
  const model = preferredModel || DEFAULTS.ollamaModel;
  const ollamaUrl = (process.env.OLLAMA_BASE_URL || DEFAULTS.ollamaBaseUrl).replace(/\/$/, '');
  const ollamaMessages = toOllamaMessages(fullMessages, images);

  const response = await withRetry(async () => {
    const r = await fetch(`${ollamaUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: ollamaMessages,
        stream: true,
        options: {
          temperature,
          top_p: topP,
          num_predict: maxTokens,
        },
      }),
    });
    if (!r.ok) {
      const errBody = await r.text();
      const err = new Error(`Ollama stream error (${r.status}): ${errBody}`);
      err.status = r.status;
      throw err;
    }
    return r;
  });

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let promptEvalCount = null;
  let evalCount = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        const piece = parsed.message?.content || '';
        if (piece) {
          if (ttftMs === null) ttftMs = Date.now() - startMs;
          fullText += piece;
          yield { type: 'chunk', text: piece };
        }
        if (parsed.done) {
          promptEvalCount = parsed.prompt_eval_count ?? promptEvalCount;
          evalCount = parsed.eval_count ?? evalCount;
        }
      } catch (_) {}
    }
  }

  const latencyMs = Date.now() - startMs;
  const inputTokens = promptEvalCount ?? estimateTokens(JSON.stringify(ollamaMessages));
  const outputTokens = evalCount ?? estimateTokens(fullText);

  yield {
    type: 'done',
    text: fullText,
    provider: 'ollama',
    model,
    latencyMs,
    ttftMs: ttftMs ?? latencyMs,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

/**
 * Generate dense vector embeddings using Gemini -> Ollama -> HuggingFace Inference API fallback.
 */
async function embedTexts(texts = [], options = {}) {
  const inputList = Array.isArray(texts) ? texts : [texts];
  if (inputList.length === 0) {
    return { embeddings: [], provider: resolveProvider(options.provider), model: '', latencyMs: 0 };
  }

  const provider = await resolveProviderAsync(options.provider);
  const startMs = Date.now();

  if (provider === 'gemini') {
    const ai = getGeminiClient();
    const model = options.model || DEFAULTS.geminiEmbedModel;
    const response = await withRetry(() =>
      ai.models.embedContent({ model, contents: inputList })
    );
    const embeddings = (response?.embeddings || []).map((e) => e.values || []);
    return {
      embeddings,
      provider: 'gemini',
      model,
      latencyMs: Date.now() - startMs,
      dimensions: embeddings[0]?.length || 0,
    };
  }

  if (provider === 'ollama') {
    const model = options.model || DEFAULTS.ollamaEmbedModel;
    const ollamaUrl = (process.env.OLLAMA_BASE_URL || DEFAULTS.ollamaBaseUrl).replace(/\/$/, '');
    try {
      const res = await withRetry(() =>
        axios.post(`${ollamaUrl}/api/embed`, { model, input: inputList }, { timeout: 60000 })
      );
      const embeddings = res.data?.embeddings || [];
      return {
        embeddings,
        provider: 'ollama',
        model,
        latencyMs: Date.now() - startMs,
        dimensions: embeddings[0]?.length || 0,
      };
    } catch (err) {
      if (err?.response?.status === 404) {
        const embeddings = [];
        for (const text of inputList) {
          const res = await withRetry(() =>
            axios.post(`${ollamaUrl}/api/embeddings`, { model, prompt: text }, { timeout: 60000 })
          );
          embeddings.push(res.data?.embedding || []);
        }
        return {
          embeddings,
          provider: 'ollama',
          model,
          latencyMs: Date.now() - startMs,
          dimensions: embeddings[0]?.length || 0,
        };
      }
      if (!process.env.HF_API_KEY) throw err;
    }
  }

  // Hugging Face free Inference API embedding fallback (when HF_API_KEY is configured)
  if (process.env.HF_API_KEY) {
    const hfUrl = process.env.HF_API_URL || DEFAULTS.hfEmbedUrl;
    const res = await withRetry(() =>
      axios.post(
        hfUrl,
        { inputs: inputList },
        {
          headers: {
            Authorization: `Bearer ${process.env.HF_API_KEY}`,
            'Content-Type': 'application/json',
          },
          timeout: 20000,
        }
      )
    );
    const embeddings = Array.isArray(res.data) ? res.data : [];
    return {
      embeddings,
      provider: 'huggingface',
      model: 'all-MiniLM-L6-v2',
      latencyMs: Date.now() - startMs,
      dimensions: embeddings[0]?.length || 0,
    };
  }

  throw new Error('No embedding provider available (configure GEMINI_API_KEY, local Ollama, or HF_API_KEY).');
}

async function getRouterStatus() {
  const ollamaReachable = await isOllamaReachable(true);
  const activeProvider = await resolveProviderAsync();

  return {
    activeProvider,
    geminiConfigured: hasGeminiKey(),
    geminiModel: DEFAULTS.geminiModel,
    geminiVisionModel: DEFAULTS.geminiVisionModel,
    geminiEmbedModel: DEFAULTS.geminiEmbedModel,
    ollamaBaseUrl: DEFAULTS.ollamaBaseUrl,
    ollamaModel: DEFAULTS.ollamaModel,
    ollamaEmbedModel: DEFAULTS.ollamaEmbedModel,
    ollamaReachable,
    groqConfigured: hasGroqKey(),
    groqModel: process.env.GROQ_MODEL || DEFAULTS.groqModel,
  };
}

module.exports = {
  DEFAULTS,
  resolveProvider,
  resolveProviderAsync,
  withRetry,
  generateText,
  streamText,
  embedTexts,
  estimateTokens,
  getRouterStatus,
};
