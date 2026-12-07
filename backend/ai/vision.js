const { z } = require('zod');
const { generateStructured, CivicCategoryEnum, CivicPriorityEnum } = require('./structured');
const { hybridRetrieve } = require('./rag/retriever');

const HazardVisionSchema = z.object({
  isCivicHazard: z.boolean(),
  detectedIssue: z.string().min(3),
  category: CivicCategoryEnum,
  priority: CivicPriorityEnum,
  suggestedTitle: z.string().min(5).max(120),
  visualDescription: z.string().min(10).max(600),
  safetyHazards: z.array(z.string()).default([]),
  recommendedAction: z.string(),
  confidence: z.number().min(0).max(1),
});

/**
 * Analyze an uploaded image (civic hazard photo, screenshot, or municipal receipt)
 * using Gemini Vision (or multimodal Ollama fallback) with Zod structured output,
 * and optionally run Hybrid RAG lookup using the extracted visual description.
 */
async function analyzeUploadedImage({
  buffer,
  mimeType = 'image/jpeg',
  userPrompt = 'Analyze this image for civic infrastructure hazards, safety risks, or relevant municipal details.',
  triggerRagSearch = true,
  provider,
}) {
  if (!buffer || !Buffer.isBuffer(buffer)) {
    throw new Error('Valid image buffer is required.');
  }

  const dataBase64 = buffer.toString('base64');

  const { data: visionAnalysis, usage } = await generateStructured({
    schema: HazardVisionSchema,
    provider,
    useVisionModel: true,
    systemPrompt:
      'You are Setu Vision, a municipal inspection AI for NagrikSetu. Inspect the uploaded photo/screenshot carefully and output strictly structured JSON describing what is visible, the civic category, priority, and any immediate safety hazards.',
    prompt: userPrompt,
    images: [{ dataBase64, mimeType }],
    temperature: 0.1,
    maxTokens: 900,
  });

  let relatedKnowledge = [];
  if (triggerRagSearch) {
    const ragQuery = `${visionAnalysis.category} ${visionAnalysis.detectedIssue} ${visionAnalysis.visualDescription}`;
    try {
      relatedKnowledge = await hybridRetrieve(ragQuery, {
        topK: 3,
        useLlmReranker: false,
        provider,
      });
    } catch (err) {
      console.warn('[Vision RAG] Related lookup failed:', err.message);
    }
  }

  return {
    analysis: visionAnalysis,
    relatedKnowledge,
    usage,
  };
}

module.exports = {
  HazardVisionSchema,
  analyzeUploadedImage,
};
