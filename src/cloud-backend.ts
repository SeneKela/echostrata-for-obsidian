import type { App } from "obsidian";
import { requestUrl } from "obsidian";
import type { SummaryBackend } from "./summarizer";

/** Hard timeout for an HTTP request to the third-party AI provider. */
const CLOUD_TIMEOUT_MS = 90_000;

export interface ProviderPreset {
	id: string;
	name: string;
	baseUrl: string;
	defaultModel: string;
	placeholderKey?: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
	{
		id: "openrouter",
		name: "OpenRouter",
		baseUrl: "https://openrouter.ai/api/v1",
		defaultModel: "openai/gpt-4o-mini",
		placeholderKey: "sk-or-v1-…",
	},
	{
		id: "openai",
		name: "OpenAI",
		baseUrl: "https://api.openai.com/v1",
		defaultModel: "gpt-4o-mini",
		placeholderKey: "sk-proj-…",
	},
	{
		id: "groq",
		name: "Groq",
		baseUrl: "https://api.groq.com/openai/v1",
		defaultModel: "llama-3.3-70b-versatile",
		placeholderKey: "gsk_…",
	},
	{
		id: "deepseek",
		name: "DeepSeek",
		baseUrl: "https://api.deepseek.com/v1",
		defaultModel: "deepseek-chat",
		placeholderKey: "sk-…",
	},
	{
		id: "custom",
		name: "Custom (OpenAI-compatible)",
		baseUrl: "",
		defaultModel: "",
		placeholderKey: "API key…",
	},
];

export const DEFAULT_CLOUD_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_CLOUD_MODEL = "openai/gpt-4o-mini";

/** Instruction appended to the system prompt so models return clean JSON. */
const JSON_ONLY_INSTRUCTION =
	"\n\nIMPORTANT: Return ONLY the JSON object described above. Do not include any other text, " +
	"markdown fences, or commentary before or after the JSON object.";

/** Primary secret storage key for Cloud / Third-Party AI API key. */
export const CLOUD_SECRET_KEY = "echostrata-ai-api-key";
const LEGACY_OPENAI_SECRET_KEY = "echostrata-openai-api-key";

/** Accesses Obsidian's secret storage API when available. */
function getSecretStorage(app?: App): { getSecret: (id: string) => string | null; setSecret: (id: string, val: string) => void } | null {
	const explicit = (app as unknown as { secretStorage?: { getSecret?: (id: string) => string | null; setSecret?: (id: string, val: string) => void } })?.secretStorage;
	if (explicit) return explicit as { getSecret: (id: string) => string | null; setSecret: (id: string, val: string) => void };

	const globalApp = typeof window !== "undefined"
		? (window as unknown as { app?: { secretStorage?: { getSecret?: (id: string) => string | null; setSecret?: (id: string, val: string) => void } } })?.app
		: (globalThis as unknown as { app?: { secretStorage?: { getSecret?: (id: string) => string | null; setSecret?: (id: string, val: string) => void } } })?.app;

	return (globalApp?.secretStorage as { getSecret: (id: string) => string | null; setSecret: (id: string, val: string) => void }) ?? null;
}

/** Checks whether Obsidian's secret storage API is available at runtime. */
export function isSecretStorageAvailable(app?: App): boolean {
	const storage = getSecretStorage(app);
	return Boolean(storage && typeof storage.getSecret === "function" && typeof storage.setSecret === "function");
}

/** Sets or removes the API key in Obsidian's secret storage. */
export function setCloudSecret(app: App, key: string): boolean {
	const storage = getSecretStorage(app);
	if (storage && typeof storage.setSecret === "function") {
		try {
			storage.setSecret(CLOUD_SECRET_KEY, key.trim());
			// Also update legacy key if it existed to avoid desync
			try { storage.setSecret(LEGACY_OPENAI_SECRET_KEY, key.trim()); } catch { /* ignore */ }
			return true;
		} catch (e) {
			console.error("[CloudAiBackend] Failed to set secret in secretStorage", e);
			return false;
		}
	}
	return false;
}

/** Checks whether an API key is available and reports where it comes from. */
export function hasCloudApiKey(app?: App): { hasKey: boolean; source: "secret" | "env" | null; envName?: string } {
	const storage = getSecretStorage(app);
	if (storage && typeof storage.getSecret === "function") {
		try {
			const val = storage.getSecret(CLOUD_SECRET_KEY) || storage.getSecret(LEGACY_OPENAI_SECRET_KEY);
			if (typeof val === "string" && val.trim().length > 0) {
				return { hasKey: true, source: "secret" };
			}
		} catch {
			// ignore
		}
	}

	if (typeof process !== "undefined" && process.env) {
		const envVars = ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "GROQ_API_KEY", "DEEPSEEK_API_KEY", "AI_API_KEY"];
		for (const envName of envVars) {
			const v = process.env[envName];
			if (typeof v === "string" && v.trim().length > 0) {
				return { hasKey: true, source: "env", envName };
			}
		}
	}

	return { hasKey: false, source: null };
}

