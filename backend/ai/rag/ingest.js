const crypto = require('crypto');
const KnowledgeChunk = require('../../models/KnowledgeChunk');
const Hazard = require('../../models/Hazard');
const { embedTexts } = require('../llmRouter');
const { chunkDocument } = require('./chunker');

/**
 * Extract plain text from a PDF buffer using pdf-parse v2 (with v1 fallback).
 */
async function extractPdfText(buffer) {
  const pdfParseModule = require('pdf-parse');
  if (typeof pdfParseModule.PDFParse === 'function') {
    const parser = new pdfParseModule.PDFParse({ data: buffer });
    try {
      const result = await parser.getText();
      return result?.text || '';
    } finally {
      if (typeof parser.destroy === 'function') {
        await parser.destroy().catch(() => {});
      }
    }
  }
  if (typeof pdfParseModule === 'function') {
    const data = await pdfParseModule(buffer);
    return data?.text || '';
  }
  throw new Error('Unsupported pdf-parse module export.');
}

/**
 * Ingest raw text/markdown into KnowledgeChunk collection with structural chunking + embeddings.
 */
async function ingestText({
  docId,
  sourceName,
  sourceType = 'text',
  category = 'General',
  text,
  metadata = {},
  chunkSize = 800,
  chunkOverlap = 150,
  provider,
}) {
  if (!text || !String(text).trim()) {
    throw new Error('Cannot ingest empty document text.');
  }

  const resolvedDocId =
    docId || `doc_${crypto.createHash('sha1').update(`${sourceName}:${text.slice(0, 200)}`).digest('hex').slice(0, 12)}`;

  const chunks = chunkDocument(text, { chunkSize, chunkOverlap });
  if (chunks.length === 0) {
    throw new Error('Document produced zero chunks.');
  }

  // Generate embeddings in batches of 20
  const batchSize = 20;
  const allEmbeddings = [];
  let embeddingModel = '';
  let embeddingWarning = null;

  for (let i = 0; i < chunks.length; i += batchSize) {
    const slice = chunks.slice(i, i + batchSize).map((c) => c.content);
    try {
      const res = await embedTexts(slice, { provider });
      embeddingModel = res.model || embeddingModel;
      allEmbeddings.push(...(res.embeddings || []));
    } catch (err) {
      embeddingWarning = `Embedding skipped (${err.message}); keyword/hybrid fallback active.`;
      console.warn(`[RAG Ingest] ${embeddingWarning}`);
      for (let j = 0; j < slice.length; j++) {
        allEmbeddings.push([]);
      }
    }
  }

  // Replace existing chunks for this docId atomically
  await KnowledgeChunk.deleteMany({ docId: resolvedDocId });

  const docs = chunks.map((chunk, idx) => ({
    docId: resolvedDocId,
    sourceName: sourceName || resolvedDocId,
    sourceType,
    category,
    chunkIndex: chunk.chunkIndex,
    section: chunk.section,
    content: chunk.content,
    embedding: Array.isArray(allEmbeddings[idx]) ? allEmbeddings[idx] : [],
    embeddingModel,
    metadata: {
      ...metadata,
      tags: Array.isArray(metadata.tags) ? metadata.tags : [],
    },
  }));

  await KnowledgeChunk.insertMany(docs);

  const embeddedCount = docs.filter((d) => d.embedding.length > 0).length;
  return {
    success: true,
    docId: resolvedDocId,
    sourceName: sourceName || resolvedDocId,
    chunksStored: docs.length,
    embeddedCount,
    embeddingModel,
    warning: embeddingWarning,
  };
}

/**
 * Ingest an uploaded PDF buffer into KnowledgeChunk collection.
 */
async function ingestPDFBuffer({ buffer, docId, sourceName, category = 'Policy', metadata = {}, provider }) {
  const text = await extractPdfText(buffer);
  if (!text.trim()) {
    throw new Error('No extractable text found in PDF.');
  }
  return ingestText({
    docId,
    sourceName: sourceName || 'uploaded-handbook.pdf',
    sourceType: 'pdf',
    category,
    text,
    metadata,
    provider,
  });
}

/**
 * Sync existing MongoDB Hazard documents into KnowledgeChunk so hybrid RAG
 * can retrieve live civic reports alongside municipal policies.
 */
async function syncHazardsToKnowledgeBase({ limit = 100, provider } = {}) {
  const hazards = await Hazard.find({}).sort({ updatedAt: -1 }).limit(limit).lean();
  let synced = 0;

  for (const h of hazards) {
    const docId = `hazard_${h._id.toString()}`;
    const updatesText = (h.updates || [])
      .slice(0, 3)
      .map((u) => `- [${u.status}] ${u.comment} (by ${u.updatedBy || 'Authority'})`)
      .join('\n');

    const text = `## Civic Hazard Report: ${h.title}
Category: ${h.category} | Priority: ${h.priority} | Status: ${h.status}
Location: ${h.location || h.locationName || 'Unspecified'} (lat: ${h.lat}, lng: ${h.lng})
Reported By: ${h.reportedBy} | Upvotes: ${h.upvotes || 0} | Urgency Score: ${h.urgencyScore || 0}
Description: ${h.description}
${updatesText ? `Official Updates:\n${updatesText}` : ''}`;

    await ingestText({
      docId,
      sourceName: `Hazard #${h._id.toString().slice(-6)}: ${h.title}`,
      sourceType: 'hazard',
      category: h.category || 'Others',
      text,
      metadata: {
        hazardId: h._id.toString(),
        status: h.status,
        priority: h.priority,
        location: h.location || h.locationName || '',
        tags: h.aiTags || [],
      },
      chunkSize: 1000,
      chunkOverlap: 100,
      provider,
    });
    synced++;
  }

  return { success: true, hazardsSynced: synced };
}

module.exports = {
  extractPdfText,
  ingestText,
  ingestPDFBuffer,
  syncHazardsToKnowledgeBase,
};
