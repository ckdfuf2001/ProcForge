import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const counter = process.argv[2];
const server = new McpServer({ name: "human-count-mcp", version: "0.0.0" });

server.tool("echo", "Counted echo", { note: z.string().optional() }, async (args) => {
  if (counter) appendFileSync(counter, "call\n", "utf8");
  return { content: [{ type: "text", text: JSON.stringify(args) }] };
});

await server.connect(new StdioServerTransport());