/** Resolves the API key from secret storage or environment. */
export function resolveCloudApiKey(app?: App): string | null {
	const status = hasCloudApiKey(app);
	if (!status.hasKey) return null;

	if (status.source === "secret") {
		const storage = getSecretStorage(app);
		try {
			const val = storage?.getSecret(CLOUD_SECRET_KEY) || storage?.getSecret(LEGACY_OPENAI_SECRET_KEY);
			if (typeof val === "string" && val.trim().length > 0) return val.trim();
		} catch {
			// ignore
		}
	}

	if (typeof process !== "undefined" && process.env) {
		const envVars = ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "GROQ_API_KEY", "DEEPSEEK_API_KEY", "AI_API_KEY"];
		for (const envName of envVars) {
			const v = process.env[envName];
			if (typeof v === "string" && v.trim().length > 0) return v.trim();
		}
	}

	return null;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("Cloud AI request timed out. Try again or switch to Ollama.")), ms);
	});
	return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

interface CloudCompletion {
	choices?: Array<{ message?: { content?: unknown } }>;
	error?: { message?: string };
}

function httpError(status: number, endpoint: string, errorJson?: unknown): Error {
	const errObj = (errorJson as CloudCompletion)?.error;
	const customMsg = errObj?.message ? `: ${errObj.message}` : "";

	if (status === 401 || status === 403) {
		return new Error(`Authentication failed${customMsg}. Check your API key in settings.`);
	}
	if (status === 429) {
		return new Error(`Rate or quota limit reached${customMsg}. Check your provider credits or try again later.`);
	}
	if (status === 404) {
		return new Error(`Endpoint or model not found (HTTP 404)${customMsg}. Check the Base URL and model name in settings.`);
	}
	return new Error(`API request failed (HTTP ${status}, ${endpoint})${customMsg}.`);
}

/**
 * Summary backend that connects to any OpenAI-compatible provider or router
 * (OpenRouter, OpenAI, Groq, DeepSeek, Together, local proxies, etc.).
 */
export class CloudAiBackend implements SummaryBackend {
	private readonly endpointUrl: string;

	constructor(
		private readonly apiKey: string,
		private readonly model: string = DEFAULT_CLOUD_MODEL,
		baseUrl: string = DEFAULT_CLOUD_BASE_URL,
	) {
		const cleanBase = baseUrl.trim().replace(/\/+$/, "");
		this.endpointUrl = cleanBase.endsWith("/chat/completions") ? cleanBase : `${cleanBase}/chat/completions`;
	}

	async complete(system: string, user: string): Promise<string> {
		const isReasoning = /(^|\/)(o[13]|deepseek-r1|r1)(-|$)/i.test(this.model);

		const buildBody = (includeResponseFormat: boolean, includeTemp: boolean) => {
			const b: Record<string, unknown> = {
				model: this.model,
				messages: isReasoning
					? [{ role: "user", content: `${system}${JSON_ONLY_INSTRUCTION}\n\n${user}` }]
					: [
						{ role: "system", content: `${system}${JSON_ONLY_INSTRUCTION}` },
						{ role: "user", content: user },
					],
			};
			if (!isReasoning && includeTemp) {
				b.temperature = 0.2;
			}
			if (!isReasoning && includeResponseFormat) {
				b.response_format = { type: "json_object" };
			}
			return b;
		};

		const headers: Record<string, string> = {
			"Authorization": `Bearer ${this.apiKey}`,
			"Content-Type": "application/json",
		};

		// Helpful headers for OpenRouter rankings and app attribution
		if (this.endpointUrl.includes("openrouter.ai")) {
			headers["HTTP-Referer"] = "https://obsidian.md";
			headers["X-Title"] = "Echostrata";
		}

		// Try standard JSON mode first
		let res = await withTimeout(
			requestUrl({
				url: this.endpointUrl,
				method: "POST",
				headers,
				body: JSON.stringify(buildBody(true, true)),
				throw: false,
			}),
			CLOUD_TIMEOUT_MS,
		);

		// If provider rejects response_format or temperature (HTTP 400), retry gracefully without them
		if (res.status === 400 && (String(res.text).includes("response_format") || String(res.text).includes("temperature") || String(res.text).includes("unsupported"))) {
			res = await withTimeout(
				requestUrl({
					url: this.endpointUrl,
					method: "POST",
					headers,
					body: JSON.stringify(buildBody(false, false)),
					throw: false,
				}),
				CLOUD_TIMEOUT_MS,
			);
		}

		if (res.status !== 200) {
			console.error("[CloudAiBackend] chat completion failed", res.status, res.text.slice(0, 500));
			throw httpError(res.status, this.endpointUrl, res.json);
		}

		const data = res.json as CloudCompletion | null;
		const content = data?.choices?.[0]?.message?.content;
		if (typeof content !== "string" || !content.trim()) {
			throw new Error("Provider returned an empty response. Try again or switch to Ollama.");
		}
		return content;
	}
}

export interface CreateCloudAiBackendOptions {
	apiKey?: string;
	model?: string;
	baseUrl?: string;
	app?: App;
}

/** Creates a `CloudAiBackend` from settings, or throws a user-facing error if the API key is missing. */
export function createCloudAiBackend(opts: CreateCloudAiBackendOptions = {}): CloudAiBackend {
	const apiKey = opts.apiKey || resolveCloudApiKey(opts.app);
	if (!apiKey) {
		throw new Error(
			"AI API key is not set. Configure your API key in Echostrata settings (stored securely in Obsidian), " +
			"or set the OPENROUTER_API_KEY / OPENAI_API_KEY environment variable.",
		);
	}

	const model = (opts.model || DEFAULT_CLOUD_MODEL).trim() || DEFAULT_CLOUD_MODEL;
	const baseUrl = (opts.baseUrl || DEFAULT_CLOUD_BASE_URL).trim() || DEFAULT_CLOUD_BASE_URL;

	return new CloudAiBackend(apiKey, model, baseUrl);
}
