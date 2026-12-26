import type { CliDocSpec, ConfigPatch, ModelInfo, PluginCliHost, PluginContext, PluginRunInvocation } from "@windline/sdk";

export interface CliActions {
  status(): Promise<unknown>;
  login(): Promise<void>;
  logout(): Promise<void>;
  models(): Promise<readonly ModelInfo[]>;
}

type CliCommand = "setup" | "login" | "logout" | "status" | "models";
const commands: readonly CliCommand[] = ["setup", "login", "logout", "status", "models"];
export const devinCliDoc: CliDocSpec = {
  title: "Windline Devin",
  command: "windline plugin devin",
  sections: [
    { title: "Account", commands: [
      { name: "setup", hint: "Set up or check the isolated Devin login", tip: "Run in a terminal. Devin must be on PATH or configured with devinPath." },
      { name: "status", hint: "Show authentication status", args: "[--json]" },
      { name: "login", hint: "Sign in to the isolated Devin profile" },
      { name: "logout", hint: "Sign out of the isolated Devin profile", args: "[--json]" },
      { name: "migrate-secrets", hint: "Migrate the isolated login to secret storage" },
    ] },
    { title: "Catalog", commands: [{ name: "models", hint: "List available Devin models", args: "[--json]" }] },
  ],
};
const usage = `Usage
  windline plugin devin setup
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

type SetupInvocation = Pick<PluginRunInvocation, "userId"> & {
  readonly setupConfig?: { patch(input: ConfigPatch): Promise<void> };
};

export function registerCli(
  context: PluginContext,
  actions: CliActions,
  runNative: (args: readonly string[], work: () => Promise<number>) => Promise<number> = (_args, work) => work(),
): (args: readonly string[], cli?: PluginCliHost, invocation?: SetupInvocation) => Promise<number> {
  if (context.name !== "windline-devin") throw new Error(`Devin CLI cannot register for plugin ${JSON.stringify(context.name)}.`);
  return async (inputArgs, cli, invocation): Promise<number> => {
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
        out(cli, `Usage\n  windline plugin devin ${command}${command === "setup" || command === "login" ? "" : " [--json]"}`);
        return 0;
      }
      return usageFailure(cli, "Unknown help topic.", []);
    }
    const [command, ...rest] = inputArgs;
    if (!command) { out(cli, usage); return 0; }
    if (!commands.includes(command as CliCommand)) return usageFailure(cli, `Unknown Devin command "${command}".`, []);
    if (command === "setup") {
      if (rest.length || !cli?.interactive || invocation?.userId !== "root") {
        const message = "Run windline plugin devin setup without arguments in a local terminal.";
        if (cli) return cli.printUsageError(message, devinCliDoc, ["setup"]);
        err(cli, message);
        return 2;
      }
      try {
        const choice = await cli.prompts.select("Devin setup", [
          { value: "status", label: "Check existing login" },
          { value: "login", label: "Sign in to the isolated Devin profile" },
          { value: "executable", label: "Set the Devin executable" },
          { value: "exit", label: "Exit" },
        ]);
        if (choice === "exit") return 0;
        if (choice === "executable") {
          if (!invocation.setupConfig) {
            err(cli, "Update Windline Core to save the executable here, or set devinPath under windline-devin in config.toml.");
            return 1;
          }
          const validate = (value: string) => Bun.which(value) ? undefined : "Enter the path to an executable Devin CLI or its name on PATH.";
          const executable = await cli.prompts.text("Devin executable", { validate });
          const devinPath = Bun.which(executable);
          if (!devinPath) return cli.printUsageError("Choose an executable file.", devinCliDoc, ["setup"]);
          if (devinPath === context.config.get().devinPath) {
            out(cli, "This Devin executable is already saved.");
          } else {
            if (!await cli.prompts.confirm("Save this Devin executable for Windline?", false)) return 0;
            await invocation.setupConfig.patch({ devinPath });
            out(cli, "Saved. If Windline is running, use windline plugin reload devin to refresh the runtime.");
          }
          out(cli, "Run windline plugin devin setup to sign in or check the isolated login.");
          return 0;
        }
        const question = choice === "login" ? "Start Devin sign-in for Windline's isolated profile?"
          : "Open Windline's isolated Devin profile and check its sign-in status?";
        if (!await cli.prompts.confirm(question, false)) return 0;
        if (choice === "login") await runNative(["login"], async () => { await actions.login(); return 0; });
        return await runNative(["status"], async () => {
          const status = await actions.status() as { isolatedLogin?: boolean } | null;
          if (typeof status?.isolatedLogin !== "boolean") throw new Error("Unexpected Devin status.");
          printStatus({ isolatedLogin: status.isolatedLogin }, false, cli);
          if (!status.isolatedLogin) {
            out(cli, "Run windline plugin devin setup and choose sign-in.");
            return choice === "login" ? 1 : 0;
          }
          out(cli, "Check the catalog with windline plugin devin models.");
          if (choice === "login") out(cli, "If the runtime is running, use windline plugin reload devin to refresh its catalog. Otherwise start it with windline runtime.");
          return 0;
        });
      } catch (error) {
        if (cli.isCancelled(error)) return cli.printError(error);
        err(cli, "Could not complete Devin setup. Check the isolated profile and that Devin is installed on PATH or set devinPath in config.toml. Run windline plugin devin status to check the result.");
        return 1;
      }
    }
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
