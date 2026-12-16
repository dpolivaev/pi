import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { printHelp } from "../src/cli/args.ts";
import { printAuthCommandHelp } from "../src/cli/auth-command.ts";
import { ENV_AGENT_DIR, ENV_AUTH_FILE, ENV_SESSION_DIR, getAuthPath } from "../src/config.ts";
import { createAgentSessionServices } from "../src/core/agent-session-services.ts";
import { main } from "../src/main.ts";
import { migrateAuthToAuthJson } from "../src/migrations.ts";

let cwd: string;
let agentDir: string;
let defaultFile: string;
let selectedFile: string;
const defaultCredentials = { openai: { type: "api_key", key: "default-key" } };
const selectedCredentials = { openai: { type: "api_key", key: "work-key" } };

beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "pi-auth-file-"));
	agentDir = join(cwd, "agent");
	mkdirSync(agentDir);
	defaultFile = join(agentDir, "auth.json");
	selectedFile = join(cwd, "work.json");
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	vi.stubEnv(ENV_AUTH_FILE, selectedFile);
	vi.stubEnv("OPENAI_API_KEY", undefined);
});

afterEach(() => {
	rmSync(cwd, { force: true, recursive: true });
});

async function runAuth(...args: string[]) {
	const savedExitCode = process.exitCode;
	const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	try {
		process.exitCode = undefined;
		await main(["auth", ...args]);
		return {
			code: process.exitCode ?? 0,
			stdout: output.mock.calls
				.map(([chunk]) => String(chunk))
				.join("")
				.trim(),
		};
	} finally {
		output.mockRestore();
		process.exitCode = savedExitCode;
	}
}

it("uses the agent directory credentials file when the override is unset or empty", async () => {
	const otherDir = join(cwd, "other");
	mkdirSync(otherDir);
	writeFileSync(defaultFile, JSON.stringify(defaultCredentials));
	writeFileSync(join(otherDir, "auth.json"), JSON.stringify(selectedCredentials));
	for (const value of [undefined, ""]) {
		vi.stubEnv(ENV_AUTH_FILE, value);
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		expect(await runAuth("print-api-key", "--provider", "openai")).toEqual({ code: 0, stdout: "default-key" });
		expect(await runAuth("print-api-key", "--provider", "openai", "--agent-dir", otherDir)).toEqual({
			code: 0,
			stdout: "work-key",
		});
	}
});

it("resolves absolute, relative, and home-relative credentials paths", () => {
	expect(getAuthPath()).toBe(selectedFile);
	vi.stubEnv(ENV_AUTH_FILE, "keys/work.json");
	expect(getAuthPath()).toBe(join(agentDir, "keys", "work.json"));
	vi.stubEnv(ENV_AUTH_FILE, "~/private.json");
	expect(getAuthPath()).toBe(join(homedir(), "private.json"));
});

it("uses different credentials across launches with the same agent directory", async () => {
	const authorization: (string | undefined)[] = [];
	const server = createServer((request, response) => {
		authorization.push(request.headers.authorization);
		request.resume();
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(
			'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const { port } = server.address() as AddressInfo;
		const local = {
			baseUrl: `http://127.0.0.1:${port}/v1`,
			api: "openai-completions",
			models: [{ id: "local-chat" }],
		};
		const sessionDir = join(cwd, "shared-sessions");
		const settings = { defaultProvider: "local", defaultModel: "local-chat", sessionDir };
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { local } }));
		vi.stubEnv(ENV_SESSION_DIR, undefined);
		const resolver = pathToFileURL(resolve(import.meta.dirname, "../src/experimental/source-resolver.ts")).href;
		const cli = resolve(import.meta.dirname, "../src/cli.ts");
		for (const key of ["work", "private"]) {
			const file = `${key}.json`;
			writeFileSync(join(agentDir, file), JSON.stringify({ local: { type: "api_key", key } }));
			const launch = promisify(execFile)(
				process.execPath,
				["--import", resolver, cli, "--agent-dir", agentDir, "-p", "hi"],
				{
					cwd,
					env: { ...process.env, [ENV_AGENT_DIR]: cwd, [ENV_AUTH_FILE]: file, PI_OFFLINE: "1" },
					timeout: 25000,
				},
			);
			launch.child.stdin?.end();
			expect((await launch).stdout.trim()).toBe("ok");
		}
		expect(authorization).toEqual(["Bearer work", "Bearer private"]);
		expect(readdirSync(sessionDir).filter((file) => file.endsWith(".jsonl"))).toHaveLength(2);
		expect(existsSync(defaultFile)).toBe(false);
	} finally {
		server.close();
	}
}, 60000);

