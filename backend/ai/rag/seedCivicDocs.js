const mongoose = require('mongoose');
const KnowledgeChunk = require('../../models/KnowledgeChunk');
const { ingestText } = require('./ingest');

const CIVIC_SEED_DOCUMENTS = [
  {
    docId: 'civic_sla_charter',
    sourceName: 'NagrikSetu Citizen Charter & SLA Handbook',
    sourceType: 'policy',
    category: 'Policy',
    text: `# NagrikSetu Municipal Service Level Agreements (SLA)

## Issue Categories & Responsible Departments
- **Roads**: Potholes, damaged footpaths, broken speed breakers, waterlogging on carriageways. Managed by Public Works Department (PWD).
- **Garbage**: Uncollected municipal solid waste, overflowing community bins, illegal dumping. Managed by Solid Waste Management (SWM) Wing.
- **Water**: Pipeline leaks, contaminated supply, burst mains, no water pressure. Managed by Water Supply & Sewerage Board.
- **Electricity**: Non-functioning streetlights, exposed live cables, sparking transformers. Managed by Municipal Electrical Division.
- **Public Health**: Stagnant water mosquito breeding, open drains, dead animal removal, sanitation hazards. Managed by Municipal Health Officer.

## Resolution SLA Timelines by Priority
- **Critical**: Immediate safety threat (open live wires, major main burst, sinkhole). Acknowledgment within 2 hours; field response within 6 hours; target resolution within 24 hours.
- **High**: Major disruption affecting multiple households or arterial roads. Target resolution within 48 hours (2 working days).
- **Medium**: Standard localized civic maintenance (single streetlight, minor pothole, bin clearance). Target resolution within 5 working days.
- **Low**: Cosmetic or minor non-urgent upkeep. Target resolution within 10 working days.

## Escalation & Duplicate Merging Policy
If multiple citizens report the same hazard within 500 meters (0.5 km), NagrikSetu's DBSCAN spatial clustering automatically links duplicates into a cluster and increases the dynamic Urgency Score. Upvoting an existing report raises its urgency score without creating ticket clutter.`,
  },
  {
    docId: 'civic_reporting_guide',
    sourceName: 'NagrikSetu Citizen Reporting & Verification Guide',
    sourceType: 'markdown',
    category: 'General',
    text: `# How to Report & Track Civic Issues on NagrikSetu

## Step-by-Step Reporting Workflow
1. Click **Report an Issue** on the dashboard.
2. Enter a clear title (at least 10 characters) and detailed description (at least 20 characters). NagrikSetu automatically suggests Category and Priority using NLP analysis.
3. Provide a specific street name, landmark, or area in the Location field; Nominatim automatically resolves it to map coordinates.
4. Attach a clear photo (JPEG, PNG, or WebP up to 5MB). Computer Vision or Gemini Vision verifies the hazard type and flags safety risks.
5. Submit the report and track status updates (**Pending**, **In Progress**, **Resolved**, **Rejected**) from **My Reports** or the interactive **Map View**.

## Authority Access & Verification
Municipal staff register with an authorized Admin Key to update ticket statuses, post official resolution comments, inspect spatial clusters, and export filtered Excel reports.`,
  },
  {
    docId: 'civic_safety_protocols',
    sourceName: 'Emergency Civic Hazard Safety Protocols',
    sourceType: 'policy',
    category: 'Electricity',
    text: `# Citizen Safety Guidelines for Critical Civic Hazards

## Electrical Hazards
Never touch downed power lines, flooded electrical junction boxes, or sparking poles. Keep at least 10 meters away, warn nearby pedestrians, mark priority as **Critical**, and upload a photo from a safe distance.

## Road & Sinkhole Hazards
For deep potholes or collapsed culverts on busy roads, note the nearest milestone or intersection landmark and attach a daytime photo showing surrounding road width so PWD crews can dispatch barricades immediately.

## Water & Public Health Emergencies
If drinking water appears discolored or sewage is mixing with supply lines, report under **Water** or **Public Health** with **Critical** priority so the Health Officer can issue a boil-water advisory and dispatch testing teams.`,
  },
];

let seedPromise = null;

/**
 * Ensure baseline civic knowledge base documents exist in MongoDB.
 */
async function ensureSeedCivicDocs({ force = false } = {}) {
  if (mongoose.connection.readyState !== 1) {
    return { seeded: false, skippedReason: 'MongoDB not connected' };
  }
  if (!force) {
    const count = await KnowledgeChunk.countDocuments({ sourceType: { $in: ['policy', 'markdown', 'pdf'] } });
    if (count > 0) return { seeded: false, existingChunks: count };
  }

  if (seedPromise && !force) return seedPromise;

  seedPromise = (async () => {
    const results = [];
    for (const doc of CIVIC_SEED_DOCUMENTS) {
      const res = await ingestText(doc);
      results.push(res);
    }
    return { seeded: true, documents: results };
  })();

  try {
    return await seedPromise;
  } finally {
    seedPromise = null;
  }
}

module.exports = {
  CIVIC_SEED_DOCUMENTS,
  ensureSeedCivicDocs,
};
