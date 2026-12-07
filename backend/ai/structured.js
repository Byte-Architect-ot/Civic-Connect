const { z } = require('zod');
const { generateText } = require('./llmRouter');

/**
 * Schema-validated Structured Output Generator.
 * Converts Zod schemas to JSON Schema (z.toJSONSchema), enforces schema at the provider level
 * (Gemini responseJsonSchema / Ollama format), and validates via schema.safeParse().
 */
async function generateStructured({
  schema,
  prompt,
  systemPrompt,
  messages = [],
  images = [],
  provider,
  model,
  temperature = 0.1,
  maxTokens = 1024,
  useVisionModel = false,
}) {
  if (!schema) throw new Error('A Zod schema is required for generateStructured.');

  const jsonSchema = z.toJSONSchema(schema);
  const effectiveSystem = [
    systemPrompt || 'Return only a valid JSON object matching the required schema.',
    'Do not include markdown code fences or commentary outside JSON.',
  ].join('\n');

  const firstAttempt = await generateText({
    provider,
    model,
    systemPrompt: effectiveSystem,
    messages,
    prompt,
    images,
    temperature,
    maxTokens,
    jsonSchema,
    useVisionModel,
  });

  const tryParse = (raw) => {
    const trimmed = String(raw || '').trim();
    const obj = JSON.parse(trimmed);
    return schema.safeParse(obj);
  };

  try {
    const parsed = tryParse(firstAttempt.text);
    if (parsed.success) {
      return {
        data: parsed.data,
        usage: {
          provider: firstAttempt.provider,
          model: firstAttempt.model,
          latencyMs: firstAttempt.latencyMs,
          inputTokens: firstAttempt.inputTokens,
          outputTokens: firstAttempt.outputTokens,
          totalTokens: firstAttempt.totalTokens,
        },
      };
    }
    throw new Error(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  } catch (err) {
    // One schema-guided repair pass (still validated strictly by Zod, never regex extraction)
    const repairAttempt = await generateText({
      provider,
      model,
      systemPrompt: effectiveSystem,
      prompt: `Your previous JSON output failed schema validation (${err.message}).
Original request: ${prompt || 'Produce structured output'}
Previous invalid output: ${firstAttempt.text}

Return corrected JSON strictly conforming to the schema.`,
      temperature: 0,
      maxTokens,
      jsonSchema,
    });

    const repaired = tryParse(repairAttempt.text);
    if (!repaired.success) {
      throw new Error(
        `Structured output validation failed after repair: ${repaired.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`
      );
    }

    return {
      data: repaired.data,
      usage: {
        provider: repairAttempt.provider,
        model: repairAttempt.model,
        latencyMs: firstAttempt.latencyMs + repairAttempt.latencyMs,
        inputTokens: firstAttempt.inputTokens + repairAttempt.inputTokens,
        outputTokens: firstAttempt.outputTokens + repairAttempt.outputTokens,
        totalTokens: firstAttempt.totalTokens + repairAttempt.totalTokens,
      },
    };
  }
}

// ── NagrikSetu Domain Zod Schemas ────────────────────────────────────────────

const CivicCategoryEnum = z.enum([
  'Roads',
  'Garbage',
  'Water',
  'Electricity',
  'Public Health',
  'Others',
]);

const CivicPriorityEnum = z.enum(['Low', 'Medium', 'High', 'Critical']);

const CivicTriageSchema = z.object({
  title: z.string().min(5).max(140),
  category: CivicCategoryEnum,
  priority: CivicPriorityEnum,
  summary: z.string().min(10).max(500),
  locationHint: z.string().default(''),
  safetyRisk: z.string().default('Low immediate risk'),
  recommendedDepartment: z.string(),
  confidence: z.number().min(0).max(1),
});

const UiActionPayloadSchema = z.object({
  intent: z.enum(['qa', 'filter_issues', 'open_report_form', 'check_status', 'analyze_image']),
  actionType: z.enum(['none', 'apply_filters', 'navigate_view', 'prefill_report']),
  filters: z
    .object({
      category: z.enum(['All', 'Roads', 'Garbage', 'Water', 'Electricity', 'Public Health', 'Others']).optional(),
      status: z.enum(['All', 'Pending', 'In Progress', 'Resolved', 'Rejected']).optional(),
      priority: z.enum(['All', 'Low', 'Medium', 'High', 'Critical']).optional(),
    })
    .optional(),
  reply: z.string(),
});

async function triageCivicIssueText(rawText, options = {}) {
  return generateStructured({
    schema: CivicTriageSchema,
    systemPrompt:
      'You are a municipal civic triage classifier for NagrikSetu. Map the citizen report into the exact civic category, priority, department, and concise title.',
    prompt: `Classify and extract structured fields from this citizen civic report:\n\n${rawText}`,
    ...options,
  });
}

module.exports = {
  generateStructured,
  CivicCategoryEnum,
  CivicPriorityEnum,
  CivicTriageSchema,
  UiActionPayloadSchema,
  triageCivicIssueText,
};
