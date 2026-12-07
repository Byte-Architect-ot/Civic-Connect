const crypto = require('crypto');
const mongoose = require('mongoose');
const express = require('express');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const router = express.Router();

const ChatThread = require('../models/ChatThread');
const AiTrace = require('../models/AiTrace');
const KnowledgeChunk = require('../models/KnowledgeChunk');
const authMiddleware = require('../middleware/authMiddleware');

const { streamText, getRouterStatus, estimateTokens } = require('../ai/llmRouter');
const { buildContextWindow } = require('../ai/contextManager');
const { hybridRetrieve } = require('../ai/rag/retriever');
const { ingestText, ingestPDFBuffer, syncHazardsToKnowledgeBase } = require('../ai/rag/ingest');
const { ensureSeedCivicDocs } = require('../ai/rag/seedCivicDocs');
const { triageCivicIssueText } = require('../ai/structured');
const { analyzeUploadedImage } = require('../ai/vision');
const { runAgent, resolveHitlRun } = require('../ai/agent/agentHarness');
const {
  ANTI_INJECTION_SYSTEM_DIRECTIVE,
  detectPromptInjection,
  wrapUntrustedData,
} = require('../ai/agent/guardrails');
const { attachMcpSseRoutes } = require('../mcp/server');
const { listMcpTools } = require('../mcp/client');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

/**
 * Optional JWT parser: populates req.user when a valid Bearer token is present,
 * allowing both authenticated citizens/staff and guest LandingPage visitors to chat
 * while still strictly enforcing RBAC inside protected endpoints and tools.
 */
function optionalAuth(req, res, next) {
  const token = req.header('Authorization')?.replace('Bearer ', '');
  if (!token) {
    req.user = null;
    return next();
  }
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    req.user = null;
  }
  next();
}

function writeSse(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
  if (typeof res.flush === 'function') res.flush();
}

function dbConnected() {
  return mongoose.connection.readyState === 1;
}

async function persistThread(thread) {
  if (!dbConnected() || !thread || typeof thread.save !== 'function') return;
  try {
    await thread.save();
  } catch (err) {
    console.warn('[ChatThread] Save skipped:', err.message);
  }
}

async function logTrace(traceData) {
  if (!dbConnected()) return;
  try {
    await AiTrace.create(traceData);
  } catch (err) {
    console.warn('[AiTrace] Failed to persist trace:', err.message);
  }
}

