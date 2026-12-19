import type { ModelInfo, PluginContext } from "@windline/sdk";

export interface CliActions {
  status(): Promise<unknown>;
  login(): Promise<void>;
  logout(): Promise<void>;
  models(): Promise<readonly ModelInfo[]>;
}

type CliCommand = "login" | "logout" | "status" | "models";

const commands: readonly CliCommand[] = ["login", "logout", "status", "models"];
const usage = `Usage
  windline plugin devin migrate-secrets
  windline plugin devin login
  windline plugin devin logout [--json]
  windline plugin devin status [--json]
  windline plugin devin models [--json]
  windline plugin devin --help`;

function printHelp(command?: CliCommand): void {
  if (command === "login") console.log("Usage\n  windline plugin devin login");
  else if (command === "logout") console.log("Usage\n  windline plugin devin logout [--json]");
  else if (command === "status") console.log("Usage\n  windline plugin devin status [--json]");
  else if (command === "models") console.log("Usage\n  windline plugin devin models [--json]");
  else console.log(usage);
}

function cleanTerminalText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return cleanTerminalText(error.message);
  return "Devin command failed.";
}

function jsonText(value: unknown): string {
  const encoded = JSON.stringify(value);
  return encoded === undefined ? "null" : encoded;
}

function printStatus(status: unknown, json: boolean): void {
  if (json) {
    console.log(jsonText(status));
    return;
  }

  if (status && typeof status === "object" && !Array.isArray(status)) {
    const fields = status as Record<string, unknown>;
    const signedIn = fields.signedIn ?? fields.authenticated ?? fields.isolatedLogin;
    if (typeof signedIn === "boolean") {
      console.log(signedIn
        ? "Signed in to the isolated Devin profile."
        : "Signed out of the isolated Devin profile.");
      return;
    }
    if (typeof fields.configured === "boolean") {
      console.log(fields.configured
        ? "Devin authentication is configured."
        : "Devin authentication is not configured.");
      return;
    }
  }
  console.log(jsonText(status));
}

function printModels(models: readonly ModelInfo[], json: boolean): void {
  if (json) {
    console.log(jsonText(models));
    return;
  }
  if (models.length === 0) {
    console.log("No models returned.");
    return;
  }
  for (const model of models) console.log(`${cleanTerminalText(model.id)}\t${cleanTerminalText(model.label)}`);
}

function parseJsonFlag(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  if (args.length === 1 && args[0] === "--json") return true;
  throw new Error(usage);
}

/** Bind Devin's provider-specific auth and model actions to Core's plugin CLI. */
export function registerCli(
  context: PluginContext,
  actions: CliActions,
): (args: readonly string[]) => Promise<number> {
  if (context.name !== "windline-devin") {
    throw new Error(`Devin CLI cannot register for plugin ${JSON.stringify(context.name)}.`);
  }

  return async (args: readonly string[]): Promise<number> => {
    const [command, ...rest] = args;
    if (!command || (command === "--help" && rest.length === 0)) {
      printHelp();
      return 0;
    }
    if (rest.length === 1 && rest[0] === "--help" && commands.includes(command as CliCommand)) {
      printHelp(command as CliCommand);
      return 0;
    }
    if (!commands.includes(command as CliCommand)) {
      console.error(usage);
      return 2;
    }

    if (command === "login") {
      if (rest.length > 0) {
        console.error(usage);
        return 2;
      }
      try {
        await actions.login();
        console.log("Devin login completed.");
        return 0;
      } catch (error) {
        console.error(errorText(error));
        return 1;
      }
    }

    let json: boolean;
    try {
      json = parseJsonFlag(rest);
    } catch {
      console.error(usage);
      return 2;
    }

    try {
      if (command === "status") {
        printStatus(await actions.status(), json);
      } else if (command === "logout") {
        await actions.logout();
        if (json) console.log(jsonText({ loggedOut: true }));
        else console.log("Logged out of the isolated Devin profile.");
      } else if (command === "models") {
        printModels(await actions.models(), json);
      }
      return 0;
    } catch (error) {
      console.error(errorText(error));
      return 1;
    }
  };
}
