const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const router = express.Router();
const AiTrace = require('../models/AiTrace');
const { generateText } = require('../ai/llmRouter');
const { hybridRetrieve } = require('../ai/rag/retriever');
const { ensureSeedCivicDocs } = require('../ai/rag/seedCivicDocs');
const { ANTI_INJECTION_SYSTEM_DIRECTIVE, wrapUntrustedData, detectPromptInjection } = require('../ai/agent/guardrails');

/**
 * Backward-compatible /api/chatbot/query endpoint upgraded to use
 * the in-process Free LLM Router (Gemini Free Tier / Ollama) + Hybrid RAG.
 */
router.post('/query', async (req, res) => {
  const startMs = Date.now();
  try {
    const { message, provider } = req.body || {};
    if (!message || !String(message).trim()) {
      return res.status(400).json({ error: 'Message is required.' });
    }

    const userMessage = String(message).trim();
    const injection = detectPromptInjection(userMessage);
    await ensureSeedCivicDocs().catch(() => {});

    const retrieved = await hybridRetrieve(userMessage, { topK: 4, useLlmReranker: false, provider });
    const contextBlock =
      retrieved.length > 0
        ? retrieved.map((r) => wrapUntrustedData(`${r.docId}#${r.chunkIndex}`, r.content)).join('\n\n')
        : 'No specific document context.';

    const llmRes = await generateText({
      provider,
      systemPrompt: `You are Setu, a friendly civic assistant for NagrikSetu.
${ANTI_INJECTION_SYSTEM_DIRECTIVE}
Ground factual claims in the retrieved knowledge base and cite sources like [docId#chunkIndex].

Retrieved Context:
${contextBlock}`,
      prompt: userMessage,
      temperature: 0.3,
      maxTokens: 700,
    });

    if (mongoose.connection.readyState === 1) {
      await AiTrace.create({
        requestId: `legacy_${crypto.randomUUID()}`,
        route: '/api/chatbot/query',
        provider: llmRes.provider,
        model: llmRes.model,
        prompt: userMessage,
        retrievedDocIds: retrieved.map((r) => r.docId),
        rawOutput: llmRes.text,
        latencyMs: Date.now() - startMs,
        tokenUsage: {
          inputTokens: llmRes.inputTokens,
          outputTokens: llmRes.outputTokens,
          totalTokens: llmRes.totalTokens,
        },
        guardrailFlags: injection.flags,
        status: 'success',
      }).catch(() => {});
    }

    res.json({
      reply: llmRes.text,
      citations: retrieved.map((r) => ({ docId: r.docId, sourceName: r.sourceName, citation: r.citation })),
      provider: llmRes.provider,
      model: llmRes.model,
    });
  } catch (error) {
    console.error('Error in upgraded /api/chatbot/query:', error.message);
    res.json({
      reply:
        'Namaste! I am Setu, your NagrikSetu civic assistant. You can report civic issues like potholes, garbage, water leaks, or electrical hazards directly from the dashboard.',
    });
  }
});

module.exports = router;
