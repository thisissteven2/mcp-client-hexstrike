#!/usr/bin/env node
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { GoogleGenerativeAI } from "@google/generative-ai";
import * as readline from "node:readline/promises";
import * as process from "node:process";
import * as dotenv from "dotenv";
dotenv.config();

// -------------------------------
// MCP CLIENT WRAPPER
// -------------------------------
class MCPClient {
	private client: Client;
	private tools: any[] = [];
	private transport: StdioClientTransport;

	constructor() {
		// === VSCode config ===
		const command = "C:/Users/Steven/Desktop/hexstrike-ai/hexstrike-env/Scripts/python";
		const args = ["C:/Users/Steven/Desktop/hexstrike-ai/hexstrike_mcp.py", "--server", "http://127.0.0.1:8888"];
		// =====================

		this.client = new Client({ name: "ts-mcp-client", version: "1.0.0" }, { capabilities: {} });
		this.transport = new StdioClientTransport({ command, args });
	}

	// initialize: wait, connect, fetch tools
	async init() {
		console.log("⏳ Waiting 5 seconds for MCP server to initialize...");
		await new Promise((resolve) => setTimeout(resolve, 5_000));

		console.log("🔌 Connecting to MCP server...");
		this.client.connect(this.transport);

		// small safety delay
		await new Promise((resolve) => setTimeout(resolve, 200));

		console.log("📡 Fetching tools...");
		const toolsRes = await this.client.listTools();
		this.tools = toolsRes.tools || [];

		console.log("✅ Tools loaded:", this.tools.map((t) => t.name).slice(0, 50));
	}

	listTools() {
		return this.tools;
	}

	getTool(name: string) {
		return this.tools.find((t) => t.name === name);
	}

	async callTool(name: string, args: Record<string, unknown>) {
		return await this.client.callTool({
			name,
			arguments: args,
		});
	}
}

type GeminiPart = { text: string } | { functionCall: { name: string; args: any } };

interface GeminiMessage {
	role: "user" | "model";
	parts: GeminiPart[];
}

// -------------------------------
// GEMINI WRAPPER (with confirmation + tool execution)
// -------------------------------
class GeminiAgent {
	private gemini: any;
	private model: any;

	constructor() {
		const apiKey = process.env.GEMINI_API_KEY;
		if (!apiKey) {
			console.error("Missing GEMINI_API_KEY in .env");
			process.exit(1);
		}

		this.gemini = new GoogleGenerativeAI(apiKey);
		this.model = this.gemini.getGenerativeModel({
			// keep same model family you used
			model: "gemini-2.5-flash",
		});
	}

	// Remove unsupported JSON Schema fields for Gemini tool schema
	sanitizeSchema(schema: any): any {
		// If schema is missing or not an object → return minimal valid schema
		if (!schema || typeof schema !== "object") {
			return { type: "object", properties: {} };
		}

		const out: any = {
			type: typeof schema.type === "string" ? schema.type : "object",
			properties: {},
		};

		// Ensure properties is an object
		const props = (schema as any).properties;
		if (props && typeof props === "object") {
			for (const key of Object.keys(props)) {
				const val: any = props[key];

				if (val && typeof val === "object" && typeof val.type === "string") {
					// Keep only the type
					out.properties[key] = { type: val.type };
				} else {
					// Fallback type for Gemini
					out.properties[key] = { type: "string" };
				}
			}
		}

		// required must be an array of strings
		const required = (schema as any).required;
		if (Array.isArray(required)) {
			out.required = required.filter((x) => typeof x === "string");
		}

		return out;
	}

	// Build gemini tools block: one object with functionDeclarations array
	wrapTools(mcpTools: any[]) {
		const fns = (mcpTools || []).map((t) => {
			const params = t.input_schema ?? t.inputSchema ?? { type: "object", properties: {} };
			return {
				name: t.name,
				description: t.description ?? "",
				parameters: this.sanitizeSchema(t.input_schema ?? { type: "object", properties: {} }),
			};
		});

		return [
			{
				functionDeclarations: fns,
			},
		];
	}