// ── 1. Diagnostics & Status ───────────────────────────────────────────────────
router.get('/status', async (req, res) => {
  try {
    const dbConnected = mongoose.connection.readyState === 1;
    const [routerStatus, chunkCount, mcpTools] = await Promise.all([
      getRouterStatus(),
      dbConnected ? KnowledgeChunk.countDocuments({}).catch(() => 0) : Promise.resolve(0),
      listMcpTools().catch(() => []),
    ]);
    res.json({
      status: 'ok',
      dbConnected,
      llm: routerStatus,
      knowledgeChunks: chunkCount,
      mcpTools: mcpTools.map((t) => ({ name: t.name, description: t.description })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 2. Thread History CRUD ────────────────────────────────────────────────────
router.get('/chat/threads', optionalAuth, async (req, res) => {
  try {
    if (!dbConnected()) return res.json({ threads: [], dbConnected: false });
    const guestSessionId = req.query.guestSessionId || '';
    const query = req.user?.id
      ? { userId: req.user.id }
      : guestSessionId
      ? { guestSessionId }
      : null;

    if (!query) return res.json({ threads: [] });

    const threads = await ChatThread.find(query)
      .sort({ updatedAt: -1 })
      .limit(20)
      .select('title mode totalTokens updatedAt createdAt')
      .lean();

    res.json({
      threads: threads.map((t) => ({
        id: t._id.toString(),
        title: t.title,
        mode: t.mode,
        totalTokens: t.totalTokens,
        updatedAt: t.updatedAt,
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/chat/threads/:id', optionalAuth, async (req, res) => {
  try {
    const thread = await ChatThread.findById(req.params.id);
    if (!thread) return res.status(404).json({ error: 'Thread not found' });
    if (thread.userId && (!req.user?.id || thread.userId.toString() !== req.user.id)) {
      return res.status(403).json({ error: 'Not authorized to access this conversation' });
    }
    res.json({ thread: thread.toJSON() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/chat/threads/:id', optionalAuth, async (req, res) => {
  try {
    const thread = await ChatThread.findById(req.params.id);
    if (!thread) return res.status(404).json({ error: 'Thread not found' });
    if (thread.userId && (!req.user?.id || thread.userId.toString() !== req.user.id)) {
      return res.status(403).json({ error: 'Not authorized to delete this conversation' });
    }
    await ChatThread.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 3. ChatGPT-Style SSE Streaming Chat + Context Window Manager ──────────────
router.post('/chat/stream', optionalAuth, async (req, res) => {
  const requestId = `req_${crypto.randomUUID()}`;
  const reqStartMs = Date.now();

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const {
    message,
    threadId,
    guestSessionId = '',
    mode = 'rag', // 'rag' (fast streamed RAG) | 'agent' (multi-step Plan->Act->Observe)
    category,
    provider,
    temperature,
    topP,
    maxTokens,
  } = req.body || {};

  if (!message || !String(message).trim()) {
    writeSse(res, 'error', { message: 'Message is required.' });
    return res.end();
  }

  const userQuery = String(message).trim();
  const injection = detectPromptInjection(userQuery);

  try {
    await ensureSeedCivicDocs().catch((e) => console.warn('[Seed] Skip:', e.message));

    // Load or create MongoDB thread (or ephemeral in-memory fallback when DB is offline)
    let thread = null;
    if (threadId && dbConnected()) {
      thread = await ChatThread.findById(threadId);
      if (thread && thread.userId && (!req.user?.id || thread.userId.toString() !== req.user.id)) {
        writeSse(res, 'error', { message: 'Not authorized for this conversation thread.' });
        return res.end();
      }
    }
    if (!thread) {
      thread = new ChatThread({
        userId: req.user?.id || null,
        guestSessionId: req.user?.id ? '' : guestSessionId,
        title: userQuery.slice(0, 60),
        mode: mode === 'agent' ? 'agent' : 'rag',
        messages: [],
      });
    }

    thread.messages.push({ role: 'user', content: userQuery });

    writeSse(res, 'meta', {
      requestId,
      threadId: thread._id.toString(),
      mode,
      guardrailFlags: injection.flags,
    });

    // ── Mode A: Autonomous Agent Loop (Plan -> Decide -> Act -> Observe) ──
    if (mode === 'agent') {
      const agentStart = Date.now();
      const windowState = await buildContextWindow({
        thread,
        systemPrompt: 'Agent memory context',
        provider,
      });

      let agentResult;
      try {
        agentResult = await runAgent({
          goal: userQuery,
          historyMessages: windowState.messages,
          user: req.user,
          threadId: thread._id,
          provider,
          onEvent: (evt) => {
            if (evt.type === 'agent_step') writeSse(res, 'agent_step', evt);
            else if (evt.type === 'tool_start') writeSse(res, 'tool_start', evt);
            else if (evt.type === 'tool_result') writeSse(res, 'tool_result', evt);
            else if (evt.type === 'hitl_required') writeSse(res, 'hitl_required', evt);
          },
        });
      } catch (agentErr) {
        console.warn('[SSE Agent] Falling back after agent error:', agentErr.message);
        const retrieved = await hybridRetrieve(userQuery, {
          topK: 3,
          includeAuthorityOnly: req.user?.role === 'admin',
          useLlmReranker: false,
          provider,
        }).catch(() => []);
        const fallbackMsg =
          retrieved.length > 0
            ? `I hit a temporary LLM rate limit (${agentErr.message}), so here are the top verified **NagrikSetu** matches:\n\n${retrieved
                .map((r) => `- **${r.sourceName}** (${r.citation}): ${r.content.slice(0, 280).trim()}`)
                .join('\n')}`
            : `Namaste! I am Setu, your NagrikSetu assistant. The free LLM provider is momentarily rate-limited (${agentErr.message}). Please retry in a few seconds, or switch to Fast RAG / Gemini / local Ollama.`;
        agentResult = {
          status: 'completed',
          runId: `fallback_${requestId}`,
          finalAnswer: fallbackMsg,
          toolCalls: [],
          retrievedDocIds: retrieved.map((r) => r.docId),
        };
      }

      if (agentResult.status === 'awaiting_hitl') {
        await persistThread(thread);
        await logTrace({
          requestId,
          userId: req.user?.id || null,
          threadId: thread._id,
          route: '/api/ai/chat/stream',
          provider: provider || 'auto',
          prompt: userQuery,
          retrievedDocIds: agentResult.retrievedDocIds || [],
          toolCalls: agentResult.toolCalls || [],
          rawOutput: JSON.stringify(agentResult.pendingHitl),
          latencyMs: Date.now() - reqStartMs,
          guardrailFlags: injection.flags,
          status: 'hitl_paused',
        });
        writeSse(res, 'done', {
          threadId: thread._id.toString(),
          status: 'awaiting_hitl',
          runId: agentResult.runId,
          pendingHitl: agentResult.pendingHitl,
          latencyMs: Date.now() - reqStartMs,
        });
        return res.end();
      }

      // Stream the verified agent finalAnswer in smooth chunks to the client
      const finalText = agentResult.finalAnswer || '';
      const ttftMs = Date.now() - agentStart;
      const chunkSize = 24;
      for (let i = 0; i < finalText.length; i += chunkSize) {
        writeSse(res, 'token', { text: finalText.slice(i, i + chunkSize) });
      }

      const latencyMs = Date.now() - reqStartMs;
      const outTokens = estimateTokens(finalText);
      const inTokens = estimateTokens(userQuery);

      thread.messages.push({
        role: 'assistant',
        content: finalText,
        toolCalls: (agentResult.toolCalls || []).map((tc) => ({
          name: tc.name,
          arguments: tc.arguments,
          status: tc.status,
        })),
        metrics: {
          provider: provider || 'auto',
          ttftMs,
          latencyMs,
          inputTokens: inTokens,
          outputTokens: outTokens,
        },
      });
      thread.totalTokens = (thread.totalTokens || 0) + inTokens + outTokens;
      await persistThread(thread);

      await logTrace({
        requestId,
        userId: req.user?.id || null,
        threadId: thread._id,
        route: '/api/ai/chat/stream',
        provider: provider || 'auto',
        prompt: userQuery,
        retrievedDocIds: agentResult.retrievedDocIds || [],
        toolCalls: agentResult.toolCalls || [],
        rawOutput: finalText,
        ttftMs,
        latencyMs,
        tokenUsage: { inputTokens: inTokens, outputTokens: outTokens, totalTokens: inTokens + outTokens },
        guardrailFlags: injection.flags,
        status: 'success',
      });

      writeSse(res, 'done', {
        threadId: thread._id.toString(),
        status: 'completed',
        runId: agentResult.runId,
        ttftMs,
        latencyMs,
        toolCalls: agentResult.toolCalls,
        retrievedDocIds: agentResult.retrievedDocIds,
      });
      return res.end();
    }

    // ── Mode B: Fast Streamed Hybrid RAG Chat ──────────────────────────────
    const retrieved = await hybridRetrieve(userQuery, {
      topK: 4,
      category,
      includeAuthorityOnly: req.user?.role === 'admin',
      useLlmReranker: true,
      provider,
    });

    const citationsPayload = retrieved.map((r) => ({
      docId: r.docId,
      sourceName: r.sourceName,
      section: r.section,
      chunkIndex: r.chunkIndex,
      score: r.rerankScore ?? r.rrfScore,
      snippet: r.content.slice(0, 180),
      citation: r.citation,
    }));

    if (citationsPayload.length > 0) {
      writeSse(res, 'citations', { citations: citationsPayload });
    }

    const ragContext =
      retrieved.length > 0
        ? retrieved
            .map((r) => wrapUntrustedData(`${r.docId}#${r.chunkIndex}`, `[Source: ${r.sourceName} | Section: ${r.section} | Citation: ${r.citation}]\n${r.content}`))
            .join('\n\n')
        : 'No matching knowledge base documents were found.';

    const baseSystemPrompt = `You are **Setu**, the helpful, accurate civic AI assistant for **NagrikSetu** (an Indian municipal civic issue reporting & tracking platform).
${ANTI_INJECTION_SYSTEM_DIRECTIVE}

Guidelines:
- Answer clearly using Markdown (bullet points, numbered steps, bold labels where helpful).
- Ground factual claims in the retrieved knowledge below and cite inline using the exact citation tag like [civic_sla_charter#0] when referencing a source.
- If the retrieved context does not contain the answer, say so honestly instead of fabricating municipal rules or ticket numbers.

Retrieved Knowledge Context:
${ragContext}`;

    const windowState = await buildContextWindow({
      thread,
      systemPrompt: baseSystemPrompt,
      provider,
    });

    let finalMetrics = null;
    let assistantText = '';

    try {
      for await (const chunk of streamText({
        messages: windowState.messages,
        provider,
        temperature,
        topP,
        maxTokens,
      })) {
        if (chunk.type === 'chunk') {
          assistantText += chunk.text;
          writeSse(res, 'token', { text: chunk.text });
        } else if (chunk.type === 'done') {
          finalMetrics = chunk;
        }
      }
    } catch (streamErr) {
      // Graceful RAG-grounded fallback if no live LLM provider is reachable/configured
      console.warn('[SSE Chat] Provider stream unavailable, serving RAG-grounded fallback:', streamErr.message);
      const fallbackText =
        retrieved.length > 0
          ? `### Knowledge Base Matches (Offline LLM Fallback)\nI could not reach an active generative LLM (${streamErr.message}), so here are the top verified **NagrikSetu** excerpts matching your question:\n\n${retrieved
              .map((r) => `- **${r.sourceName}** (${r.citation}): ${r.content.slice(0, 320).trim()}`)
              .join('\n')}`
          : `Namaste! No generative LLM is currently reachable (${streamErr.message}). Add \`GEMINI_API_KEY\` or start local Ollama (\`qwen3.5:9b\`) to enable full AI responses.`;

      assistantText = fallbackText;
      writeSse(res, 'token', { text: fallbackText });
      finalMetrics = {
        provider: 'rag-fallback',
        model: 'hybrid-rrf',
        ttftMs: Date.now() - reqStartMs,
        latencyMs: Date.now() - reqStartMs,
        inputTokens: estimateTokens(userQuery),
        outputTokens: estimateTokens(fallbackText),
        totalTokens: estimateTokens(userQuery) + estimateTokens(fallbackText),
      };
    }

    const latencyMs = finalMetrics?.latencyMs || Date.now() - reqStartMs;
    const ttftMs = finalMetrics?.ttftMs || latencyMs;

    thread.messages.push({
      role: 'assistant',
      content: assistantText,
      citations: citationsPayload.map((c) => ({
        docId: c.docId,
        sourceName: c.sourceName,
        chunkIndex: c.chunkIndex,
        score: c.score,
        snippet: c.snippet,
      })),
      metrics: {
        provider: finalMetrics?.provider || '',
        model: finalMetrics?.model || '',
        ttftMs,
        latencyMs,
        inputTokens: finalMetrics?.inputTokens || 0,
        outputTokens: finalMetrics?.outputTokens || 0,
      },
    });
    thread.totalTokens = (thread.totalTokens || 0) + (finalMetrics?.totalTokens || 0);
    await persistThread(thread);

    await logTrace({
      requestId,
      userId: req.user?.id || null,
      threadId: thread._id,
      route: '/api/ai/chat/stream',
      provider: finalMetrics?.provider || '',
      model: finalMetrics?.model || '',
      prompt: userQuery,
      retrievedDocIds: retrieved.map((r) => r.docId),
      toolCalls: [],
      rawOutput: assistantText,
      ttftMs,
      latencyMs,
      tokenUsage: {
        inputTokens: finalMetrics?.inputTokens || 0,
        outputTokens: finalMetrics?.outputTokens || 0,
        totalTokens: finalMetrics?.totalTokens || 0,
      },
      guardrailFlags: injection.flags,
      status: 'success',
    });

    writeSse(res, 'done', {
      threadId: thread._id.toString(),
      status: 'completed',
      provider: finalMetrics?.provider,
      model: finalMetrics?.model,
      ttftMs,
      latencyMs,
      tokenUsage: {
        inputTokens: finalMetrics?.inputTokens || 0,
        outputTokens: finalMetrics?.outputTokens || 0,
        totalTokens: finalMetrics?.totalTokens || 0,
      },
      rollingSummaryActive: Boolean(windowState.rollingSummary),
      retrievedDocIds: retrieved.map((r) => r.docId),
    });
    res.end();
  } catch (err) {
    console.error('[SSE Chat Error]', err);
    await logTrace({
      requestId,
      userId: req.user?.id || null,
      route: '/api/ai/chat/stream',
      prompt: userQuery,
      latencyMs: Date.now() - reqStartMs,
      guardrailFlags: injection.flags,
      status: 'error',
      error: err.message,
    });
    writeSse(res, 'error', { message: err.message || 'Streaming chat failed.' });
    res.end();
  }
});

// ── 4. Agent HITL Confirmation Resume Endpoint ────────────────────────────────
router.post('/agent/confirm', optionalAuth, async (req, res) => {
  const startMs = Date.now();
  const { runId, approved, threadId, provider } = req.body || {};
  if (!runId || typeof approved !== 'boolean') {
    return res.status(400).json({ error: 'runId and boolean approved are required.' });
  }

  try {
    const result = await resolveHitlRun({
      runId,
      approved,
      user: req.user,
      provider,
    });

    if (threadId && result.finalAnswer) {
      const thread = await ChatThread.findById(threadId);
      if (thread) {
        thread.messages.push({ role: 'assistant', content: result.finalAnswer });
        await thread.save();
      }
    }

    await logTrace({
      requestId: `hitl_${crypto.randomUUID()}`,
      userId: req.user?.id || null,
      threadId: threadId || null,
      route: '/api/ai/agent/confirm',
      provider: provider || 'auto',
      prompt: `HITL ${approved ? 'APPROVED' : 'REJECTED'} for ${runId}`,
      rawOutput: result.finalAnswer || JSON.stringify(result.pendingHitl || {}),
      latencyMs: Date.now() - startMs,
      status: result.status === 'awaiting_hitl' ? 'hitl_paused' : 'success',
    });

    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── 5. Hybrid RAG Ingestion & Search Endpoints ────────────────────────────────
router.post('/rag/ingest', authMiddleware, upload.single('file'), async (req, res) => {
  try {
    if (req.file) {
      const result = await ingestPDFBuffer({
        buffer: req.file.buffer,
        docId: req.body.docId,
        sourceName: req.file.originalname,
        category: req.body.category || 'Policy',
        metadata: { authorityOnly: req.body.authorityOnly === 'true' },
        provider: req.body.provider,
      });
      return res.json(result);
    }

    const { docId, sourceName, category, text, authorityOnly, provider } = req.body || {};
    if (!text) {
      return res.status(400).json({ error: 'Provide either a PDF file or JSON { text, sourceName }.' });
    }
    const result = await ingestText({
      docId,
      sourceName: sourceName || 'Custom Civic Document',
      sourceType: 'text',
      category: category || 'General',
      text,
      metadata: { authorityOnly: Boolean(authorityOnly) },
      provider,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/rag/sync-hazards', authMiddleware, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Only admin/staff can trigger full hazard KB sync.' });
    }
    const result = await syncHazardsToKnowledgeBase({ provider: req.body?.provider });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/rag/search', optionalAuth, async (req, res) => {
  try {
    await ensureSeedCivicDocs().catch(() => {});
    const { query, topK = 4, category, useLlmReranker = true, provider } = req.body || {};
    if (!query) return res.status(400).json({ error: 'query is required.' });
    const results = await hybridRetrieve(query, {
      topK,
      category,
      includeAuthorityOnly: req.user?.role === 'admin',
      useLlmReranker,
      provider,
    });
    res.json({ query, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 6. Structured Outputs & Multimodal Vision Endpoints ───────────────────────
router.post('/structured/triage', optionalAuth, async (req, res) => {
  const startMs = Date.now();
  try {
    const { text, provider } = req.body || {};
    if (!text) return res.status(400).json({ error: 'text is required.' });
    const result = await triageCivicIssueText(text, { provider });
    await logTrace({
      requestId: `triage_${crypto.randomUUID()}`,
      userId: req.user?.id || null,
      route: '/api/ai/structured/triage',
      provider: result.usage.provider,
      model: result.usage.model,
      prompt: text,
      rawOutput: JSON.stringify(result.data),
      latencyMs: Date.now() - startMs,
      tokenUsage: result.usage,
      status: 'success',
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/vision/analyze', optionalAuth, upload.single('image'), async (req, res) => {
  const startMs = Date.now();
  try {
    await ensureSeedCivicDocs().catch(() => {});
    let buffer = req.file?.buffer || null;
    let mimeType = req.file?.mimetype || 'image/jpeg';

    if (!buffer && req.body?.imageBase64) {
      const raw = String(req.body.imageBase64);
      const match = raw.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        mimeType = match[1];
        buffer = Buffer.from(match[2], 'base64');
      } else {
        mimeType = req.body.mimeType || 'image/jpeg';
        buffer = Buffer.from(raw, 'base64');
      }
    }

    if (!buffer) {
      return res.status(400).json({ error: 'Image file ("image") or "imageBase64" is required.' });
    }

    const prompt =
      req.body?.prompt ||
      'Inspect this image for NagrikSetu: describe any civic infrastructure hazard, categorize it, assess priority/safety risks, and summarize details.';
    const triggerRagSearch = req.body?.triggerRagSearch !== 'false' && req.body?.triggerRagSearch !== false;

    const result = await analyzeUploadedImage({
      buffer,
      mimeType,
      userPrompt: prompt,
      triggerRagSearch,
      provider: req.body?.provider,
    });

    await logTrace({
      requestId: `vision_${crypto.randomUUID()}`,
      userId: req.user?.id || null,
      route: '/api/ai/vision/analyze',
      provider: result.usage.provider,
      model: result.usage.model,
      prompt,
      retrievedDocIds: (result.relatedKnowledge || []).map((k) => k.docId),
      rawOutput: JSON.stringify(result.analysis),
      latencyMs: Date.now() - startMs,
      tokenUsage: result.usage,
      status: 'success',
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 7. Execution Traces & MCP SSE Transport ───────────────────────────────────
router.get('/traces', authMiddleware, async (req, res) => {
  try {
    const filter = req.user.role === 'admin' ? {} : { userId: req.user.id };
    const traces = await AiTrace.find(filter).sort({ createdAt: -1 }).limit(30).lean();
    res.json({ traces });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/mcp/tools', async (req, res) => {
  try {
    const tools = await listMcpTools();
    res.json({ tools });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Mount MCP SSE server endpoints (/api/ai/mcp/sse & /api/ai/mcp/messages)
const mcpRouter = express.Router();
attachMcpSseRoutes(mcpRouter);
router.use('/mcp', mcpRouter);

module.exports = router;
