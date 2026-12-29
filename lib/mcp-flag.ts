/**
 * The two switches of the hosted MCP server (Worker variables, declared in cloudflare.config.ts because the hourly
 * deploy replaces variables set in the dashboard). Read on every call, so tests can switch them. Anything but "1" is off.
 * MCP_ENABLED: the whole server. Off: /mcp and /api/mcp answer 404, and join.txt does not name them.
 * MCP_WRITE: the tools that change something (lib/mcp-write.ts). It does nothing while MCP_ENABLED is off.
 */
export const mcpOn = (): boolean => process.env.MCP_ENABLED === "1";
export const mcpWriteOn = (): boolean => mcpOn() && process.env.MCP_WRITE === "1";
