import type { App } from "obsidian";
import { Notice } from "obsidian";
import { OllamaBackend } from "./ollama-backend";
import { createCloudAiBackend } from "./cloud-backend";
import type { RecorderSettings } from "./settings";
import { BASE_PROMPT, SummaryTemplate } from "./templates";

export { listOllamaModels, modelLabel, matchInstalled, OllamaBackend, type OllamaModel } from "./ollama-backend";
export {
	CloudAiBackend,
	createCloudAiBackend,
	hasCloudApiKey,
	isSecretStorageAvailable,
	resolveCloudApiKey,
	setCloudSecret,
	PROVIDER_PRESETS,
	DEFAULT_CLOUD_BASE_URL,
	DEFAULT_CLOUD_MODEL,
	type ProviderPreset,
} from "./cloud-backend";

/** Context for the user message (`{{note_title}}`, `{{date}}`, `{{duration}}`, `{{speakers}}`). */
export interface SummaryContext {
	noteTitle: string;
	date: string;
	duration: string;
	speakers: string;
}

/** A summary backend turns a `(system, user)` prompt pair into the model's raw text answer. */
export interface SummaryBackend {
	complete(system: string, user: string): Promise<string>;
}

const MAX_CHARS = 60000;
const RETRY_NOTE = "Your previous answer was not valid JSON. Return only the JSON object.";

const userMessage = (ctx: SummaryContext, transcript: string) => `Note: ${ctx.noteTitle}
Date: ${ctx.date} · Duration: ${ctx.duration} · Speakers: ${ctx.speakers}

Transcript:
"""
${transcript.length > MAX_CHARS ? transcript.slice(0, MAX_CHARS) + "\n[…transcript truncated: it was too long to include in full]" : transcript}
"""`;

/** Returns an Ollama backend for the given settings. */
function ollamaBackend(s: RecorderSettings): SummaryBackend {
	return new OllamaBackend(s.ollamaUrl, s.ollamaModel);
}

/**
 * Selects the summary backend configured in the settings.
 *
 * When provider is "cloud" (or "openai") this returns a facade that:
 *   1. Tries the Cloud AI backend first.
 *   2. On any failure, falls back to Ollama and shows an Obsidian Notice.
 *   3. If Ollama also fails, throws an error that includes both failure messages.
 */
export function createSummaryBackend(s: RecorderSettings, app?: App): SummaryBackend {
	const isCloud = s.summaryProvider === "cloud" || s.summaryProvider === "openai";
	if (!isCloud) {
		return ollamaBackend(s);
	}

	// Build the Cloud backend eagerly so key/configuration errors surface immediately on first use.
	let cloudBackend: SummaryBackend;
	let cloudInitError: Error | null = null;
	try {
		cloudBackend = createCloudAiBackend({
			model: s.cloudModel || s.openaiModel,
			baseUrl: s.cloudBaseUrl || s.openaiBaseUrl,
			app,
		});
	} catch (e) {
		cloudInitError = e as Error;
	}

	const ollama = ollamaBackend(s);

	return {
		async complete(system: string, user: string): Promise<string> {
			// If Cloud AI failed to initialise (e.g. missing API key), surface that error immediately.
			if (cloudInitError) throw cloudInitError;

			try {
				return await cloudBackend.complete(system, user);
			} catch (cloudErr) {
				const cloudMsg = (cloudErr as Error).message ?? String(cloudErr);
				console.error("[summarizer] Cloud AI backend failed, falling back to Ollama:", cloudMsg);
				new Notice(
					`⚠️ Cloud AI summary failed — falling back to Ollama.\nError: ${cloudMsg}`,
					12000,
				);

				try {
					return await ollama.complete(system, user);
				} catch (ollamaErr) {
					const ollamaMsg = (ollamaErr as Error).message ?? String(ollamaErr);
					throw new Error(`Both Cloud AI and Ollama failed.\nCloud AI: ${cloudMsg}\nOllama: ${ollamaMsg}`);
				}
			}
		},
	};
}

/** Strips `<think>` blocks, extracts the outermost `{…}` and validates that it is a JSON object. */
function parseObject(text: string): Record<string, unknown> {
	const raw = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
	const parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Model did not return a JSON object");
	return parsed as Record<string, unknown>;
}

async function ask(backend: SummaryBackend, system: string, user: string): Promise<Record<string, unknown>> {
	return parseObject(await backend.complete(system, user));
}

/**
 * Summarises a transcript with the given template and returns the model's JSON object.
 * Retries once if the model returns invalid JSON; throws if it fails again (backend errors are not retried).
 */
export async function summarize(
	backend: SummaryBackend,
	template: SummaryTemplate,
	ctx: SummaryContext,
	transcript: string,
): Promise<Record<string, unknown>> {
	const system = `${BASE_PROMPT}\n\n${template.prompt}`;
	const user = userMessage(ctx, transcript);
	try {
		return await ask(backend, system, user);
	} catch (e) {
		if (!(e instanceof SyntaxError) && !String((e as Error).message).startsWith("Model did not")) throw e;
		return ask(backend, `${system}\n\n${RETRY_NOTE}`, user);
	}
}
