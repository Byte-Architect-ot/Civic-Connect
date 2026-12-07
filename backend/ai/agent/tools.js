const fs = require('fs');
const path = require('path');
const { z } = require('zod');
const Hazard = require('../../models/Hazard');
const User = require('../../models/User');
const { hybridRetrieve } = require('../rag/retriever');
const { triageCivicIssueText } = require('../structured');
const { SANDBOX_ROOT, resolveSandboxPath } = require('./guardrails');

function ensureSandboxRoot() {
  if (!fs.existsSync(SANDBOX_ROOT)) {
    fs.mkdirSync(SANDBOX_ROOT, { recursive: true });
  }
}

/**
 * Domain + Sandboxed Workspace Tools for NagrikSetu Agent Harness.
 * Every tool validates inputs with Zod and enforces Express-authenticated `context.user` authorization.
 */
const BUILTIN_TOOLS = {
  search_civic_hazards: {
    name: 'search_civic_hazards',
    description:
      'Search reported civic hazards in MongoDB by category, status, priority, or keyword. Returns matching reports with IDs, locations, upvotes, and urgency scores.',
    requiresHitl: false,
    schema: z.object({
      query: z.string().optional().default(''),
      category: z.enum(['All', 'Roads', 'Garbage', 'Water', 'Electricity', 'Public Health', 'Others']).optional().default('All'),
      status: z.enum(['All', 'Pending', 'In Progress', 'Resolved', 'Rejected']).optional().default('All'),
      priority: z.enum(['All', 'Low', 'Medium', 'High', 'Critical']).optional().default('All'),
      limit: z.number().int().min(1).max(20).optional().default(5),
    }),
    async execute(args) {
      const filter = {};
      if (args.category && args.category !== 'All') filter.category = args.category;
      if (args.status && args.status !== 'All') filter.status = args.status;
      if (args.priority && args.priority !== 'All') filter.priority = args.priority;
      if (args.query && args.query.trim()) {
        const safeRegex = args.query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.$or = [
          { title: { $regex: safeRegex, $options: 'i' } },
          { description: { $regex: safeRegex, $options: 'i' } },
          { location: { $regex: safeRegex, $options: 'i' } },
        ];
      }

      const docs = await Hazard.find(filter)
        .sort({ urgencyScore: -1, createdAt: -1 })
        .limit(args.limit)
        .select('title category status priority location upvotes urgencyScore clusterSize createdAt')
        .lean();

      return {
        count: docs.length,
        hazards: docs.map((d) => ({
          id: d._id.toString(),
          title: d.title,
          category: d.category,
          status: d.status,
          priority: d.priority,
          location: d.location,
          upvotes: d.upvotes,
          urgencyScore: d.urgencyScore,
          clusterSize: d.clusterSize,
          createdAt: d.createdAt,
        })),
      };
    },
  },

  get_my_hazard_stats: {
    name: 'get_my_hazard_stats',
    description:
      'Get summary counts and recent civic reports belonging strictly to the currently authenticated user.',
    requiresHitl: false,
    schema: z.object({
      limit: z.number().int().min(1).max(10).optional().default(5),
    }),
    async execute(args, context) {
      // Strictly enforce identity from Express auth middleware (never from LLM arguments)
      if (!context?.user?.id) {
        return { error: 'Authentication required to inspect your personal hazard reports.' };
      }
      const mine = await Hazard.find({ reportedByUserId: context.user.id })
        .sort({ createdAt: -1 })
        .limit(args.limit)
        .select('title category status priority location upvotes createdAt')
        .lean();

      const counts = await Hazard.aggregate([
        { $match: { reportedByUserId: new (require('mongoose').Types.ObjectId)(context.user.id) } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]);

      return {
        userId: context.user.id,
        statusBreakdown: counts.reduce((acc, row) => ({ ...acc, [row._id]: row.count }), {}),
        recentReports: mine.map((h) => ({
          id: h._id.toString(),
          title: h.title,
          category: h.category,
          status: h.status,
          priority: h.priority,
          location: h.location,
          upvotes: h.upvotes,
        })),
      };
    },
  },

  search_knowledge_base: {
    name: 'search_knowledge_base',
    description:
      'Run Hybrid RAG search (Vector + Keyword + RRF + Reranking) over NagrikSetu municipal SLAs, reporting guides, safety protocols, and indexed hazards.',
    requiresHitl: false,
    schema: z.object({
      query: z.string().min(2),
      category: z.string().optional(),
      topK: z.number().int().min(1).max(8).optional().default(4),
    }),
    async execute(args, context) {
      const results = await hybridRetrieve(args.query, {
        topK: args.topK,
        category: args.category,
        includeAuthorityOnly: context?.user?.role === 'admin',
        useLlmReranker: true,
        provider: context?.provider,
      });
      return {
        retrievedDocIds: results.map((r) => r.docId),
        chunks: results.map((r) => ({
          citation: r.citation,
          docId: r.docId,
          sourceName: r.sourceName,
          section: r.section,
          rrfScore: r.rrfScore,
          rerankScore: r.rerankScore,
          content: r.content,
        })),
      };
    },
  },

  calculate_urgency_estimate: {
    name: 'calculate_urgency_estimate',
    description:
      'Compute NagrikSetu weighted dynamic urgency score (0-100) and level (Immediate/High/Medium/Low) from priority, upvotes, ageDays, clusterSize, and status.',
    requiresHitl: false,
    schema: z.object({
      priority: z.enum(['Low', 'Medium', 'High', 'Critical']),
      upvotes: z.number().min(0).default(0),
      ageDays: z.number().min(0).default(0),
      clusterSize: z.number().min(0).default(0),
      status: z.enum(['Pending', 'In Progress', 'Resolved', 'Rejected']).default('Pending'),
    }),
    async execute(args) {
      const pMap = { Critical: 100, High: 75, Medium: 50, Low: 25 };
      const sMap = { Pending: 100, 'In Progress': 60, Resolved: 0, Rejected: 0 };
      const P = pMap[args.priority] ?? 50;
      const U = Math.min(args.upvotes * 5, 100);
      const A = Math.min(args.ageDays * 10, 100);
      const C = Math.min(args.clusterSize * 15, 100);
      const S = sMap[args.status] ?? 100;
      const score = Number((0.35 * P + 0.25 * U + 0.2 * A + 0.15 * C + 0.05 * S).toFixed(2));
      const level = score >= 80 ? 'Immediate' : score >= 60 ? 'High' : score >= 40 ? 'Medium' : 'Low';
      return { urgencyScore: score, level, breakdown: { P, U, A, C, S } };
    },
  },

  triage_issue_text: {
    name: 'triage_issue_text',
    description:
      'Convert raw citizen description into structured civic category, priority, safety risk, and recommended municipal department using Zod schema enforcement.',
    requiresHitl: false,
    schema: z.object({
      text: z.string().min(5),
    }),
    async execute(args, context) {
      const res = await triageCivicIssueText(args.text, { provider: context?.provider });
      return res.data;
    },
  },

  // ── Sandboxed Workspace File Tools ──────────────────────────────────────────
  workspace_list_files: {
    name: 'workspace_list_files',
    description: 'List files inside the sandboxed AI workspace directory (relative path only).',
    requiresHitl: false,
    schema: z.object({
      relativeDir: z.string().optional().default('.'),
    }),
    async execute(args) {
      ensureSandboxRoot();
      const targetDir = resolveSandboxPath(args.relativeDir || '.');
      if (!fs.existsSync(targetDir)) return { files: [] };
      const entries = fs.readdirSync(targetDir, { withFileTypes: true });
      return {
        directory: path.relative(SANDBOX_ROOT, targetDir) || '.',
        entries: entries.map((e) => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' })),
      };
    },
  },

  workspace_read_file: {
    name: 'workspace_read_file',
    description: 'Read a UTF-8 file from inside the sandboxed AI workspace directory.',
    requiresHitl: false,
    schema: z.object({
      relativePath: z.string().min(1),
    }),
    async execute(args) {
      ensureSandboxRoot();
      const target = resolveSandboxPath(args.relativePath);
      if (!fs.existsSync(target)) {
        return { error: `File not found in workspace: ${args.relativePath}` };
      }
      const content = fs.readFileSync(target, 'utf8');
      return { relativePath: args.relativePath, content: content.slice(0, 6000) };
    },
  },

  workspace_write_file: {
    name: 'workspace_write_file',
    description:
      'Write a note or exported summary file inside the sandboxed AI workspace directory. Requires Human-in-the-Loop confirmation.',
    requiresHitl: true,
    schema: z.object({
      relativePath: z.string().min(1),
      content: z.string().min(1).max(20000),
    }),
    async execute(args) {
      ensureSandboxRoot();
      const target = resolveSandboxPath(args.relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, args.content, 'utf8');
      return { success: true, relativePath: args.relativePath, bytesWritten: Buffer.byteLength(args.content, 'utf8') };
    },
  },

  // ── HITL-Gated State-Mutating Domain Tools ──────────────────────────────────
  create_hazard_report: {
    name: 'create_hazard_report',
    description:
      'Create a new civic hazard report in MongoDB on behalf of the authenticated user. Destructive/mutating: requires Human-in-the-Loop confirmation.',
    requiresHitl: true,
    schema: z.object({
      title: z.string().min(10).max(140),
      description: z.string().min(20).max(2000),
      category: z.enum(['Roads', 'Garbage', 'Water', 'Electricity', 'Public Health', 'Others']),
      priority: z.enum(['Low', 'Medium', 'High', 'Critical']).default('Medium'),
      location: z.string().min(3),
    }),
    async execute(args, context) {
      if (!context?.user?.id) {
        throw new Error('Unauthorized: you must be signed in to create a hazard report.');
      }
      const user = await User.findById(context.user.id);
      if (!user) throw new Error('Authenticated user not found.');

      const hazard = await Hazard.create({
        title: args.title,
        description: args.description,
        category: args.category,
        userCategory: args.category,
        priority: args.priority,
        location: args.location,
        locationName: args.location,
        status: 'Pending',
        reportedBy: user.name,
        reportedByUserId: user._id,
        aiTags: ['Setu Agent Assisted'],
      });
      return { success: true, hazardId: hazard._id.toString(), title: hazard.title, status: hazard.status };
    },
  },

  update_hazard_status: {
    name: 'update_hazard_status',
    description:
      'Update the status of a civic hazard report (Admin/Authority only) and append an official comment. Requires Human-in-the-Loop confirmation.',
    requiresHitl: true,
    schema: z.object({
      hazardId: z.string().min(12),
      status: z.enum(['Pending', 'In Progress', 'Resolved', 'Rejected']),
      comment: z.string().min(3).max(500),
    }),
    async execute(args, context) {
      // Strict backend RBAC check using Express JWT user role
      if (!context?.user || context.user.role !== 'admin') {
        throw new Error('Forbidden: only Municipal Staff/Admin accounts can update hazard statuses.');
      }
      const hazard = await Hazard.findById(args.hazardId);
      if (!hazard) throw new Error(`Hazard ${args.hazardId} not found.`);
      const adminUser = await User.findById(context.user.id);

      hazard.updates.unshift({
        status: args.status,
        comment: args.comment,
        updatedBy: adminUser ? adminUser.name : 'Authority',
      });
      hazard.status = args.status;
      await hazard.save();
      return { success: true, hazardId: hazard._id.toString(), newStatus: hazard.status };
    },
  },

  delete_hazard_report: {
    name: 'delete_hazard_report',
    description:
      'Permanently delete a hazard report (only if the authenticated user is the creator or an Admin). Requires Human-in-the-Loop confirmation.',
    requiresHitl: true,
    schema: z.object({
      hazardId: z.string().min(12),
    }),
    async execute(args, context) {
      if (!context?.user?.id) {
        throw new Error('Unauthorized: sign in required to delete a hazard report.');
      }
      const hazard = await Hazard.findById(args.hazardId);
      if (!hazard) throw new Error(`Hazard ${args.hazardId} not found.`);

      const isOwner = hazard.reportedByUserId.toString() === context.user.id;
      const isAdmin = context.user.role === 'admin';
      if (!isOwner && !isAdmin) {
        throw new Error('Forbidden: you are neither the owner nor an admin for this report.');
      }
      await Hazard.findByIdAndDelete(args.hazardId);
      return { success: true, deletedHazardId: args.hazardId };
    },
  },
};

module.exports = {
  BUILTIN_TOOLS,
};
