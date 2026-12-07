const { z } = require('zod');
const { McpServer, ResourceTemplate } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js');
const Hazard = require('../models/Hazard');
const KnowledgeChunk = require('../models/KnowledgeChunk');
const { hybridRetrieve } = require('../ai/rag/retriever');
const { triageCivicIssueText } = require('../ai/structured');
const { getRouterStatus } = require('../ai/llmRouter');

/**
 * Create and configure the NagrikSetu MCP Server instance
 * exposing Tools, Resources (app://...), and Prompts.
 */
function createNagrikSetuMcpServer() {
  const server = new McpServer({
    name: 'nagriksetu-mcp-server',
    version: '1.0.0',
  });

  // ── 1. MCP Tools (Zod Input Schemas) ────────────────────────────────────────
  server.registerTool(
    'mcp_query_hazards',
    {
      title: 'Query Civic Hazards',
      description: 'Query reported NagrikSetu civic hazards by category, status, priority, or keyword.',
      inputSchema: {
        category: z.enum(['All', 'Roads', 'Garbage', 'Water', 'Electricity', 'Public Health', 'Others']).optional(),
        status: z.enum(['All', 'Pending', 'In Progress', 'Resolved', 'Rejected']).optional(),
        priority: z.enum(['All', 'Low', 'Medium', 'High', 'Critical']).optional(),
        limit: z.number().int().min(1).max(25).optional(),
      },
    },
    async ({ category = 'All', status = 'All', priority = 'All', limit = 5 }) => {
      const filter = {};
      if (category !== 'All') filter.category = category;
      if (status !== 'All') filter.status = status;
      if (priority !== 'All') filter.priority = priority;

      const hazards = await Hazard.find(filter)
        .sort({ urgencyScore: -1, createdAt: -1 })
        .limit(limit)
        .select('title category status priority location upvotes urgencyScore createdAt')
        .lean();

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                count: hazards.length,
                hazards: hazards.map((h) => ({
                  id: h._id.toString(),
                  title: h.title,
                  category: h.category,
                  status: h.status,
                  priority: h.priority,
                  location: h.location,
                  upvotes: h.upvotes,
                  urgencyScore: h.urgencyScore,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    'mcp_hazard_analytics',
    {
      title: 'Civic Hazard Analytics',
      description: 'Compute live aggregate statistics across NagrikSetu civic issues by status and category.',
      inputSchema: {},
    },
    async () => {
      const [total, byStatus, byCategory] = await Promise.all([
        Hazard.countDocuments({}),
        Hazard.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
        Hazard.aggregate([{ $group: { _id: '$category', count: { $sum: 1 } } }]),
      ]);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                totalHazards: total,
                byStatus: byStatus.reduce((acc, s) => ({ ...acc, [s._id]: s.count }), {}),
                byCategory: byCategory.reduce((acc, c) => ({ ...acc, [c._id]: c.count }), {}),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    'mcp_search_civic_kb',
    {
      title: 'Search Civic Knowledge Base',
      description: 'Run Hybrid RAG retrieval over NagrikSetu SLAs, citizen guides, and indexed reports.',
      inputSchema: {
        query: z.string().min(2),
        topK: z.number().int().min(1).max(8).optional(),
      },
    },
    async ({ query, topK = 4 }) => {
      const chunks = await hybridRetrieve(query, { topK, useLlmReranker: false });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                query,
                retrievedDocIds: chunks.map((c) => c.docId),
                results: chunks.map((c) => ({
                  citation: c.citation,
                  sourceName: c.sourceName,
                  section: c.section,
                  rrfScore: c.rrfScore,
                  content: c.content,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    'mcp_triage_issue',
    {
      title: 'Triage Civic Issue Text',
      description: 'Classify raw citizen issue description into structured category, priority, and department.',
      inputSchema: {
        description: z.string().min(5),
      },
    },
    async ({ description }) => {
      const result = await triageCivicIssueText(description);
      return {
        content: [{ type: 'text', text: JSON.stringify(result.data, null, 2) }],
      };
    }
  );

  // ── 2. MCP Resources (app://... URIs) ───────────────────────────────────────
  server.registerResource(
    'hazard-schema',
    'app://schemas/hazard',
    {
      title: 'Hazard Mongoose Schema',
      description: 'Live field definitions and enum constraints for the NagrikSetu Hazard model.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const paths = {};
      for (const [key, schemaType] of Object.entries(Hazard.schema.paths)) {
        paths[key] = {
          instance: schemaType.instance,
          enumValues: schemaType.enumValues?.length ? schemaType.enumValues : undefined,
          required: Boolean(schemaType.isRequired),
        };
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ model: 'Hazard', fields: paths }, null, 2),
          },
        ],
      };
    }
  );

  server.registerResource(
    'platform-status',
    'app://status/platform',
    {
      title: 'NagrikSetu Platform Status',
      description: 'Live database metrics, knowledge chunk counts, and active free LLM router status.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const [hazardCount, pendingCount, kbChunks, routerStatus] = await Promise.all([
        Hazard.countDocuments({}).catch(() => 0),
        Hazard.countDocuments({ status: 'Pending' }).catch(() => 0),
        KnowledgeChunk.countDocuments({}).catch(() => 0),
        getRouterStatus(),
      ]);

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                service: 'NagrikSetu GenAI Backend',
                timestamp: new Date().toISOString(),
                stats: { hazardCount, pendingCount, knowledgeChunkCount: kbChunks },
                llmRouter: routerStatus,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    'hazard-by-id',
    new ResourceTemplate('app://hazards/{hazardId}', { list: undefined }),
    {
      title: 'Civic Hazard Record',
      description: 'Fetch live details of a specific NagrikSetu hazard report by ID.',
      mimeType: 'application/json',
    },
    async (uri, { hazardId }) => {
      const hazard = await Hazard.findById(hazardId).lean();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(hazard || { error: 'Hazard not found' }, null, 2),
          },
        ],
      };
    }
  );

  // ── 3. MCP Prompts ──────────────────────────────────────────────────────────
  server.registerPrompt(
    'civic_triage_prompt',
    {
      title: 'Civic Issue Triage Prompt',
      description: 'Reusable prompt template for triaging a citizen complaint against NagrikSetu SLA rules.',
      argsSchema: {
        complaint: z.string(),
        location: z.string().optional(),
      },
    },
    ({ complaint, location = 'Unspecified' }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Triage the following NagrikSetu citizen report.
Location: ${location}
Complaint: ${complaint}

Identify: (1) Category (Roads, Garbage, Water, Electricity, Public Health, Others), (2) Priority (Low, Medium, High, Critical), (3) Responsible Municipal Wing, and (4) Immediate citizen safety advice.`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    'authority_resolution_brief',
    {
      title: 'Municipal Authority Resolution Brief',
      description: 'Template for municipal staff drafting an official citizen-facing status update.',
      argsSchema: {
        hazardTitle: z.string(),
        newStatus: z.enum(['Pending', 'In Progress', 'Resolved', 'Rejected']),
        actionTaken: z.string(),
      },
    },
    ({ hazardTitle, newStatus, actionTaken }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Draft a concise, transparent municipal update for the civic report "${hazardTitle}".
Updated Status: ${newStatus}
Field Action Taken: ${actionTaken}

Keep the tone respectful, factual, and citizen-friendly.`,
          },
        },
      ],
    })
  );

  return server;
}

