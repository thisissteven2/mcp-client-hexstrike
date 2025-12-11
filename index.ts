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

	// 🔥 NOW WE CONNECT HERE — not in the constructor
	async init() {
		console.log("⏳ Waiting 5 seconds for MCP server to initialize...");
		await new Promise((resolve) => setTimeout(resolve, 5_000));

		console.log("🔌 Connecting to MCP server...");
		this.client.connect(this.transport);

		// extra 200ms for safety
		await new Promise((resolve) => setTimeout(resolve, 200));

		console.log("📡 Fetching tools...");
		const toolsRes = await this.client.listTools();
		this.tools = toolsRes.tools;

		console.log(
			"✅ Tools loaded:",
			this.tools.map((t) => t.name)
		);
	}

	listTools() {
		return this.tools;
	}

	getTool(name: string) {
		return this.tools.find((t) => t.name === name);
	}

	async callTool(name: string, args: Record<string, unknown>) {
		return await this.client.callTool(name as any, args as any);
	}
}

// -------------------------------
// GEMINI WRAPPER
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
			model: "gemini-2.5-flash",
		});
	}

	// Convert MCP tools → Gemini Function Declarations
	wrapTools(mcpTools: any[]): any[] {
		return mcpTools.map((t) => ({
			functionDeclarations: [
				{
					name: t.name,
					description: t.description ?? "",
					parameters: t.input_schema ?? { type: "object", properties: {} },
				},
			],
		}));
	}

	async ask(prompt: string, mcpTools: any[]) {
		const geminiTools = this.wrapTools(mcpTools);

		return await this.model.generateContent({
			contents: [
				{
					role: "user",
					parts: [{ text: prompt }],
				},
			],
			tools: geminiTools,
		});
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
		console.log("\n=== MCP Tools ===");
		// mcp.listTools().forEach((t, idx) => console.log(`${idx + 1}. ${t.name}`));

		console.log("g = Gemini LLM");
		console.log("q = Quit\n");

		const cmd = await rl.question("Choose: ");

		if (cmd === "q") break;

		if (cmd === "g") {
			const prompt = await rl.question("Ask Gemini (it can call MCP tools automatically): ");

			const res = await agent.ask(prompt, mcp.listTools());
			console.log(JSON.stringify(res.response, null, 2));
			continue;
		}

		const idx = Number(cmd) - 1;
		const tool = mcp.listTools()[idx];
		if (!tool) {
			console.log("Invalid tool");
			continue;
		}

		const argStr = (await rl.question(`JSON args for ${tool.name} (or {}): `)) || "{}";

		const args = JSON.parse(argStr);

		const output = await mcp.callTool(tool.name, args);
		console.log("\n=== TOOL OUTPUT ===");
		console.log(JSON.stringify(output, null, 2));
	}

	rl.close();
}

main();
