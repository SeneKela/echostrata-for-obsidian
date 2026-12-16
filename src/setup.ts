import { App, Modal, Notice, Platform, setIcon } from "obsidian";
import * as fs from "fs";
import type NoteRecorderPlugin from "./main";
import { listAudioInputs, LOOPBACK_RE } from "./devices";
import { downloadFile, findBrew, findWhisper, formatBytes, openApp, pickFile, postNdjson, run, runInTerminal } from "./system";
import { getModel, modelPathFor, modelUrl } from "./transcriber";
import {
	listOllamaModels,
	matchInstalled,
	modelLabel,
	OllamaModel,
	PROVIDER_PRESETS,
	DEFAULT_CLOUD_BASE_URL,
	DEFAULT_CLOUD_MODEL,
	createCloudAiBackend,
	hasCloudApiKey,
	isSecretStorageAvailable,
	setCloudSecret,
} from "./summarizer";
import { buildHelper, canBuildHelper, helperBuilt, nativeSupported, openScreenRecordingSettings } from "./native-audio";

type Status = "ok" | "missing" | "optional" | "working";

interface Picker {
	label: string;
	placeholder?: string; // shown as first, unselectable-looking option when value is not in options
	options: Array<{ value: string; label: string }>;
	value: string;
	onChange: (v: string) => void;
	button?: { label: string; cta?: boolean; run: () => void };
}

interface InputField {
	label?: string;
	placeholder?: string;
	type?: "text" | "password";
	value?: string;
	buttonLabel: string;
	onSubmit: (val: string) => void;
}

interface Row {
	status: Status;
	title: string;
	desc: string;
	picker?: Picker;
	pickers?: Picker[];
	input?: InputField;
	render?: (body: HTMLElement) => void;
	actions?: Array<{ label: string; cta?: boolean; run: () => void }>;
	progress?: number | null; // 0..1, null = indeterminate
	log?: string;
}

const SUGGESTED_OLLAMA = [
	{ name: "qwen3:4b", size: "~2.6 GB" },
	{ name: "qwen3:8b", size: "~5.2 GB" },
];

const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";

/** Guided, terminal-free setup (mirrors the "Install what is missing" flow). */
export class SetupModal extends Modal {
	private rows: Record<string, Row> = {};
	private listEl!: HTMLElement;
	private busy = new Set<string>();