	// Ask Gemini, detect functionCall, ask user, execute via mcp, feed result back
	async ask(prompt: string, mcp: MCPClient, rl: readline.Interface) {
		const mcpTools = mcp.listTools();
		const toolsForGemini = this.wrapTools(mcpTools);

		// System → merged into first user message (Gemini 2.x does NOT allow role=system)
		const systemInstruction = `
You are an MCP-aware agent that performs multi-step tool calling.
Rules:
1. You may call zero or more tools in sequence until the task is finished.
2. When you want to call a tool, respond with a functionCall { name, args }.
3. Wait for the tool result before planning the next step.
4. After receiving tool output, you may call another tool or finish with plain text.
5. Never invent tools that are not in the provided list.
`;

		// Gemini-compatible message format
		let messages: GeminiMessage[] = [
			{
				role: "user",
				parts: [{ text: systemInstruction }, { text: prompt }],
			},
		];

		const normalizeRole = (role: string) => {
			if (role === "assistant") return "model";
			if (role !== "user" && role !== "model") return "user";
			return role;
		};

		const addMessage = (role: string, text: string) => {
			messages.push({
				role: normalizeRole(role),
				parts: [{ text }],
			});
		};

		while (true) {
			// Ask Gemini what to do next
			const response = await this.model.generateContent({
				model: "gemini-2.5-flash",
				contents: messages,
				tools: toolsForGemini,
			});

			const candidate = response?.response?.candidates?.[0];
			if (!candidate) return "Empty response from Gemini.";

			const parts = candidate.content?.parts ?? [];

			let textBuffer = "";
			let fnCall: null | { name: string; args: any } = null;

			for (const p of parts) {
				if (p.text) textBuffer += p.text + "\n";
				if (p.functionCall) {
					fnCall = {
						name: p.functionCall.name,
						args: p.functionCall.args ?? {},
					};
				}
			}

			// If Gemini answers with plain text → final answer
			if (!fnCall) {
				return textBuffer.trim() || "(empty)";
			}

			// Show reasoning before tool call
			if (textBuffer.trim()) {
				console.log("\n[Gemini explanation]\n" + textBuffer.trim() + "\n");
			}

			console.log(`Proposed tool: ${fnCall.name}`);
			console.log("Arguments:", fnCall.args);

			const confirm = (await rl.question("Run this tool? (yes/no): ")).trim().toLowerCase();
			if (!["yes", "y"].includes(confirm)) {
				return "User declined to proceed.";
			}

			console.log(`\n[EXEC] Running MCP tool ${fnCall.name} ...`);

			let toolResult;
			try {
				toolResult = await mcp.callTool(fnCall.name, fnCall.args);
			} catch (err) {
				console.error("[ERROR] Tool failed:", err);
				addMessage("user", `Tool "${fnCall.name}" failed with error: ${err}`);
				continue;
			}

			const toolText = typeof toolResult === "string" ? toolResult : JSON.stringify(toolResult, null, 2);

			console.log("\n[Tool output preview]");
			console.log(toolText.slice(0, 1500));

			// Add tool result in Gemini tool-call format
			messages.push({
				role: "model",
				parts: [
					{
						functionCall: {
							name: fnCall.name,
							args: fnCall.args,
						},
					},
				],
			});

			messages.push({
				role: "user",
				parts: [
					{
						text: `Tool "${fnCall.name}" has completed.\n` + `Output:\n${toolText}\n\n` + `What should we do next?`,
					},
				],
			});
		}
	}
}

// -------------------------------
// MAIN CLI
// -------------------------------
async function main() {
	const rl = readline.createInterface({
		input: process.stdin,
		output: process.stdout,
	});

	console.log("Connecting to MCP server...");

	const mcp = new MCPClient();
	await mcp.init();

	const agent = new GeminiAgent();

	while (true) {
		console.log("\n=== Commands ===");
		console.log("g = Gemini (LLM-driven scan/workflow)");
		console.log("l = List tools");
		console.log("q = Quit\n");

		const cmd = (await rl.question("Choose: ")).trim();

		if (cmd === "q") break;

		if (cmd === "l") {
			const tools = mcp.listTools();
			tools.forEach((t: any, i: number) => {
				console.log(`${i + 1}. ${t.name}  — ${t.description ?? ""}`);
			});
			continue;
		}

		if (cmd === "g") {
			const prompt = await rl.question("Ask Gemini (it can propose tools; you will be asked to confirm):\n> ");
			try {
				const out = await agent.ask(prompt, mcp, rl);
				console.log("\n=== Gemini Response ===\n" + out + "\n");
			} catch (err) {
				console.error("Error during Gemini interaction:", err);
			}
			continue;
		}

		// direct tool invocation by number (optional)
		const maybeNum = Number(cmd);
		if (!Number.isNaN(maybeNum)) {
			const idx = maybeNum - 1;
			const tool = mcp.listTools()[idx];
			if (!tool) {
				console.log("Invalid tool number");
				continue;
			}
			const argStr = (await rl.question(`JSON args for ${tool.name} (or {}): `)) || "{}";
			let args;
			try {
				args = JSON.parse(argStr);
			} catch {
				console.log("Invalid JSON");
				continue;
			}
			try {
				const result = await mcp.callTool(tool.name, args);
				console.log("\n=== TOOL OUTPUT ===\n", JSON.stringify(result, null, 2));
			} catch (err) {
				console.error("Tool call failed:", err);
			}
			continue;
		}

		console.log("Unknown command.");
	}

	rl.close();
	process.exit(0);
}

main().catch((e) => {
	console.error("Fatal error:", e);
	process.exit(1);
});
