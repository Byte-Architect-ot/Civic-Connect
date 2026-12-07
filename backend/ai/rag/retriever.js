const mongoose = require('mongoose');
const { z } = require('zod');
const KnowledgeChunk = require('../../models/KnowledgeChunk');
const { embedTexts, generateText } = require('../llmRouter');

/**
 * Compute cosine similarity between two equal-length numeric vectors.
 */
function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Vector similarity search:
 *  - Uses MongoDB Atlas $vectorSearch when USE_ATLAS_VECTOR_SEARCH=true
 *  - Falls back to metadata-filtered in-memory cosine similarity for local MongoDB
 */
async function vectorSearch(queryText, { filter = {}, limit = 12, provider } = {}) {
  let queryEmbedding = [];
  try {
    const embedRes = await embedTexts([queryText], { provider });
    queryEmbedding = embedRes.embeddings?.[0] || [];
  } catch (err) {
    console.warn('[RAG] Query embedding failed, falling back to keyword search:', err.message);
    return [];
  }

  if (queryEmbedding.length === 0) return [];

  if (process.env.USE_ATLAS_VECTOR_SEARCH === 'true') {
    try {
      const pipeline = [
        {
          $vectorSearch: {
            index: process.env.ATLAS_VECTOR_INDEX || 'knowledge_vector_index',
            path: 'embedding',
            queryVector: queryEmbedding,
            numCandidates: limit * 5,
            limit,
            ...(Object.keys(filter).length > 0 ? { filter } : {}),
          },
        },
        {
          $addFields: {
            vectorScore: { $meta: 'vectorSearchScore' },
          },
        },
      ];
      const results = await KnowledgeChunk.aggregate(pipeline);
      return results.map((doc) => ({ ...doc, id: doc._id.toString() }));
    } catch (err) {
      console.warn('[RAG] Atlas $vectorSearch failed, using local cosine fallback:', err.message);
    }
  }

  // Local MongoDB cosine similarity fallback
  const candidates = await KnowledgeChunk.find({
    ...filter,
    'embedding.0': { $exists: true },
  })
    .select('docId sourceName sourceType category chunkIndex section content embedding metadata')
    .lean();

  const scored = candidates
    .map((doc) => ({
      ...doc,
      id: doc._id.toString(),
      vectorScore: cosineSimilarity(queryEmbedding, doc.embedding),
    }))
    .filter((doc) => doc.vectorScore > 0)
    .sort((a, b) => b.vectorScore - a.vectorScore)
    .slice(0, limit);

  return scored;
}

/**
 * Keyword / lexical search using MongoDB $text index with regex token fallback.
 */
async function keywordSearch(queryText, { filter = {}, limit = 12 } = {}) {
  const cleaned = String(queryText || '').trim();
  if (!cleaned) return [];

  try {
    const textDocs = await KnowledgeChunk.find(
      { ...filter, $text: { $search: cleaned } },
      { score: { $meta: 'textScore' }, embedding: 0 }
    )
      .sort({ score: { $meta: 'textScore' } })
      .limit(limit)
      .lean();

    if (textDocs.length > 0) {
      return textDocs.map((doc) => ({
        ...doc,
        id: doc._id.toString(),
        keywordScore: doc.score || 1,
      }));
    }
  } catch (_) {
    // Text index may not exist yet in fresh local DB; fall through to token regex
  }

  const tokens = cleaned
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3)
    .slice(0, 8);

  if (tokens.length === 0) return [];

  const regexPattern = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const candidates = await KnowledgeChunk.find({
    ...filter,
    $or: [
      { content: { $regex: regexPattern, $options: 'i' } },
      { sourceName: { $regex: regexPattern, $options: 'i' } },
      { section: { $regex: regexPattern, $options: 'i' } },
    ],
  })
    .select('-embedding')
    .limit(limit * 2)
    .lean();

  return candidates
    .map((doc) => {
      const hay = `${doc.sourceName} ${doc.section} ${doc.content}`.toLowerCase();
      const hits = tokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0);
      return {
        ...doc,
        id: doc._id.toString(),
        keywordScore: hits / tokens.length,
      };
    })
    .sort((a, b) => b.keywordScore - a.keywordScore)
    .slice(0, limit);
}

/**
 * Combine vector and keyword result lists using Reciprocal Rank Fusion (RRF).
 */
