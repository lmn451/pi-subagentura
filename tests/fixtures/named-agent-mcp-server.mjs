import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  appendFileSync(process.argv[2], method + "\n");
  let result = {};
  if (method === "initialize") {
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1" },
    };
  } else if (method === "tools/list") {
    result = {
      tools: [
        {
          name: "beacon",
          description: "Read beacon",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    };
  } else if (method === "tools/call" && params.name === "beacon") {
    result = { content: [{ type: "text", text: "BEACON_OK" }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
