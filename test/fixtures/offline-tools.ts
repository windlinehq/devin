import { appendFileSync } from "node:fs";

const toolLog = process.env.WINDLINE_DEVIN_TOOL_LOG;

export default {
  init() {},
  scopes: {
    "tools@1": {
      listTools() {
        return [{
          name: "get_weather",
          description: "Return a fixture forecast for a city and country.",
          inputSchema: {
            type: "object",
            properties: {
              city: { type: "string" },
              country: { type: "string" },
            },
            required: ["city", "country"],
            additionalProperties: false,
          },
        }];
      },
      async invokeTool(_call: unknown, request: { callId: string; name: string; input: unknown }) {
        if (toolLog) appendFileSync(toolLog, `${JSON.stringify(request)}\n`);
        return { content: [{ type: "text", text: "Paris, FR: 18 C and clear." }] };
      },
    },
  },
};
