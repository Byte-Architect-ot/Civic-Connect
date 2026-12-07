const mongoose = require('mongoose');

const knowledgeChunkSchema = new mongoose.Schema(
  {
    docId: { type: String, required: true, index: true },
    sourceName: { type: String, required: true },
    sourceType: {
      type: String,
      enum: ['pdf', 'markdown', 'policy', 'hazard', 'text'],
      default: 'text',
      index: true,
    },
    category: {
      type: String,
      default: 'General',
      index: true,
    },
    chunkIndex: { type: Number, required: true },
    section: { type: String, default: '' },
    content: { type: String, required: true },
    embedding: {
      type: [Number],
      default: [],
    },
    embeddingModel: { type: String, default: '' },
    metadata: {
      page: Number,
      tags: [String],
      hazardId: String,
      status: String,
      priority: String,
      location: String,
      authorityOnly: { type: Boolean, default: false },
    },
  },
  { timestamps: true }
);

// Text index for keyword search + RRF hybrid fusion
knowledgeChunkSchema.index({ content: 'text', sourceName: 'text', section: 'text' });
knowledgeChunkSchema.index({ docId: 1, chunkIndex: 1 }, { unique: true });

module.exports = mongoose.model('KnowledgeChunk', knowledgeChunkSchema);
