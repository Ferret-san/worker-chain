export interface CliArgs {
  values: Map<string, string>;
  flags: Set<string>;
  positionals: string[];
}

export function parseCliArgs(args: readonly string[]): CliArgs {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positionals: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const key = token.slice(2);
    const next = args[index + 1];
    if (next && !next.startsWith("--")) {
      values.set(key, next);
      index += 1;
      continue;
    }

    flags.add(key);
  }

  return { values, flags, positionals };
}

export function requireArg(args: CliArgs, key: string, fallback?: string): string {
  const value = args.values.get(key) ?? fallback;
  if (!value) {
    throw new Error(`missing required argument --${key}`);
  }
  return value;
}

export function optionalArg(args: CliArgs, key: string, fallback?: string): string | undefined {
  return args.values.get(key) ?? fallback;
}

export function hasFlag(args: CliArgs, key: string): boolean {
  return args.flags.has(key);
}

export function defaultHttpBaseUrl(portEnvValue: string | undefined, fallbackPort: number): string {
  const port = portEnvValue ? Number(portEnvValue) : fallbackPort;
  return `http://127.0.0.1:${port}`;
}
