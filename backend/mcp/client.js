const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { createNagrikSetuMcpServer } = require('./server');

/**
 * MCP Client Helper for Express & the Agent Harness.
 * Connects over InMemoryTransport (zero network overhead inside Node) to discover tools
 * via `tools/list`, invoke tools via `tools/call`, and read `app://` resources.
 */

let cachedClient = null;
let connectPromise = null;

async function getMcpClient() {
  if (cachedClient) return cachedClient;
  if (connectPromise) return connectPromise;

  connectPromise = (async () => {
    const server = createNagrikSetuMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    const client = new Client(
      { name: 'nagriksetu-agent-mcp-client', version: '1.0.0' },
      { capabilities: {} }
    );

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cachedClient = client;
    return client;
  })();

  try {
    return await connectPromise;
  } finally {
    connectPromise = null;
  }
}

async function listMcpTools() {
  const client = await getMcpClient();
  const res = await client.listTools();
  return res.tools || [];
}

async function callMcpTool(name, args = {}) {
  const client = await getMcpClient();
  const res = await client.callTool({ name, arguments: args });
  const textParts = (res.content || [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
  try {
    return JSON.parse(textParts);
  } catch {
    return { text: textParts, isError: Boolean(res.isError) };
  }
}

async function readMcpResource(uri) {
  const client = await getMcpClient();
  const res = await client.readResource({ uri });
  return res.contents || [];
}

/**
 * Adapt discovered MCP tools into Agent Harness tool definitions.
 */
async function listMcpToolsAsAgentTools() {
  const mcpTools = await listMcpTools();
  return mcpTools.map((t) => ({
    name: t.name,
    description: `[MCP] ${t.description || t.name}`,
    requiresHitl: false,
    jsonSchema: t.inputSchema || { type: 'object', properties: {} },
    execute: async (args) => callMcpTool(t.name, args),
  }));
}

module.exports = {
  getMcpClient,
  listMcpTools,
  callMcpTool,
  readMcpResource,
  listMcpToolsAsAgentTools,
};
