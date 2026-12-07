const crypto = require('crypto');
const { z } = require('zod');
const AgentRun = require('../../models/AgentRun');
const { generateText } = require('../llmRouter');
const { generateStructured } = require('../structured');
const { BUILTIN_TOOLS } = require('./tools');
const {
  ANTI_INJECTION_SYSTEM_DIRECTIVE,
  detectPromptInjection,
  wrapUntrustedData,
  compactToolOutput,
} = require('./guardrails');

const MAX_AGENT_STEPS = parseInt(process.env.AGENT_MAX_STEPS || '6', 10);

const AgentDecisionSchema = z.object({
  thought: z.string().min(2),
  action: z.enum(['call_tool', 'final_answer']),
  toolName: z.string().optional().default(''),
  toolArgsJson: z.string().optional().default('{}'),
  finalAnswer: z.string().optional().default(''),
});

/**
 * Build merged tool catalog combining built-in domain/sandbox tools
 * and dynamically discovered MCP tools (if available).
 */
async function getAvailableTools() {
  const catalog = { ...BUILTIN_TOOLS };

  // Dynamically discover MCP tools via Pillar 6 MCP client helper
  try {
    const { listMcpToolsAsAgentTools } = require('../../mcp/client');
    const mcpTools = await listMcpToolsAsAgentTools();
    for (const tool of mcpTools) {
      if (!catalog[tool.name]) {
        catalog[tool.name] = tool;
      }
    }
  } catch (err) {
    // MCP discovery is additive; never crash the agent if MCP client isn't ready
  }

  return catalog;
}

function formatToolCatalogForPrompt(catalog) {
  return Object.values(catalog)
    .map((t) => {
      const schemaDesc = t.jsonSchema
        ? JSON.stringify(t.jsonSchema)
        : t.schema
        ? JSON.stringify(z.toJSONSchema(t.schema))
        : '{}';
      return `- ${t.name}${t.requiresHitl ? ' [HITL_REQUIRED]' : ''}: ${t.description}\n  Args JSON Schema: ${schemaDesc}`;
    })
    .join('\n');
}

/**
 * Execute the bounded Plan -> Decide -> Act -> Observe agent loop with MongoDB checkpointing.
 */