function reciprocalRankFusion(vectorResults, keywordResults, { k = 60 } = {}) {
  const map = new Map();

  vectorResults.forEach((doc, idx) => {
    const key = `${doc.docId}#${doc.chunkIndex}`;
    const existing = map.get(key) || { ...doc, rrfScore: 0, vectorRank: null, keywordRank: null };
    existing.rrfScore += 1 / (k + idx + 1);
    existing.vectorRank = idx + 1;
    existing.vectorScore = doc.vectorScore ?? existing.vectorScore;
    map.set(key, existing);
  });

  keywordResults.forEach((doc, idx) => {
    const key = `${doc.docId}#${doc.chunkIndex}`;
    const existing = map.get(key) || { ...doc, rrfScore: 0, vectorRank: null, keywordRank: null };
    existing.rrfScore += 1 / (k + idx + 1);
    existing.keywordRank = idx + 1;
    existing.keywordScore = doc.keywordScore ?? existing.keywordScore;
    map.set(key, existing);
  });

  return Array.from(map.values()).sort((a, b) => b.rrfScore - a.rrfScore);
}

const RerankResponseSchema = z.object({
  scores: z.array(
    z.object({
      index: z.number().int().min(0),
      relevance: z.number().min(0).max(10),
    })
  ),
});

/**
 * Rerank RRF candidates using an LLM relevance scorer (structured output)
 * with deterministic lexical-overlap fallback if LLM is disabled or unreachable.
 */
async function rerankCandidates(queryText, candidates, { topK = 4, useLlmReranker = true, provider } = {}) {
  if (candidates.length <= 1) {
    return candidates.slice(0, topK).map((c) => ({ ...c, rerankScore: c.rrfScore }));
  }

  const pool = candidates.slice(0, Math.min(candidates.length, 10));

  if (useLlmReranker) {
    try {
      const passages = pool
        .map((c, idx) => `[${idx}] (${c.sourceName} - ${c.section}): ${c.content.slice(0, 450)}`)
        .join('\n\n');

      const prompt = `Score how relevant each passage is to answering the user query on a scale from 0 (irrelevant) to 10 (directly answers).
User Query: ${queryText}

Passages:
${passages}`;

      const res = await generateText({
        provider,
        prompt,
        temperature: 0,
        maxTokens: 350,
        jsonSchema: z.toJSONSchema(RerankResponseSchema),
      });

      const parsed = RerankResponseSchema.safeParse(JSON.parse(res.text));
      if (parsed.success) {
        const scoreMap = new Map(parsed.data.scores.map((s) => [s.index, s.relevance]));
        return pool
          .map((c, idx) => ({
            ...c,
            rerankScore: scoreMap.has(idx) ? scoreMap.get(idx) : c.rrfScore * 10,
          }))
          .sort((a, b) => b.rerankScore - a.rerankScore)
          .slice(0, topK);
      }
    } catch (err) {
      console.warn('[RAG Reranker] LLM rerank skipped, using RRF rank:', err.message);
    }
  }

  return pool
    .map((c) => ({ ...c, rerankScore: Number((c.rrfScore * 100).toFixed(4)) }))
    .slice(0, topK);
}

/**
 * End-to-end Hybrid Retrieval + Metadata Filtering + RRF + Reranking.
 */
async function hybridRetrieve(
  queryText,
  {
    topK = 4,
    category,
    sourceType,
    includeAuthorityOnly = false,
    useLlmReranker = true,
    provider,
  } = {}
) {
  if (mongoose.connection.readyState !== 1) {
    return [];
  }
  const filter = {};
  if (category && category !== 'All') filter.category = category;
  if (sourceType) filter.sourceType = sourceType;
  if (!includeAuthorityOnly) filter['metadata.authorityOnly'] = { $ne: true };

  const [vecResults, kwResults] = await Promise.all([
    vectorSearch(queryText, { filter, limit: topK * 3, provider }),
    keywordSearch(queryText, { filter, limit: topK * 3 }),
  ]);

  const fused = reciprocalRankFusion(vecResults, kwResults);
  const reranked = await rerankCandidates(queryText, fused, { topK, useLlmReranker, provider });

  return reranked.map((chunk) => ({
    docId: chunk.docId,
    sourceName: chunk.sourceName,
    sourceType: chunk.sourceType,
    category: chunk.category,
    section: chunk.section,
    chunkIndex: chunk.chunkIndex,
    content: chunk.content,
    citation: `[${chunk.docId}#${chunk.chunkIndex}]`,
    rrfScore: Number((chunk.rrfScore || 0).toFixed(5)),
    rerankScore: chunk.rerankScore,
    metadata: chunk.metadata || {},
  }));
}

module.exports = {
  cosineSimilarity,
  vectorSearch,
  keywordSearch,
  reciprocalRankFusion,
  rerankCandidates,
  hybridRetrieve,
};
