import { writeFile } from "node:fs/promises";
import type { PluginContext, PluginRunInvocation } from "@windline/sdk";

let context: PluginContext;

export default {
  async init(value: PluginContext) {
    context = value;
  },
  async run({ args }: PluginRunInvocation) {
    const capabilities = await context.scopes.call("inference@1", "windline-devin", "getCapabilities");
    await writeFile(args[0]!, JSON.stringify(capabilities));
    return 0;
  },
};