async function continueAgentLoop({ runDoc, userContext, onEvent = () => {}, provider }) {
  const catalog = await getAvailableTools();
  const toolCatalogText = formatToolCatalogForPrompt(catalog);
  const retrievedDocIds = new Set(runDoc.retrievedDocIds || []);
  const executedToolCalls = [];

  const systemPrompt = `You are Setu, the autonomous AI Agent for NagrikSetu (Civic Issue Tracking Platform).
${ANTI_INJECTION_SYSTEM_DIRECTIVE}

Authenticated User Context (trusted, from Express JWT):
- userId: ${userContext?.id || 'anonymous'}
- role: ${userContext?.role || 'guest'}

Available Tools:
${toolCatalogText}

Instructions:
- Follow Plan -> Decide -> Act -> Observe.
- If the user asks about municipal rules, SLAs, safety, or how to use NagrikSetu, call "search_knowledge_base" first and cite sources like [docId#chunkIndex].
- If the user asks about live reported issues or their own reports, call "search_civic_hazards" or "get_my_hazard_stats".
- When calling a tool, set action="call_tool", toolName to the exact tool name, and toolArgsJson to a valid JSON string matching that tool's Args JSON Schema.
- When you have enough verified observations to answer accurately, set action="final_answer" and provide a clear, helpful Markdown response in finalAnswer.`;

  // Step 0: Record Plan phase (use fast heuristic for short greetings/queries to save LLM calls & avoid free-tier 429s)
  if (runDoc.currentStep === 0 && !runDoc.plan) {
    onEvent({ type: 'agent_step', phase: 'plan', step: 0, message: 'Planning approach for goal...' });
    if (String(runDoc.goal || '').trim().length < 35) {
      runDoc.plan = 'Respond directly if conversational, or run the single best civic tool if data lookup is needed.';
    } else {
      try {
        const planRes = await generateText({
          provider,
          systemPrompt: 'Write a 1-sentence execution plan listing which tools (if any) are needed. Be concise.',
          prompt: `User Goal: ${runDoc.goal}\nUser Role: ${userContext?.role || 'guest'}`,
          temperature: 0.1,
          maxTokens: 100,
        });
        runDoc.plan = planRes.text.trim();
      } catch {
        runDoc.plan = 'Inspect relevant civic knowledge or hazard records and synthesize a grounded answer.';
      }
    }
    runDoc.steps.push({
      stepNumber: 0,
      phase: 'plan',
      thought: runDoc.plan,
    });
    await runDoc.save();
  }

  while (runDoc.currentStep < runDoc.maxSteps) {
    const stepNum = runDoc.currentStep + 1;
    onEvent({ type: 'agent_step', phase: 'decide', step: stepNum, message: `Step ${stepNum}: Deciding next action...` });

    const { data: decision } = await generateStructured({
      schema: AgentDecisionSchema,
      provider,
      systemPrompt,
      messages: runDoc.scratchpadMessages,
      prompt: `Plan: ${runDoc.plan}\nCurrent Step: ${stepNum}/${runDoc.maxSteps}. Decide the next action (call_tool or final_answer).`,
      temperature: 0.1,
      maxTokens: 900,
    });

    if (decision.action === 'final_answer' || !decision.toolName) {
      const answerText = decision.finalAnswer || decision.thought || 'I have completed your request.';
      runDoc.steps.push({
        stepNumber: stepNum,
        phase: 'answer',
        thought: decision.thought,
        observation: 'Produced final response.',
      });
      runDoc.currentStep = stepNum;
      runDoc.status = 'completed';
      runDoc.finalAnswer = answerText;
      runDoc.retrievedDocIds = Array.from(retrievedDocIds);
      await runDoc.save();

      return {
        status: 'completed',
        runId: runDoc.runId,
        finalAnswer: answerText,
        steps: runDoc.steps,
        retrievedDocIds: runDoc.retrievedDocIds,
        toolCalls: executedToolCalls,
        guardrailFlags: runDoc.guardrailFlags,
      };
    }

    // Validate tool existence & arguments
    const tool = catalog[decision.toolName];
    if (!tool) {
      const errMsg = `Tool "${decision.toolName}" does not exist. Choose a valid tool or return final_answer.`;
      runDoc.scratchpadMessages.push({ role: 'assistant', content: `Tried unknown tool: ${decision.toolName}` });
      runDoc.scratchpadMessages.push({ role: 'user', content: wrapUntrustedData('tool_error', errMsg) });
      runDoc.currentStep = stepNum;
      await runDoc.save();
      continue;
    }

    let parsedArgs = {};
    try {
      parsedArgs = decision.toolArgsJson ? JSON.parse(decision.toolArgsJson) : {};
    } catch (e) {
      const errMsg = `Invalid JSON in toolArgsJson: ${e.message}`;
      runDoc.scratchpadMessages.push({ role: 'user', content: wrapUntrustedData('tool_error', errMsg) });
      runDoc.currentStep = stepNum;
      await runDoc.save();
      continue;
    }

    if (tool.schema) {
      const validated = tool.schema.safeParse(parsedArgs);
      if (!validated.success) {
        const errMsg = `Tool argument validation failed for ${tool.name}: ${validated.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`;
        runDoc.scratchpadMessages.push({ role: 'user', content: wrapUntrustedData('tool_error', errMsg) });
        runDoc.currentStep = stepNum;
        await runDoc.save();
        continue;
      }
      parsedArgs = validated.data;
    }

    // HITL Check: Pause & checkpoint in MongoDB before executing mutating/destructive tools
    if (tool.requiresHitl) {
      runDoc.status = 'awaiting_hitl';
      runDoc.currentStep = stepNum;
      runDoc.pendingHitl = {
        toolName: tool.name,
        toolArgs: parsedArgs,
        reason: decision.thought,
        requestedAt: new Date(),
      };
      runDoc.steps.push({
        stepNumber: stepNum,
        phase: 'hitl_pause',
        thought: decision.thought,
        toolName: tool.name,
        toolArgs: parsedArgs,
        observation: 'Paused awaiting Human-in-the-Loop approval.',
      });
      await runDoc.save();

      onEvent({
        type: 'hitl_required',
        runId: runDoc.runId,
        toolName: tool.name,
        toolArgs: parsedArgs,
        reason: decision.thought,
      });

      return {
        status: 'awaiting_hitl',
        runId: runDoc.runId,
        pendingHitl: runDoc.pendingHitl,
        steps: runDoc.steps,
        retrievedDocIds: Array.from(retrievedDocIds),
        toolCalls: executedToolCalls,
        guardrailFlags: runDoc.guardrailFlags,
      };
    }

    // Act -> Observe
    onEvent({ type: 'tool_start', step: stepNum, toolName: tool.name, arguments: parsedArgs });
    const toolStart = Date.now();
    let toolResult;
    let toolStatus = 'success';

    try {
      toolResult = await tool.execute(parsedArgs, { user: userContext, provider });
      if (Array.isArray(toolResult?.retrievedDocIds)) {
        toolResult.retrievedDocIds.forEach((id) => retrievedDocIds.add(id));
      }
    } catch (err) {
      toolStatus = 'error';
      toolResult = { error: err.message };
    }

    const durationMs = Date.now() - toolStart;
    const compacted = compactToolOutput(toolResult, 2400);

    executedToolCalls.push({
      name: tool.name,
      arguments: parsedArgs,
      status: toolStatus,
      durationMs,
    });

    runDoc.steps.push({
      stepNumber: stepNum,
      phase: 'observe',
      thought: decision.thought,
      toolName: tool.name,
      toolArgs: parsedArgs,
      observation: compacted.slice(0, 800),
      durationMs,
    });

    runDoc.scratchpadMessages.push({
      role: 'assistant',
      content: `Thought: ${decision.thought}\nAction: ${tool.name}(${JSON.stringify(parsedArgs)})`,
    });
    runDoc.scratchpadMessages.push({
      role: 'user',
      content: `Observation from ${tool.name}:\n${wrapUntrustedData(tool.name, compacted)}`,
    });

    runDoc.currentStep = stepNum;
    runDoc.retrievedDocIds = Array.from(retrievedDocIds);
    await runDoc.save();

    onEvent({
      type: 'tool_result',
      step: stepNum,
      toolName: tool.name,
      status: toolStatus,
      durationMs,
      summary: compacted.slice(0, 280),
    });
  }

  // Max-step boundary reached — synthesize best final answer from observations
  const fallbackPrompt = `You reached the maximum step limit (${runDoc.maxSteps}). Summarize what you found so far accurately without inventing unverified facts.`;
  const summaryRes = await generateText({
    provider,
    systemPrompt,
    messages: runDoc.scratchpadMessages,
    prompt: fallbackPrompt,
    temperature: 0.2,
    maxTokens: 700,
  });

  runDoc.status = 'completed';
  runDoc.finalAnswer = summaryRes.text;
  await runDoc.save();

  return {
    status: 'completed',
    runId: runDoc.runId,
    finalAnswer: summaryRes.text,
    steps: runDoc.steps,
    retrievedDocIds: Array.from(retrievedDocIds),
    toolCalls: executedToolCalls,
    guardrailFlags: runDoc.guardrailFlags,
  };
}

