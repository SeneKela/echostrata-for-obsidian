import { requestUrl } from "obsidian";
import { formatBytes } from "./system";
import type { SummaryBackend } from "./summarizer";

export interface OllamaModel {
	name: string;
	size: number; // bytes
	parameterSize?: string; // e.g. "4.0B"
}

/** Returns every model installed in Ollama, or null when Ollama is not reachable. */
export async function listOllamaModels(baseUrl: string): Promise<OllamaModel[] | null> {
	try {
		const res = await requestUrl({ url: `${baseUrl.replace(/\/$/, "")}/api/tags`, throw: false });
		if (res.status !== 200) return null;
		const json = res.json as { models?: Array<{ name?: string; model?: string; size?: number; details?: { parameter_size?: string } }> };
		return (json.models ?? [])
			.map((m): OllamaModel => ({
				name: String(m.name ?? m.model),
				size: Number(m.size ?? 0),
				parameterSize: m.details?.parameter_size ? String(m.details.parameter_size) : undefined,
			}))
			.filter((m) => !!m.name)
			.sort((a, b) => a.name.localeCompare(b.name));
	} catch {
		return null;
	}
}

/** "qwen3:8b  (8.2B · 5.20 GB)" */
export function modelLabel(m: OllamaModel): string {
	const meta = [m.parameterSize, m.size ? formatBytes(m.size) : ""].filter(Boolean).join(" · ");
	return meta ? `${m.name}  (${meta})` : m.name;
}

/** Matches "llama3" to "llama3:latest" etc. Returns the installed name or null. */
export function matchInstalled(names: string[], wanted: string): string | null {
	if (names.includes(wanted)) return wanted;
	if (!wanted.includes(":") && names.includes(`${wanted}:latest`)) return `${wanted}:latest`;
	if (wanted.endsWith(":latest") && names.includes(wanted.slice(0, -7))) return wanted.slice(0, -7);
	return null;
}

/** Summary backend that talks to a local Ollama server via `/api/chat`. */
export class OllamaBackend implements SummaryBackend {
	constructor(
		private readonly baseUrl: string,
		private readonly model: string,
	) {}

	async complete(system: string, user: string): Promise<string> {
		const res = await requestUrl({
			url: `${this.baseUrl.replace(/\/$/, "")}/api/chat`,
			method: "POST",
			contentType: "application/json",
			body: JSON.stringify({
				model: this.model,
				messages: [
					{ role: "system", content: system },
					{ role: "user", content: user },
				],
				stream: false,
				format: "json",
				think: false,
				options: { temperature: 0.2, num_ctx: 32768 },
			}),
			throw: false,
		});
		if (res.status !== 200) throw new Error(`Ollama returned HTTP ${res.status}`);
		return String((res.json as { message?: { content?: string } }).message?.content ?? "");
	}
}
