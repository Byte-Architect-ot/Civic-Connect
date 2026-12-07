const { generateText, estimateTokens } = require('./llmRouter');

/**
 * Sliding-window + Rolling Summarization Context Window Manager.
 * Ensures long multi-turn conversations remain safely within model context budgets
 * while preserving system instructions, rolling conversation summary, and recent turns.
 */

const DEFAULT_MAX_CONTEXT_TOKENS = parseInt(process.env.CHAT_MAX_CONTEXT_TOKENS || '6000', 10);
const DEFAULT_WINDOW_SIZE = parseInt(process.env.CHAT_SLIDING_WINDOW || '10', 10);

/**
 * Compact older messages into thread.rollingSummary when history exceeds the sliding window
 * or estimated token budget.
 */
async function buildContextWindow({
  thread,
  systemPrompt,
  maxContextTokens = DEFAULT_MAX_CONTEXT_TOKENS,
  windowSize = DEFAULT_WINDOW_SIZE,
  provider,
}) {
  const allMessages = (thread?.messages || []).filter((m) => m.role !== 'system');
  const systemTokens = estimateTokens(systemPrompt);
  let rollingSummary = thread?.rollingSummary || '';
  let summaryUpToIndex = thread?.summaryUpToIndex || 0;

  // Determine how many recent messages to keep verbatim
  const totalCount = allMessages.length;
  const keepFrom = Math.max(summaryUpToIndex, totalCount - windowSize);

  // If there are unsummarized older messages before keepFrom, summarize them
  if (keepFrom > summaryUpToIndex && keepFrom - summaryUpToIndex >= 4) {
    const sliceToCompress = allMessages.slice(summaryUpToIndex, keepFrom);
    const transcript = sliceToCompress
      .map((m) => `${m.role.toUpperCase()}${m.toolName ? `(${m.toolName})` : ''}: ${String(m.content || '').slice(0, 600)}`)
      .join('\n');

    try {
      const summaryPrompt = `Summarize the following earlier conversation turns concisely for long-term memory. Preserve key user intents, civic issue IDs, locations, categories, and confirmed facts. Do not invent details.

Existing summary:
${rollingSummary || 'None'}

New turns to fold in:
${transcript}

Concise updated summary (max 150 words):`;

      const res = await generateText({
        provider,
        prompt: summaryPrompt,
        temperature: 0.1,
        maxTokens: 240,
      });
      if (res?.text?.trim()) {
        rollingSummary = res.text.trim();
        summaryUpToIndex = keepFrom;
        if (thread) {
          thread.rollingSummary = rollingSummary;
          thread.summaryUpToIndex = summaryUpToIndex;
        }
      }
    } catch (err) {
      // Non-fatal fallback: deterministic extractive truncation if LLM summary fails
      const fallbackNotes = sliceToCompress
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => `${m.role}: ${String(m.content || '').slice(0, 100)}`)
        .join(' | ');
      rollingSummary = [rollingSummary, fallbackNotes].filter(Boolean).join(' | ').slice(-1200);
      summaryUpToIndex = keepFrom;
      if (thread) {
        thread.rollingSummary = rollingSummary;
        thread.summaryUpToIndex = summaryUpToIndex;
      }
    }
  }

  // Select recent messages while respecting maxContextTokens
  const recentCandidates = allMessages.slice(summaryUpToIndex);
  const selectedRecent = [];
  let runningTokens = systemTokens + estimateTokens(rollingSummary);

  for (let i = recentCandidates.length - 1; i >= 0; i--) {
    const msg = recentCandidates[i];
    const content =
      msg.role === 'tool' && String(msg.content || '').length > 1200
        ? `${String(msg.content).slice(0, 1200)}\n...[truncated tool output]`
        : String(msg.content || '');
    const msgTokens = estimateTokens(content) + 8;
    if (runningTokens + msgTokens > maxContextTokens && selectedRecent.length > 0) {
      break;
    }
    runningTokens += msgTokens;
    selectedRecent.unshift({
      role: msg.role,
      content,
      toolName: msg.toolName || undefined,
    });
  }

  const finalSystem = rollingSummary
    ? `${systemPrompt}\n\n[CONVERSATION MEMORY SUMMARY]\n${rollingSummary}`
    : systemPrompt;

  return {
    messages: [{ role: 'system', content: finalSystem }, ...selectedRecent],
    rollingSummary,
    summaryUpToIndex,
    estimatedTokens: runningTokens,
    droppedCount: Math.max(0, allMessages.length - selectedRecent.length),
  };
}

module.exports = {
  buildContextWindow,
  DEFAULT_MAX_CONTEXT_TOKENS,
  DEFAULT_WINDOW_SIZE,
};