/**
 * Start a new checkpointed agent run.
 */
async function runAgent({
  goal,
  historyMessages = [],
  user = null,
  threadId = null,
  maxSteps = MAX_AGENT_STEPS,
  onEvent = () => {},
  provider,
}) {
  const injection = detectPromptInjection(goal);
  const runId = `run_${crypto.randomUUID()}`;

  const scratchpadMessages = [
    ...historyMessages.filter((m) => m.role === 'user' || m.role === 'assistant').slice(-6),
    { role: 'user', content: goal },
  ];

  const runDoc = await AgentRun.create({
    runId,
    threadId,
    userId: user?.id || null,
    userRole: user?.role || 'guest',
    goal,
    status: 'running',
    currentStep: 0,
    maxSteps,
    scratchpadMessages,
    guardrailFlags: injection.flags,
  });

  return continueAgentLoop({ runDoc, userContext: user, onEvent, provider });
}

/**
 * Resume an HITL-paused agent run after user approves or rejects the pending mutating tool.
 */
async function resolveHitlRun({ runId, approved, user, onEvent = () => {}, provider }) {
  const runDoc = await AgentRun.findOne({ runId });
  if (!runDoc) throw new Error('Agent run not found.');
  if (runDoc.status !== 'awaiting_hitl' || !runDoc.pendingHitl?.toolName) {
    throw new Error(`Agent run ${runId} is not awaiting HITL confirmation.`);
  }
  if (runDoc.userId && user?.id && runDoc.userId.toString() !== user.id && user.role !== 'admin') {
    throw new Error('Forbidden: you cannot confirm another user’s agent run.');
  }

  const { toolName, toolArgs } = runDoc.pendingHitl;
  const catalog = await getAvailableTools();
  const tool = catalog[toolName];

  let observationText;
  if (!approved) {
    observationText = `User REJECTED execution of mutating tool "${toolName}". Do not execute it; inform the user politely and offer alternatives.`;
    runDoc.steps.push({
      stepNumber: runDoc.currentStep,
      phase: 'observe',
      toolName,
      toolArgs,
      observation: 'Rejected by user (HITL).',
    });
  } else if (!tool) {
    observationText = `Tool "${toolName}" is no longer available.`;
  } else {
    const startMs = Date.now();
    try {
      const result = await tool.execute(toolArgs, { user, provider });
      observationText = compactToolOutput(result, 2400);
      runDoc.steps.push({
        stepNumber: runDoc.currentStep,
        phase: 'act',
        toolName,
        toolArgs,
        observation: observationText.slice(0, 800),
        durationMs: Date.now() - startMs,
      });
    } catch (err) {
      observationText = JSON.stringify({ error: err.message });
      runDoc.steps.push({
        stepNumber: runDoc.currentStep,
        phase: 'observe',
        toolName,
        toolArgs,
        observation: `Tool error: ${err.message}`,
        durationMs: Date.now() - startMs,
      });
    }
  }

  runDoc.pendingHitl = { toolName: '', toolArgs: null, reason: '' };
  runDoc.status = 'running';
  runDoc.scratchpadMessages.push({
    role: 'user',
    content: `HITL Resolution for ${toolName}:\n${wrapUntrustedData(toolName, observationText)}`,
  });
  await runDoc.save();

  return continueAgentLoop({ runDoc, userContext: user, onEvent, provider });
}

module.exports = {
  runAgent,
  resolveHitlRun,
  getAvailableTools,
  MAX_AGENT_STEPS,
};
