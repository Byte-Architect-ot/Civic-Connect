const mongoose = require('mongoose');

const chatMessageSchema = new mongoose.Schema(
  {
    role: {
      type: String,
      enum: ['system', 'user', 'assistant', 'tool'],
      required: true,
    },
    content: { type: String, default: '' },
    toolName: { type: String, default: '' },
    toolCallId: { type: String, default: '' },
    toolCalls: [
      {
        name: String,
        arguments: mongoose.Schema.Types.Mixed,
        status: String,
        resultSummary: String,
      },
    ],
    citations: [
      {
        docId: String,
        sourceName: String,
        chunkIndex: Number,
        score: Number,
        snippet: String,
      },
    ],
    imageMeta: {
      mimeType: String,
      fileName: String,
      analysisSummary: String,
    },
    metrics: {
      provider: String,
      model: String,
      ttftMs: Number,
      latencyMs: Number,
      inputTokens: Number,
      outputTokens: Number,
    },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const chatThreadSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    guestSessionId: { type: String, default: '', index: true },
    title: { type: String, default: 'New Conversation with Setu' },
    rollingSummary: { type: String, default: '' },
    summaryUpToIndex: { type: Number, default: 0 },
    messages: [chatMessageSchema],
    totalTokens: { type: Number, default: 0 },
    mode: { type: String, enum: ['rag', 'agent'], default: 'agent' },
  },
  { timestamps: true }
);

chatThreadSchema.set('toJSON', {
  virtuals: true,
  transform: function (doc, ret) {
    ret.id = ret._id.toString();
    delete ret.__v;
    return ret;
  },
});

module.exports = mongoose.model('ChatThread', chatThreadSchema);
