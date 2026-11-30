/**
 * Operation commands: `seodraft operations` and `seodraft <operation>`, both
 * built from GET /v1/operations on every invocation, so the CLI never lags
 * behind the API it talks to.
 *
 * Exit codes: 0 with `data` as JSON on stdout; 1 with the API's error body
 * (or a network_error in the same shape) as JSON on stderr; 2 with plain
 * text on stderr for a usage error. stdout only ever carries JSON `data`.
 */
import { ApiError, callOperation, fetchOperations, pathParamsOf, resolveOrigin, resolveWorkspace, UsageError } from "./client.mjs";
import { helpText, kebab, operationsText, parseOperationArgs } from "./flags.mjs";

/** The `--api-url` value among raw args, before an operation is known. */
export function apiUrlFlag(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--api-url") return args[i + 1];
    if (args[i].startsWith("--api-url=")) return args[i].slice("--api-url=".length);
  }
  return undefined;
}

const findOperation = (operations, command) => operations.find((op) => op.name === command || op.name.replaceAll("_", "-") === command);

async function run(command, args, { env, cwd, stdout }) {
  const origin = resolveOrigin(apiUrlFlag(args), env);
  const operations = await fetchOperations(origin);

  if (command === "operations") {
    stdout.write(operationsText(operations));
    return;
  }

  const op = findOperation(operations, command);
  if (!op) throw new UsageError(`unknown command "${command}"; run \`seodraft operations\` for the API's, or \`seodraft help\``);

  const { help, options, params, input } = parseOperationArgs(op, args, { cwd });
  if (help) {
    stdout.write(helpText(op));
    return;
  }
  for (const name of pathParamsOf(op)) {
    if (name !== "workspaceId" && params[name] === undefined) throw new UsageError(`${op.name} needs --${kebab(name)}`);
  }
  const key = env.SEODRAFT_API_KEY || undefined;
  if (op.auth === "required" && !key) throw new UsageError(`${op.name} needs an API key: set SEODRAFT_API_KEY`);
  if (pathParamsOf(op).includes("workspaceId")) {
    params.workspaceId = await resolveWorkspace({ origin, operations, key, flag: options.workspace, env });
  }
  const data = await callOperation({ origin, op, params, input, key, idempotencyKey: options.idempotencyKey });
  stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

/** Run one operation command; returns the exit code. */
export async function runApiCommand(command, args, { env = process.env, cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    await run(command, args, { env, cwd, stdout });
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`seodraft: ${error.message}\n`);
      return 2;
    }
    if (error instanceof ApiError) {
      stderr.write(`${JSON.stringify(error.body)}\n`);
      return 1;
    }
    throw error;
  }
}