it("uses the selected credentials file for session startup", async () => {
	writeFileSync(defaultFile, JSON.stringify(defaultCredentials));
	writeFileSync(selectedFile, JSON.stringify(selectedCredentials));
	const { modelRuntime } = await createAgentSessionServices({ cwd, agentDir });
	try {
		expect((await modelRuntime.getAuth("openai"))?.auth.apiKey).toBe("work-key");
	} finally {
		await modelRuntime.dispose();
	}
});

it("checks and prints credentials from the selected file", async () => {
	const oauth = { type: "oauth", access: "work-token", refresh: "refresh", expires: Date.now() + 3600000 };
	writeFileSync(defaultFile, JSON.stringify(defaultCredentials));
	writeFileSync(selectedFile, JSON.stringify({ ...selectedCredentials, "kimi-coding": oauth }));
	for (const flags of [[], ["--no-refresh"]]) {
		expect(await runAuth("check", "--credentials", "--provider", "openai", ...flags)).toEqual({
			code: 0,
			stdout: "work-key",
		});
	}
	expect(await runAuth("print-api-key", "--provider", "openai")).toEqual({ code: 0, stdout: "work-key" });
	expect(await runAuth("print-bearer-token", "--provider", "kimi-coding")).toEqual({ code: 0, stdout: "work-token" });
});

it("does not fall back to default credentials", async () => {
	writeFileSync(defaultFile, JSON.stringify(defaultCredentials));
	const expected = { code: 1, stdout: "not_ready" };
	expect(await runAuth("check", "--provider", "openai", "--no-refresh")).toEqual(expected);
	expect(existsSync(selectedFile)).toBe(false);
	writeFileSync(selectedFile, JSON.stringify({ anthropic: { type: "api_key", key: "other" } }));
	expect(await runAuth("check", "--provider", "openai")).toEqual(expected);
});

it("reports invalid selected credentials without using default credentials", async () => {
	writeFileSync(defaultFile, JSON.stringify(defaultCredentials));
	writeFileSync(selectedFile, "{invalid");
	expect(await runAuth("check", "--provider", "openai", "--no-refresh")).toEqual({ code: 2, stdout: "invalid" });
	expect(readFileSync(selectedFile, "utf8")).toBe("{invalid");
});

it("preserves credential source precedence", async () => {
	vi.stubEnv("OPENAI_API_KEY", "env-key");
	writeFileSync(defaultFile, JSON.stringify(defaultCredentials));
	const print = () => runAuth("print-api-key", "--provider", "openai");
	expect((await print()).stdout).toBe("env-key");
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { openai: { apiKey: "models-key" } } }));
	expect((await print()).stdout).toBe("models-key");
	writeFileSync(selectedFile, JSON.stringify(selectedCredentials));
	expect((await print()).stdout).toBe("work-key");
	const { modelRuntime } = await createAgentSessionServices({ cwd, agentDir });
	try {
		await modelRuntime.setRuntimeApiKey("openai", "runtime-key");
		expect((await modelRuntime.getAuth("openai"))?.auth.apiKey).toBe("runtime-key");
	} finally {
		await modelRuntime.dispose();
	}
});

it("logs out only from the selected credentials file", async () => {
	const other = { anthropic: { type: "api_key", key: "other" } };
	writeFileSync(defaultFile, JSON.stringify(defaultCredentials));
	writeFileSync(selectedFile, JSON.stringify({ ...selectedCredentials, ...other }));
	vi.spyOn(console, "log").mockImplementation(() => {});
	expect((await runAuth("logout", "openai")).code).toBe(0);
	expect(JSON.parse(readFileSync(selectedFile, "utf8"))).toEqual(other);
	expect(JSON.parse(readFileSync(defaultFile, "utf8"))).toEqual(defaultCredentials);
});

it("keeps legacy credential migration in the agent directory", () => {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ apiKeys: { openai: "default-key" } }));
	writeFileSync(selectedFile, JSON.stringify(selectedCredentials));
	expect(migrateAuthToAuthJson()).toEqual(["openai"]);
	expect(JSON.parse(readFileSync(defaultFile, "utf8"))).toEqual(defaultCredentials);
	expect(JSON.parse(readFileSync(selectedFile, "utf8"))).toEqual(selectedCredentials);
});

it("documents the credentials override in CLI help", () => {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	for (const help of [printHelp, printAuthCommandHelp]) {
		log.mockClear();
		help();
		expect(log).toHaveBeenCalledWith(expect.stringContaining("PI_CODING_AGENT_AUTH_FILE"));
		expect(log).toHaveBeenCalledWith(expect.stringContaining("<agent-dir>/auth.json"));
	}
});
