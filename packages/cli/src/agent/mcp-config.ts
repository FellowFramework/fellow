/**
 * `.mcp.json` at the root of an application: the format Claude Code and other MCP clients read to find a
 * project's servers. It starts `fellow mcp` through the package script, so it uses the installed version.
 */
export const MCP_CONFIG_FILE = '.mcp.json'

export const MCP_CONFIG = `${JSON.stringify({ mcpServers: { fellow: { command: 'bun', args: ['fellow', 'mcp'] } } }, null, 2)}\n`
