import type { CliDocSpec, ModelInfo, PluginCliHost, PluginContext } from "@windline/sdk";

export interface CliActions {
  status(): Promise<unknown>;
  login(): Promise<void>;
  logout(): Promise<void>;
  models(): Promise<readonly ModelInfo[]>;
}

type CliCommand = "login" | "logout" | "status" | "models";
const commands: readonly CliCommand[] = ["login", "logout", "status", "models"];
export const devinCliDoc: CliDocSpec = {
  title: "Windline Devin",
  command: "windline plugin devin",
  sections: [
    { title: "Account", commands: [
      { name: "status", hint: "Show authentication status", args: "[--json]" },
      { name: "login", hint: "Sign in to the isolated Devin profile" },
      { name: "logout", hint: "Sign out of the isolated Devin profile", args: "[--json]" },
      { name: "migrate-secrets", hint: "Migrate the isolated login to secret storage" },
    ] },
    { title: "Catalog", commands: [{ name: "models", hint: "List available Devin models", args: "[--json]" }] },
  ],
};
const usage = `Usage
  windline plugin devin migrate-secrets
  windline plugin devin login
  windline plugin devin logout [--json]
  windline plugin devin status [--json]
  windline plugin devin models [--json]
  windline plugin devin --help`;
function out(cli: PluginCliHost | undefined, text: string): void { if (cli) cli.io.out(text); else console.log(text); }
function err(cli: PluginCliHost | undefined, text: string): void { if (cli) cli.io.err(text); else console.error(text); }
function cleanTerminalText(value: string): string { return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim(); }
function errorText(error: unknown): string { return error instanceof Error && error.message ? cleanTerminalText(error.message) : "Devin command failed."; }
function jsonText(value: unknown): string { const encoded = JSON.stringify(value); return encoded === undefined ? "null" : encoded; }
function usageFailure(cli: PluginCliHost | undefined, message: string, topic?: readonly string[]): number {
  if (cli?.interactive) return cli.printUsageError(message, devinCliDoc, topic);
  err(cli, usage); return 2;
}
function runtimeFailure(cli: PluginCliHost | undefined, error: unknown): number {
  if (cli?.isCancelled(error)) return cli.printError(error);
  const text = errorText(error); err(cli, cli?.ui.color ? cli.ui.pc.red(cli.terminalLine(text)) : text); return 1;
}
function printStatus(status: unknown, json: boolean, cli?: PluginCliHost): void {
  if (json) { out(cli, jsonText(status)); return; }
  if (status && typeof status === "object" && !Array.isArray(status)) {
    const fields = status as Record<string, unknown>;
    const signedIn = fields.signedIn ?? fields.authenticated ?? fields.isolatedLogin;
    if (typeof signedIn === "boolean") {
      const text = signedIn ? "Signed in to the isolated Devin profile." : "Signed out of the isolated Devin profile.";
      out(cli, !signedIn && cli?.ui.color ? cli.ui.pc.yellow(text) : text); return;
    }
    if (typeof fields.configured === "boolean") {
      const text = fields.configured ? "Devin authentication is configured." : "Devin authentication is not configured.";
      out(cli, !fields.configured && cli?.ui.color ? cli.ui.pc.yellow(text) : text); return;
    }
  }
  out(cli, jsonText(status));
}
function printModels(models: readonly ModelInfo[], json: boolean, cli?: PluginCliHost): void {
  if (json) { out(cli, jsonText(models)); return; }
  if (models.length === 0) { out(cli, cli?.ui.color ? cli.emptyHint("No models returned.") : "No models returned."); return; }
  if (cli?.ui.color) out(cli, cli.table(["ID", "Label"], models.map((m) => [cleanTerminalText(m.id), cleanTerminalText(m.label)])));
  else for (const model of models) out(cli, `${cleanTerminalText(model.id)}\t${cleanTerminalText(model.label)}`);
}
function parseJsonFlag(args: readonly string[]): boolean {
  if (!args.length) return false;
  if (args.length === 1 && args[0] === "--json") return true;
  throw new Error(usage);
}

export async function resolveDevinCliArgs(args: readonly string[], cli?: PluginCliHost): Promise<readonly string[] | undefined> {
  if (args.length !== 0 || !cli?.interactive) return args;
  return cli.browseMenu(devinCliDoc);
}

export function registerCli(context: PluginContext, actions: CliActions): (args: readonly string[], cli?: PluginCliHost) => Promise<number> {
  if (context.name !== "windline-devin") throw new Error(`Devin CLI cannot register for plugin ${JSON.stringify(context.name)}.`);
  return async (inputArgs: readonly string[], cli?: PluginCliHost): Promise<number> => {
    const topic = cli ? cli.parseHelpTopic(inputArgs, devinCliDoc)
      : inputArgs[0] === "help" ? inputArgs.slice(1)
        : inputArgs.length === 1 && ["--help", "-h"].includes(inputArgs[0]!) ? []
          : inputArgs.length === 2 && ["--help", "-h"].includes(inputArgs[1]!) ? [inputArgs[0]!] : undefined;
    if (topic) {
      if (!cli && !topic.length) { out(cli, usage); return 0; }
      const rendered = cli?.renderHelp(devinCliDoc, topic);
      if (rendered) { out(cli, rendered); return 0; }
      if (topic.length === 1 && commands.includes(topic[0] as CliCommand)) {
        const command = topic[0] as CliCommand;
        out(cli, `Usage\n  windline plugin devin ${command}${command === "login" ? "" : command === "logout" || command === "status" || command === "models" ? " [--json]" : ""}`);
        return 0;
      }
      return usageFailure(cli, "Unknown help topic.", []);
    }
    const [command, ...rest] = inputArgs;
    if (!command) { out(cli, usage); return 0; }
    if (!commands.includes(command as CliCommand)) return usageFailure(cli, `Unknown Devin command "${command}".`, []);
    if (command === "login") {
      if (rest.length) return usageFailure(cli, "Check the arguments for login.", ["login"]);
      try { await actions.login(); const text = "Devin login completed."; out(cli, cli?.ui.color ? cli.ui.pc.green(text) : text); return 0; }
      catch (error) { return runtimeFailure(cli, error); }
    }
    let json: boolean;
    try { json = parseJsonFlag(rest); }
    catch { return usageFailure(cli, `Check the arguments for ${command}.`, [command]); }
    try {
      if (command === "status") printStatus(await actions.status(), json, cli);
      else if (command === "logout") {
        await actions.logout();
        if (json) out(cli, jsonText({ loggedOut: true }));
        else { const text = "Logged out of the isolated Devin profile."; out(cli, cli?.ui.color ? cli.ui.pc.green(text) : text); }
      } else printModels(await actions.models(), json, cli);
      return 0;
    } catch (error) { return runtimeFailure(cli, error); }
  };
}
