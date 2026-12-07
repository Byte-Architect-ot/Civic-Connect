const mongoose = require('mongoose');

const aiTraceSchema = new mongoose.Schema(
  {
    requestId: { type: String, required: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    threadId: { type: mongoose.Schema.Types.ObjectId, ref: 'ChatThread', default: null },
    route: { type: String, required: true, index: true },
    provider: { type: String, default: '' },
    model: { type: String, default: '' },
    prompt: { type: String, default: '' },
    retrievedDocIds: { type: [String], default: [] },
    toolCalls: [
      {
        name: String,
        arguments: mongoose.Schema.Types.Mixed,
        status: String,
        durationMs: Number,
      },
    ],
    rawOutput: { type: String, default: '' },
    ttftMs: { type: Number, default: 0 },
    latencyMs: { type: Number, default: 0 },
    tokenUsage: {
      inputTokens: { type: Number, default: 0 },
      outputTokens: { type: Number, default: 0 },
      totalTokens: { type: Number, default: 0 },
    },
    guardrailFlags: { type: [String], default: [] },
    status: { type: String, enum: ['success', 'hitl_paused', 'error'], default: 'success' },
    error: { type: String, default: '' },
  },
  { timestamps: true }
);

module.exports = mongoose.model('AiTrace', aiTraceSchema);