/**
 * Mount MCP SSE endpoints onto an Express router (/sse and /messages).
 */
function attachMcpSseRoutes(router) {
  const transports = new Map();

  router.get('/sse', async (req, res) => {
    const server = createNagrikSetuMcpServer();
    const transport = new SSEServerTransport('/api/ai/mcp/messages', res);
    transports.set(transport.sessionId, { transport, server });

    res.on('close', () => {
      transports.delete(transport.sessionId);
      server.close().catch(() => {});
    });

    await server.connect(transport);
  });

  router.post('/messages', async (req, res) => {
    const sessionId = req.query.sessionId;
    const session = transports.get(sessionId);
    if (!session) {
      return res.status(404).json({ error: 'Unknown MCP SSE sessionId' });
    }
    await session.transport.handlePostMessage(req, res, req.body);
  });
}

// Standalone stdio runner: `node backend/mcp/server.js --stdio`
if (require.main === module) {
  (async () => {
    const path = require('path');
    require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
    const mongoose = require('mongoose');
    if (process.env.MONGODB_URI) {
      await mongoose.connect(process.env.MONGODB_URI).catch((e) => {
        console.error('[MCP Stdio] MongoDB connection warning:', e.message);
      });
    }
    const server = createNagrikSetuMcpServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('[MCP] NagrikSetu MCP Server running over stdio');
  })();
}

module.exports = {
  createNagrikSetuMcpServer,
  attachMcpSseRoutes,
};