	constructor(app: App, private readonly plugin: NoteRecorderPlugin) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("nrt-setup");
		this.titleEl.setText("Note Recorder — setup");
		this.contentEl.createEl("p", {
			cls: "nrt-setup-intro",
			text: "Everything runs locally on your Mac by default. Choose your audio sources and summary provider.",
		});
		this.listEl = this.contentEl.createDiv({ cls: "nrt-setup-list" });
		const footer = this.contentEl.createDiv({ cls: "nrt-setup-footer" });
		footer.createEl("button", { text: "Re-check" }).addEventListener("click", () => void this.check());
		footer.createEl("button", { text: "Done", cls: "mod-cta" }).addEventListener("click", () => this.close());
		void this.check();
	}

	private async check(): Promise<void> {
		const s = this.plugin.settings;
		if (!Platform.isMacOS) {
			this.rows.os = { status: "optional", title: "macOS", desc: "System-audio capture targets macOS. Microphone recording works everywhere." };
		}

		// 1. Microphone permission
		let micOk = false;
		try {
			const st = await navigator.mediaDevices.getUserMedia({ audio: true });
			st.getTracks().forEach((t) => t.stop());
			micOk = true;
		} catch {
			/* denied */
		}
		this.rows.mic = micOk
			? { status: "ok", title: "Microphone access", desc: "Granted." }
			: {
				status: "missing",
				title: "Microphone access",
				desc: "Allow Obsidian in System Settings → Privacy & Security → Microphone, then restart Obsidian.",
				actions: [{ label: "Open privacy settings", run: () => void run("open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"]) }],
			};

		// 2a. Built-in system audio (ScreenCaptureKit helper)
		const dir = this.plugin.pluginDir;
		if (!this.busy.has("native")) {
			const want = s.systemDeviceId === "native";
			if (!nativeSupported()) {
				this.rows.native = { status: "optional", title: "Built-in system audio", desc: "Requires macOS 13 Ventura or later — use BlackHole below." };
			} else if (helperBuilt(dir)) {
				this.rows.native = {
					status: want ? "ok" : "optional",
					title: "Built-in system audio",
					desc: "Ready. On first recording, allow Obsidian under Screen & System Audio Recording, then restart Obsidian.",
					actions: [{ label: "Permission settings", run: () => openScreenRecordingSettings() }],
				};
			} else if (await canBuildHelper()) {
				this.rows.native = {
					status: want ? "missing" : "optional",
					title: "Built-in system audio",
					desc: "Compiles a tiny local helper (one time, ~30 s) that captures your Mac's audio via ScreenCaptureKit.",
					actions: [{ label: "Prepare", cta: true, run: () => void this.buildNative() }],
				};
			} else {
				this.rows.native = {
					status: want ? "missing" : "optional",
					title: "Built-in system audio",
					desc: "Needs Apple's Command Line Tools (free). Install, then press Re-check.",
					actions: [{ label: "Install tools", cta: true, run: () => void run("/usr/bin/xcode-select", ["--install"]) }],
				};
			}
		}

		// 2b. BlackHole (alternative)
		const inputs = await listAudioInputs().catch(() => [] as MediaDeviceInfo[]);
		const loop = inputs.find((d) => d.deviceId !== "default" && LOOPBACK_RE.test(d.label));
		this.rows.system = loop
			? {
				status: s.systemDeviceId === "native" ? "optional" : "ok",
				title: "Loopback device — alternative",
				desc: `Found “${loop.label}”. Route output through a Multi-Output Device to use it.`,
				actions: [{ label: "Audio MIDI Setup", run: () => openApp("Audio MIDI Setup") }],
			}
			: {
				status: s.systemDeviceId === "native" || s.systemDeviceId === "none" ? "optional" : "missing",
				title: "BlackHole — alternative",
				desc: "Only needed if built-in capture isn't available.",
				actions: [{ label: "Install BlackHole", run: () => runInTerminal("brew install --cask blackhole-2ch && echo '✅ Done — restart Obsidian'") }],
			};

		// 3. whisper.cpp
		const whisper = findWhisper(s.whisperPath);
		const brew = findBrew();
		const locate = { label: "Locate on this Mac…", run: () => void this.locateWhisper() };
		if (!this.busy.has("whisper")) {
			this.rows.whisper = whisper
				? { status: "ok", title: "Speech engine (whisper.cpp)", desc: whisper }
				: brew
					? {
						status: "missing",
						title: "Speech engine (whisper.cpp)",
						desc: "Installs Homebrew's whisper-cpp (uses Apple Silicon GPU via Metal), or pick an existing whisper-cli binary.",
						actions: [{ label: "Install", cta: true, run: () => void this.installWhisper(brew) }, locate],
					}
					: {
						status: "missing",
						title: "Speech engine (whisper.cpp)",
						desc: "Already have whisper-cli somewhere? Locate it. Otherwise install Homebrew from brew.sh, then press Re-check.",
						actions: [locate, { label: "Open brew.sh", run: () => window.open("https://brew.sh") }],
					};
		}

		// 4. Speech model
		const model = getModel(s.whisperModel);
		if (!this.busy.has("model")) {
			this.rows.model = fs.existsSync(modelPathFor(this.plugin.modelsDir, model.id))
				? { status: "ok", title: "Speech model", desc: model.label }
				: {
					status: "missing",
					title: "Speech model",
					desc: `${model.label} — ${model.size}. Change the model in settings.`,
					actions: [{ label: "Download", cta: true, run: () => void this.downloadModel() }],
				};
		}

		// 5. Summary provider (Ollama or Cloud AI)
		if (!this.busy.has("summary")) this.rows.summary = await this.summaryRow();

		this.draw();
	}

	private async summaryRow(): Promise<Row> {
		const s = this.plugin.settings;
		const isCloud = s.summaryProvider === "cloud" || s.summaryProvider === "openai";
		const title = isCloud ? "Summaries (Cloud AI)" : "Summaries (Ollama)";
		if (!s.summaryEnabled) {
			return { status: "optional", title, desc: "Disabled in settings." };
		}

		const models = isCloud ? null : await listOllamaModels(s.ollamaUrl);
		const names = (models ?? []).map((m) => m.name);
		const current = matchInstalled(names, s.ollamaModel);
		const keyStatus = hasCloudApiKey(this.plugin.app);

		let status: Status;
		let desc: string;
		if (isCloud) {
			status = keyStatus.hasKey ? "ok" : "missing";
			desc = keyStatus.hasKey
				? "Ready. Summaries will be generated with your configured Cloud AI provider."
				: "Cloud AI requires an API key (e.g. OpenRouter, OpenAI, Groq, DeepSeek).";
		} else if (!models) {
			status = "optional";
			desc = "Ollama is not reachable. Install and open it for local summaries, or switch to Cloud AI.";
		} else if (!models.length) {
			status = "missing";
			desc = "Ollama is running but has no models yet. Download one below, or switch to Cloud AI.";
		} else if (current) {
			status = "ok";
			desc = `${models.length} model${models.length > 1 ? "s" : ""} installed. Choose which one writes your summaries.`;
		} else {
			status = "missing";
			desc = `“${s.ollamaModel}” is not installed. Choose one of your installed models.`;
		}

		return {
			status,
			title,
			desc,
			render: (body) => this.renderSummary(body, models, current),
		};
	}

	private field(group: HTMLElement, name: string, desc: string): { control: HTMLElement; nameEl: HTMLElement } {
		const f = group.createDiv({ cls: "nrt-setup-field" });
		const info = f.createDiv({ cls: "nrt-setup-field-info" });
		const nameEl = info.createDiv({ cls: "nrt-setup-field-name", text: name });
		if (desc) info.createDiv({ cls: "nrt-setup-field-desc", text: desc });
		return { control: f.createDiv({ cls: "nrt-setup-field-control" }), nameEl };
	}

	private renderSummary(body: HTMLElement, models: OllamaModel[] | null, current: string | null): void {
		const s = this.plugin.settings;
		const wrap = body.createDiv({ cls: "nrt-provider" });

		const isCloudActive = s.summaryProvider === "cloud" || s.summaryProvider === "openai";

		// Provider choice
		const seg = wrap.createDiv({ cls: "nrt-seg", attr: { role: "radiogroup", "aria-label": "Summary provider" } });
		const options: Array<{ id: "ollama" | "cloud"; title: string; sub: string; icon: string }> = [
			{ id: "ollama", title: "Ollama", sub: "Local · private · free", icon: "laptop" },
			{ id: "cloud", title: "Cloud AI", sub: "OpenRouter · OpenAI · Groq…", icon: "cloud" },
		];
		for (const o of options) {
			const active = o.id === "cloud" ? isCloudActive : s.summaryProvider === "ollama";
			const btn = seg.createEl("button", {
				cls: "nrt-seg-item" + (active ? " is-active" : ""),
				attr: { type: "button", role: "radio", "aria-checked": String(active) },
			});
			setIcon(btn.createSpan({ cls: "nrt-seg-icon" }), o.icon);
			const text = btn.createDiv({ cls: "nrt-seg-text" });
			text.createDiv({ cls: "nrt-seg-title", text: o.title });
			text.createDiv({ cls: "nrt-seg-sub", text: o.sub });
			btn.addEventListener("click", () => {
				if (o.id === "cloud" && isCloudActive) return;
				if (o.id === "ollama" && s.summaryProvider === "ollama") return;

				s.summaryProvider = o.id;
				void this.plugin.saveSettings().then(() => this.check());
			});
		}

		if (isCloudActive) {
			const note = wrap.createDiv({ cls: "nrt-callout" });
			setIcon(note.createSpan({ cls: "nrt-callout-icon" }), "info");
			note.createSpan({
				text: "Transcripts are sent to your chosen AI provider (OpenRouter, OpenAI, Groq, DeepSeek…). If unreachable, Echostrata falls back to Ollama.",
			});
			this.renderCloudFields(wrap.createDiv({ cls: "nrt-setup-group" }));
		} else {
			this.renderOllamaFields(wrap.createDiv({ cls: "nrt-setup-group" }), models, current);
		}
	}

	private renderOllamaFields(group: HTMLElement, models: OllamaModel[] | null, current: string | null): void {
		const s = this.plugin.settings;

		const url = this.field(group, "Ollama URL", "The model list refreshes when you leave this field.");
		const urlInput = url.control.createEl("input", { attr: { type: "text", placeholder: DEFAULT_OLLAMA_URL } });
		urlInput.value = s.ollamaUrl;
		urlInput.addEventListener("change", () => {
			s.ollamaUrl = urlInput.value.trim() || DEFAULT_OLLAMA_URL;
			void this.plugin.saveSettings().then(() => this.check());
		});

		const refresh = (c: HTMLElement) => {
			const b = c.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Refresh model list" } });
			setIcon(b, "refresh-cw");
			b.addEventListener("click", () => void this.check());
		};

		if (models && models.length) {
			const f = this.field(group, "Ollama model", `${models.length} model${models.length > 1 ? "s" : ""} installed in Ollama.`);
			const sel = f.control.createEl("select", { cls: "dropdown" });
			if (!current) {
				const o = sel.createEl("option", { text: "Choose a model…" });
				o.value = "";
				o.disabled = true;
			}
			for (const m of models) sel.createEl("option", { text: modelLabel(m) }).value = m.name;
			sel.value = current ?? "";
			sel.addEventListener("change", () => {
				if (!sel.value) return;
				s.ollamaModel = sel.value;
				void this.plugin.saveSettings().then(() => this.check());
			});
			refresh(f.control);
		} else if (models) {
			const f = this.field(group, "Ollama model", "Ollama is running but has no models.");
			SUGGESTED_OLLAMA.forEach((m, i) => {
				f.control
					.createEl("button", { text: `Download ${m.name} (${m.size})`, cls: i === 0 ? "mod-cta" : "" })
					.addEventListener("click", () => void this.pullOllama(m.name));
			});
			refresh(f.control);
		} else {
			const f = this.field(group, "Ollama model", "Ollama is not reachable — start Ollama, then refresh.");
			f.control.createEl("button", { text: "Get Ollama" }).addEventListener("click", () => window.open("https://ollama.com/download"));
			refresh(f.control);
		}
	}

	private renderCloudFields(group: HTMLElement): void {
		const s = this.plugin.settings;
		const app = this.plugin.app;
		const keyStatus = hasCloudApiKey(app);

		const currentPreset = PROVIDER_PRESETS.find((p) => p.baseUrl && s.cloudBaseUrl.includes(new URL(p.baseUrl).hostname)) ?? PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];

		// Preset selector
		const presetField = this.field(group, "Provider preset", "Quickly fill settings for OpenRouter, OpenAI, Groq, etc.");
		const presetSel = presetField.control.createEl("select", { cls: "dropdown" });
		for (const p of PROVIDER_PRESETS) {
			const opt = presetSel.createEl("option", { text: p.name });
			opt.value = p.id;
		}
		presetSel.value = currentPreset.id;
		presetSel.addEventListener("change", () => {
			const chosen = PROVIDER_PRESETS.find((p) => p.id === presetSel.value);
			if (chosen && chosen.id !== "custom") {
				s.cloudBaseUrl = chosen.baseUrl;
				if (chosen.defaultModel) s.cloudModel = chosen.defaultModel;
				void this.plugin.saveSettings().then(() => this.check());
			}
		});

		// API Key
		const key = this.field(group, "API key", "");
		const pill = key.nameEl.createSpan({ cls: "nrt-pill" });
		pill.setText(keyStatus.hasKey ? "Configured" : "Not set");
		pill.addClass(keyStatus.hasKey ? "is-ok" : "is-warn");
		const keyDesc = key.nameEl.parentElement!.createDiv({ cls: "nrt-setup-field-desc" });

		if (isSecretStorageAvailable(app)) {
			keyDesc.setText(
				keyStatus.source === "secret"
					? "Stored in Obsidian's secret storage."
					: keyStatus.source === "env"
						? `Using ${keyStatus.envName || "API key"} from environment. Enter a key to store in Obsidian instead.`
						: "Stored in Obsidian's secret storage.",
			);
			const input = key.control.createEl("input", {
				attr: { type: "password", placeholder: keyStatus.hasKey ? "••••••••••••" : currentPreset.placeholderKey || "Paste API key…" },
			});
			const commit = () => {
				const v = input.value.trim();
				if (!v) {
					if (!keyStatus.hasKey) new Notice("Please enter an API key first.");
					return;
				}
				setCloudSecret(app, v);
				new Notice("API key saved to Obsidian secret storage.");
				void this.check();
			};
			input.addEventListener("keydown", (e) => {
				if (e.key === "Enter") commit();
			});
			key.control
				.createEl("button", { text: keyStatus.source === "secret" ? "Update" : "Save key", cls: "mod-cta" })
				.addEventListener("click", commit);
			if (keyStatus.source === "secret") {
				const rm = key.control.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Remove stored API key" } });
				setIcon(rm, "trash");
				rm.addEventListener("click", () => {
					setCloudSecret(app, "");
					new Notice("API key removed from Obsidian secret storage.");
					void this.check();
				});
			}
		} else {
			keyDesc.setText(
				keyStatus.hasKey
					? `Using ${keyStatus.envName || "API key"} from the environment.`
					: "Secret storage is unavailable in this Obsidian version. Set OPENROUTER_API_KEY or OPENAI_API_KEY in your shell environment (~/.zshrc or ~/.bashrc).",
			);
		}

		// Base URL
		const base = this.field(group, "Base URL", "API endpoint (e.g. OpenRouter, OpenAI, Groq).");
		const baseInput = base.control.createEl("input", { attr: { type: "text", placeholder: DEFAULT_CLOUD_BASE_URL } });
		baseInput.value = s.cloudBaseUrl;
		baseInput.addEventListener("change", () => {
			s.cloudBaseUrl = baseInput.value.trim() || DEFAULT_CLOUD_BASE_URL;
			void this.plugin.saveSettings();
		});

		// Model name
		const modelField = this.field(group, "Model name", "Model identifier (e.g. openai/gpt-4o-mini, anthropic/claude-3.5-sonnet).");
		const modelInput = modelField.control.createEl("input", {
			attr: { type: "text", placeholder: DEFAULT_CLOUD_MODEL },
		});
		modelInput.value = s.cloudModel;
		modelInput.addEventListener("change", () => {
			s.cloudModel = modelInput.value.trim() || DEFAULT_CLOUD_MODEL;
			void this.plugin.saveSettings();
		});

		// Connection test
		const conn = this.field(group, "Connection", "Sends a test request to verify credentials.");
		conn.control.createEl("button", { text: "Test connection" }).addEventListener("click", () => void this.testCloudConnection());
	}

	private async testCloudConnection(): Promise<void> {
		const s = this.plugin.settings;
		this.busy.add("summary");
		const row: Row = {
			status: "working",
			title: "Summaries (Cloud AI)",
			desc: "Testing connection to Cloud AI provider…",
			progress: null,
		};
		this.rows.summary = row;
		this.draw();
		try {
			const backend = createCloudAiBackend({
				model: s.cloudModel || DEFAULT_CLOUD_MODEL,
				baseUrl: s.cloudBaseUrl || DEFAULT_CLOUD_BASE_URL,
				app: this.plugin.app,
			});
			await backend.complete("You are a test assistant.", "Respond with: {\"status\": \"ok\"}");
			new Notice("Cloud AI connection test succeeded.");
		} catch (e) {
			const msg = (e as Error).message;
			row.log = `Connection failed: ${msg}`;
			new Notice(`Connection test failed: ${msg}`, 12000);
		} finally {
			this.busy.delete("summary");
			await this.check();
		}
	}

	private async buildNative(): Promise<void> {
		this.busy.add("native");
		const row: Row = { status: "working", title: "Built-in system audio", desc: "Compiling helper…", progress: null, log: "" };
		this.rows.native = row;
		this.draw();
		try {
			await buildHelper(this.plugin.pluginDir, (l) => {
				row.log = l;
				this.draw();
			});
		} catch (e) {
			row.log = (e as Error).message;
		}
		this.busy.delete("native");
		await this.check();
	}

	private async locateWhisper(): Promise<void> {
		const p = await pickFile();
		if (!p) return;
		this.plugin.settings.whisperPath = p;
		await this.plugin.saveSettings();
		await this.check();
	}

	private async installWhisper(brew: string): Promise<void> {
		this.busy.add("whisper");
		const row: Row = { status: "working", title: "Speech engine (whisper.cpp)", desc: "Installing with Homebrew…", progress: null, log: "" };
		this.rows.whisper = row;
		this.draw();
		const code = await run(brew, ["install", "whisper-cpp"], (l) => {
			row.log = l;
			this.draw();
		}).catch(() => 1);
		this.busy.delete("whisper");
		if (code !== 0) row.desc = "Install failed — run `brew install whisper-cpp` in Terminal.";
		await this.check();
	}

	private async downloadModel(): Promise<void> {
		const model = getModel(this.plugin.settings.whisperModel);
		this.busy.add("model");
		const row: Row = { status: "working", title: "Speech model", desc: `Downloading ${model.label}…`, progress: 0 };
		this.rows.model = row;
		this.draw();
		try {
			await downloadFile(modelUrl(model), modelPathFor(this.plugin.modelsDir, model.id), (got, total) => {
				row.progress = total ? got / total : null;
				row.log = total ? `${formatBytes(got)} / ${formatBytes(total)}` : formatBytes(got);
				this.drawThrottled();
			});
		} catch (e) {
			row.log = `Failed: ${(e as Error).message}`;
		}
		this.busy.delete("model");
		await this.check();
	}

	private async pullOllama(name: string): Promise<void> {
		this.busy.add("summary");
		const row: Row = { status: "working", title: "Summaries (Ollama)", desc: `Downloading ${name}…`, progress: null };
		this.rows.summary = row;
		this.draw();
		try {
			await postNdjson<{ total?: number; completed?: number; status?: string }>(`${this.plugin.settings.ollamaUrl.replace(/\/$/, "")}/api/pull`, { model: name, stream: true }, (o) => {
				if (o.total && o.completed) row.progress = o.completed / o.total;
				row.log = o.status ?? "";
				this.drawThrottled();
			});
			this.plugin.settings.ollamaModel = name;
			await this.plugin.saveSettings();
		} catch (e) {
			row.log = `Failed: ${(e as Error).message}`;
		}
		this.busy.delete("summary");
		await this.check();
	}

	private lastDraw = 0;
	private drawThrottled(): void {
		const now = Date.now();
		if (now - this.lastDraw > 150) {
			this.lastDraw = now;
			this.draw();
		}
	}

	private draw(): void {
		// The content area scrolls; keep its position and height stable while the list is rebuilt.
		const scroller = this.contentEl;
		const top = scroller.scrollTop;
		this.listEl.setCssStyles({ minHeight: `${this.listEl.offsetHeight}px` });
		this.listEl.empty();
		for (const row of Object.values(this.rows)) {
			const r = this.listEl.createDiv({ cls: `nrt-setup-row is-${row.status}` });
			const icon = r.createDiv({ cls: "nrt-setup-icon" });
			if (row.status === "working") {
				const sp = icon.createSpan({ cls: "nrt-spinner" });
				sp.setCssProps({ "animation-delay": `-${Date.now() % 700}ms` });
			} else {
				setIcon(icon, row.status === "ok" ? "check-circle-2" : row.status === "missing" ? "circle-dashed" : "minus-circle");
			}
			const body = r.createDiv({ cls: "nrt-setup-body" });
			body.createDiv({ cls: "nrt-setup-title", text: row.title });
			body.createDiv({ cls: "nrt-setup-desc", text: row.desc });

			const pickers = row.pickers ?? (row.picker ? [row.picker] : []);
			for (const p of pickers) {
				const wrap = body.createDiv({ cls: "nrt-setup-picker" });
				wrap.createSpan({ cls: "nrt-setup-picker-label", text: p.label });
				const sel = wrap.createEl("select", { cls: "dropdown" });
				if (p.placeholder) {
					const o = sel.createEl("option", { text: p.placeholder });
					o.value = "";
					o.disabled = true;
				}
				for (const opt of p.options) {
					const o = sel.createEl("option", { text: opt.label });
					o.value = opt.value;
				}
				sel.value = p.value;
				sel.addEventListener("change", () => sel.value && p.onChange(sel.value));
				if (p.button) {
					const pb = p.button;
					wrap.createEl("button", { text: pb.label, cls: pb.cta ? "mod-cta" : "" }).addEventListener("click", pb.run);
				}
			}

			row.render?.(body);

			if (row.input) {
				const inp = row.input;
				const wrap = body.createDiv({ cls: "nrt-setup-input-group" });
				if (inp.label) wrap.createSpan({ cls: "nrt-setup-picker-label", text: inp.label });
				const inputEl = wrap.createEl("input", {
					attr: { type: inp.type || "text", placeholder: inp.placeholder || "" },
				});
				if (inp.value) inputEl.value = inp.value;
				const btn = wrap.createEl("button", { text: inp.buttonLabel, cls: "mod-cta" });
				const submit = () => {
					const v = inputEl.value.trim();
					if (v) inp.onSubmit(v);
				};
				btn.addEventListener("click", submit);
				inputEl.addEventListener("keydown", (e) => {
					if (e.key === "Enter") submit();
				});
			}

			if (row.status === "working") {
				const track = body.createDiv({ cls: "nrt-track" + (row.progress == null ? " nrt-indeterminate" : "") });
				const fill = track.createDiv({ cls: "nrt-fill" });
				if (row.progress == null) fill.setCssProps({ "animation-delay": `-${Date.now() % 1100}ms` });
				if (row.progress != null) fill.setCssProps({ width: `${Math.round(row.progress * 100)}%` });
			}
			if (row.log) body.createDiv({ cls: "nrt-setup-log", text: row.log });
			if (row.actions?.length) {
				const a = r.createDiv({ cls: "nrt-setup-actions" });
				row.actions.forEach((act) =>
					a.createEl("button", { text: act.label, cls: act.cta ? "mod-cta" : "" }).addEventListener("click", act.run));
			}
		}
		this.listEl.setCssStyles({ minHeight: "" });
		scroller.scrollTop = top;
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
