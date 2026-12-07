const mongoose = require('mongoose');

const agentStepSchema = new mongoose.Schema(
  {
    stepNumber: { type: Number, required: true },
    phase: {
      type: String,
      enum: ['plan', 'decide', 'act', 'observe', 'hitl_pause', 'answer'],
      required: true,
    },
    thought: { type: String, default: '' },
    toolName: { type: String, default: '' },
    toolArgs: { type: mongoose.Schema.Types.Mixed, default: null },
    observation: { type: String, default: '' },
    durationMs: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const agentRunSchema = new mongoose.Schema(
  {
    runId: { type: String, required: true, unique: true, index: true },
    threadId: { type: mongoose.Schema.Types.ObjectId, ref: 'ChatThread', default: null },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    userRole: { type: String, default: 'guest' },
    goal: { type: String, required: true },
    status: {
      type: String,
      enum: ['running', 'awaiting_hitl', 'completed', 'failed', 'cancelled'],
      default: 'running',
      index: true,
    },
    currentStep: { type: Number, default: 0 },
    maxSteps: { type: Number, default: 6 },
    plan: { type: String, default: '' },
    scratchpadMessages: { type: [mongoose.Schema.Types.Mixed], default: [] },
    steps: [agentStepSchema],
    pendingHitl: {
      toolName: { type: String, default: '' },
      toolArgs: { type: mongoose.Schema.Types.Mixed, default: null },
      reason: { type: String, default: '' },
      requestedAt: { type: Date },
    },
    finalAnswer: { type: String, default: '' },
    retrievedDocIds: { type: [String], default: [] },
    guardrailFlags: { type: [String], default: [] },
    error: { type: String, default: '' },
  },
  { timestamps: true }
);

module.exports = mongoose.model('AgentRun', agentRunSchema);
