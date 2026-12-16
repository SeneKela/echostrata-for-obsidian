import { App, Notice, PluginSettingTab, Setting, setIcon } from "obsidian";
import type NoteRecorderPlugin from "./main";
import { listAudioInputs, LOOPBACK_RE, resolveSystemDevice } from "./devices";
import { WHISPER_MODELS } from "./transcriber";
import {
	listOllamaModels,
	matchInstalled,
	modelLabel,
	PROVIDER_PRESETS,
	DEFAULT_CLOUD_BASE_URL,
	DEFAULT_CLOUD_MODEL,
	createCloudAiBackend,
	hasCloudApiKey,
	isSecretStorageAvailable,
	setCloudSecret,
} from "./summarizer";
import { allTemplates, CustomTemplateDef, findTemplate, getTemplate, setCustomTemplates } from "./templates";
import { TemplateEditModal } from "./template-modal";
import {
	buildHelper, canBuildHelper, helperBuilt, helperPath, NativeAudioError, nativeSupported,
	openScreenRecordingSettings, testNative,
} from "./native-audio";

export interface RecorderSettings {
	recordingsFolder: string; // "" = follow Obsidian's attachment settings
	insertPosition: "cursor" | "end";
	micDeviceId: string; // "default" | deviceId
	systemDeviceId: string; // "native" | "auto" | "none" | deviceId
	micEchoCancellation: boolean;
	micGain: number;
	systemGain: number;
	whisperPath: string; // "" = auto-detect
	whisperModel: string;
	language: string; // "auto" | ISO code
	threads: number; // 0 = auto
	labelSpeakers: boolean;
	micSpeakerName: string;
	systemSpeakerName: string;
	showTimestamps: boolean;
	transcriptFolded: boolean;
	summaryEnabled: boolean;
	summaryTemplate: string; // id of a template in templates.ts
	customTemplates: CustomTemplateDef[];
	summaryProvider: "ollama" | "cloud" | "openai";
	ollamaUrl: string;
	ollamaModel: string;
	cloudBaseUrl: string;
	cloudModel: string;
	openaiModel?: string;
	openaiBaseUrl?: string;
	keepAwake: boolean;
	setupSeen: boolean;
	settingsVersion: number;
}

export const DEFAULT_SETTINGS: RecorderSettings = {
	recordingsFolder: "",
	insertPosition: "cursor",
	micDeviceId: "default",
	systemDeviceId: "native",
	micEchoCancellation: true,
	micGain: 1,
	systemGain: 1,
	whisperPath: "",
	whisperModel: "large-v3-turbo-q5_0",
	language: "auto",
	threads: 0,
	labelSpeakers: true,
	micSpeakerName: "Me",
	systemSpeakerName: "Others",
	showTimestamps: true,
	transcriptFolded: true,
	summaryEnabled: true,
	summaryTemplate: "meeting",
	customTemplates: [],
	summaryProvider: "ollama",
	ollamaUrl: "http://127.0.0.1:11434",
	ollamaModel: "qwen3:4b",
	cloudBaseUrl: DEFAULT_CLOUD_BASE_URL,
	cloudModel: DEFAULT_CLOUD_MODEL,
	keepAwake: true,
	setupSeen: false,
	settingsVersion: 3,
};

const LANGUAGES: Record<string, string> = {
	auto: "Auto-detect",
	en: "English",
	fr: "French",
	de: "German",
	es: "Spanish",
	it: "Italian",
	nl: "Dutch",
	pt: "Portuguese",
	ja: "Japanese",
	zh: "Chinese",
};

const dB = (p: number) => (p > 0 ? `${(20 * Math.log10(p)).toFixed(0)} dB` : "-∞ dB");

/** Captures system audio briefly with the configured source and reports what was heard. */
async function testSystemAudio(plugin: NoteRecorderPlugin): Promise<string> {
	const s = plugin.settings;
	if (s.systemDeviceId === "none") return "System audio is set to Off.";
	let peak: number;
	let source: string;
	if (s.systemDeviceId === "native") {
		if (!nativeSupported()) throw new Error("Built-in capture needs macOS 13 or later — choose BlackHole instead.");
		const dir = plugin.pluginDir;
		if (!helperBuilt(dir)) {
			if (!(await canBuildHelper())) throw new Error("Install Xcode Command Line Tools first (setup assistant).");
			new Notice("Preparing built-in capture (one time, ~30 s)…", 5000);
			await buildHelper(dir);
		}
		peak = await testNative(helperPath(dir));
		source = "Built-in macOS capture";
	} else {
		const dev = await resolveSystemDevice(s.systemDeviceId);
		if (!dev) throw new Error("No loopback device (BlackHole) found.");
		const stream = await navigator.mediaDevices.getUserMedia({
			audio: { deviceId: { exact: dev.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
		});
		const ctx = new AudioContext();
		const an = ctx.createAnalyser();
		an.fftSize = 2048;
		ctx.createMediaStreamSource(stream).connect(an);
		const buf = new Float32Array(an.fftSize);
		peak = 0;
		const end = Date.now() + 4000;
		while (Date.now() < end) {
			an.getFloatTimeDomainData(buf);
			for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]));
			await new Promise((r) => window.setTimeout(r, 40));
		}
		stream.getTracks().forEach((t) => t.stop());
		await ctx.close();
		source = dev.label;
	}
	if (peak > 0.003) return `✅ ${source}: system audio received (peak ${dB(peak)}).`;
	return s.systemDeviceId === "native"
		? `⚠️ ${source} is running but heard silence. Is something playing? If so, check Privacy & Security → Screen & System Audio Recording → Obsidian, then restart Obsidian.`
		: `⚠️ ${source} heard silence. Set System Settings → Sound → Output to a Multi-Output Device that includes ${source} — or switch to "Built-in macOS capture".`;
}

export class RecorderSettingTab extends PluginSettingTab {
	private ollamaEl: HTMLElement | null = null;

	constructor(app: App, private readonly plugin: NoteRecorderPlugin) {
		super(app, plugin);
	}

	// Obsidian 1.13.0+ declarative settings API. Returning [] keeps the imperative
	// display() path active while satisfying the interface so settings search works.
	getSettingDefinitions(): [] {
		return [];
	}

	display(): void {
		void this.render();
	}

	/** Re-renders the settings panel. Use instead of calling the deprecated public display() directly. */
	private refresh(): void {
		void this.render();
	}

	private async render(): Promise<void> {
		const { containerEl } = this;
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();
		containerEl.empty();
		containerEl.addClass("nrt-settings");

		new Setting(containerEl)
			.setName("Setup assistant")
			.setDesc("Checks microphone access, system audio, whisper.cpp, speech model and summary provider.")
			.addButton((b) => b.setButtonText("Open setup").setCta().onClick(() => this.plugin.openSetup()));

		new Setting(containerEl).setName("Audio sources").setHeading();

		const devices = await listAudioInputs().catch(() => [] as MediaDeviceInfo[]);
		const real = devices.filter((d) => d.deviceId !== "default" && d.deviceId !== "communications");

		new Setting(containerEl)
			.setName("Microphone")
			.setDesc("Your voice. Avoid choosing a loopback device here.")
			.addDropdown((d) => {
				d.addOption("default", "System default");
				real.filter((x) => !LOOPBACK_RE.test(x.label)).forEach((x) => { d.addOption(x.deviceId, x.label || "Microphone"); });
				d.setValue(s.micDeviceId).onChange((v) => {
					s.micDeviceId = v;
					void save();
				});
			});

		new Setting(containerEl)
			.setName("System audio (Mac)")
			.setDesc("What your Mac plays (Zoom, Teams, browser…). Built-in capture needs no driver; macOS asks once for Screen & System Audio Recording permission.")
			.addDropdown((d) => {
				d.addOption("native", "Built-in macOS capture (recommended)");
				d.addOption("auto", "BlackHole / Loopback device (auto-detect)");
				d.addOption("none", "Off — microphone only");
				real.forEach((x) => { d.addOption(x.deviceId, x.label || "Input"); });
				d.setValue(s.systemDeviceId).onChange((v) => {
					s.systemDeviceId = v;
					void save();
				});
			});

		new Setting(containerEl)
			.setName("Test system audio")
			.setDesc("Play something (e.g. a YouTube video), then click Test. Listens for 4 seconds.")
			.addButton((b) => b.setButtonText("Test").onClick(() => {
				void (async () => {
					b.setDisabled(true).setButtonText("Listening…");
					try {
						new Notice(await testSystemAudio(this.plugin), 10000);
					} catch (e) {
						new Notice(`System audio test failed: ${(e as Error).message}`, 12000);
						if (e instanceof NativeAudioError && e.isPermission) openScreenRecordingSettings();
					} finally {
						b.setDisabled(false).setButtonText("Test");
					}
				})();
			}));

		new Setting(containerEl)
			.setName("Microphone echo cancellation")
			.setDesc("Keep on when using speakers. Headphones give the cleanest speaker separation.")
			.addToggle((t) => t.setValue(s.micEchoCancellation).onChange(async (v) => {
				s.micEchoCancellation = v;
				await save();
			}));

		new Setting(containerEl)
			.setName("Microphone level")
			.addSlider((sl) => sl.setLimits(0.2, 3, 0.1).setValue(s.micGain).onChange(async (v) => {
				s.micGain = v;
				await save();
			}));

		new Setting(containerEl)
			.setName("System audio level")
			.addSlider((sl) => sl.setLimits(0.2, 3, 0.1).setValue(s.systemGain).onChange(async (v) => {
				s.systemGain = v;
				await save();
			}));

		new Setting(containerEl).setName("Notes").setHeading();

		new Setting(containerEl)
			.setName("Insert recording at")
			.addDropdown((d) => d
				.addOption("cursor", "Cursor position")
				.addOption("end", "End of note")
				.setValue(s.insertPosition)
				.onChange(async (v) => {
					s.insertPosition = v as "cursor" | "end";
					await save();
				}));

		new Setting(containerEl)
			.setName("Recordings folder")
			.setDesc("Leave empty to follow Obsidian's attachment settings.")
			.addText((t) => t.setPlaceholder("Recordings").setValue(s.recordingsFolder).onChange(async (v) => {
				s.recordingsFolder = v.trim();
				await save();
			}));

		new Setting(containerEl).setName("Transcription").setHeading();

		new Setting(containerEl)
			.setName("Speech model")
			.setDesc("Downloaded once into the plugin folder. Runs offline on your Mac.")
			.addDropdown((d) => {
				WHISPER_MODELS.forEach((m) => { d.addOption(m.id, `${m.label} (${m.size})`); });
				d.setValue(s.whisperModel).onChange((v) => {
					s.whisperModel = v;
					void save();
				});
			});

		new Setting(containerEl).setName("Language").addDropdown((d) => {
			Object.entries(LANGUAGES).forEach(([k, v]) => { d.addOption(k, v); });
			d.setValue(s.language).onChange((v) => {
				s.language = v;
				void save();
			});
		});

		new Setting(containerEl)
			.setName("Label speakers")
			.setDesc("Transcribe microphone and system audio separately and label who spoke.")
			.addToggle((t) => t.setValue(s.labelSpeakers).onChange(async (v) => {
				s.labelSpeakers = v;
				await save();
			}));

		new Setting(containerEl)
			.setName("Speaker names")
			.setDesc("Microphone / system audio")
			.addText((t) => t.setPlaceholder("Me").setValue(s.micSpeakerName).onChange(async (v) => {
				s.micSpeakerName = v || "Me";
				await save();
			}))
			.addText((t) => t.setPlaceholder("Others").setValue(s.systemSpeakerName).onChange(async (v) => {
				s.systemSpeakerName = v || "Others";
				await save();
			}));

		new Setting(containerEl).setName("Show timestamps").addToggle((t) => t.setValue(s.showTimestamps).onChange(async (v) => {
			s.showTimestamps = v;
			await save();
		}));

		new Setting(containerEl).setName("Fold transcript callout").addToggle((t) => t.setValue(s.transcriptFolded).onChange(async (v) => {
			s.transcriptFolded = v;
			await save();
		}));

		new Setting(containerEl)
			.setName("whisper.cpp binary")
			.setDesc("Leave empty to auto-detect Homebrew's whisper-cli.")
			.addText((t) => t.setPlaceholder("/opt/homebrew/bin/whisper-cli").setValue(s.whisperPath).onChange(async (v) => {
				s.whisperPath = v.trim();
				await save();
			}));

		new Setting(containerEl)
			.setName("CPU threads")
			.setDesc("0 = automatic")
			.addText((t) => t.setValue(String(s.threads)).onChange(async (v) => {
				s.threads = Math.max(0, parseInt(v) || 0);
				await save();
			}));

		new Setting(containerEl).setName("Summary").setHeading();

		new Setting(containerEl).setName("Generate a summary").addToggle((t) =>
			t.setValue(s.summaryEnabled).onChange(async (v) => {
				s.summaryEnabled = v;
				await save();
			}));

		const templateSetting = new Setting(containerEl).setName("Summary template");
		const describeTemplate = () => {
			const t = getTemplate(s.summaryTemplate);
			templateSetting.setDesc(
				`${t.useFor}. Writes: ${t.writes}.${t.hint ? " " + t.hint : ""} ` +
				"Override per recording with “Record with template…”, or set echostrata-template in the note's properties.",
			);
		};
		templateSetting.addDropdown((d) => {
			const templates = allTemplates();
			templates.forEach((t) => { d.addOption(t.id, t.name); });
			d.setValue(findTemplate(s.summaryTemplate)?.id ?? templates[0].id).onChange((v) => {
				s.summaryTemplate = v;
				describeTemplate();
				void save();
			});
		});
		describeTemplate();

		const customHeader = new Setting(containerEl)
			.setName("Custom templates")
			.setDesc("Write your own instructions for the summary. They appear next to the built-in templates.")
			.addButton((b) => b.setButtonText("Add template").onClick(() => {
				new TemplateEditModal(this.app, null, s.customTemplates.map((c) => c.id), async (def) => {
					s.customTemplates.push(def);
					await this.saveTemplates();
					this.refresh();
				}).open();
			}));
		customHeader.settingEl.addClass("nrt-tpl-header");

		for (const def of s.customTemplates) {
			new Setting(containerEl)
				.setName(def.name)
				.setDesc(def.useFor || "Custom template")
				.addButton((b) => b.setButtonText("Edit").onClick(() => {
					new TemplateEditModal(this.app, def, [], async (updated) => {
						Object.assign(def, updated, { id: def.id });
						await this.saveTemplates();
						this.refresh();
					}).open();
				}))
				.addExtraButton((b) => b.setIcon("trash").setTooltip("Delete").onClick(() => {
					void (async () => {
						s.customTemplates = s.customTemplates.filter((c) => c.id !== def.id);
						if (s.summaryTemplate === def.id) s.summaryTemplate = DEFAULT_SETTINGS.summaryTemplate;
						await this.saveTemplates();
						this.refresh();
					})();
				}));
		}

		this.renderProvider(containerEl);

		new Setting(containerEl).setName("Other").setHeading();

		new Setting(containerEl)
			.setName("Keep Mac awake")
			.setDesc("Prevents idle sleep while recording and transcribing.")
			.addToggle((t) => t.setValue(s.keepAwake).onChange(async (v) => {
				s.keepAwake = v;
				await save();
			}));
	}

	/** Summary provider: segmented choice + one grouped panel with only the fields that provider needs. */
	private renderProvider(parent: HTMLElement): void {
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();
		const wrap = parent.createDiv({ cls: "nrt-provider" });

		const isCloudActive = s.summaryProvider === "cloud" || s.summaryProvider === "openai";

		const seg = wrap.createDiv({ cls: "nrt-seg", attr: { role: "radiogroup", "aria-label": "Summary provider" } });
		const details = wrap.createDiv({ cls: "nrt-provider-details" });

		const options: { id: "ollama" | "cloud"; title: string; sub: string; icon: string }[] = [
			{ id: "ollama", title: "Ollama", sub: "Local · private · free", icon: "laptop" },
			{ id: "cloud", title: "Cloud AI", sub: "OpenRouter · OpenAI · Groq…", icon: "cloud" },
		];

		const renderDetails = () => {
			details.empty();
			const activeIsCloud = s.summaryProvider === "cloud" || s.summaryProvider === "openai";
			if (activeIsCloud) {
				const note = details.createDiv({ cls: "nrt-callout" });
				setIcon(note.createSpan({ cls: "nrt-callout-icon" }), "info");
				note.createSpan({
					text: "Transcripts are sent to your chosen AI provider (OpenRouter, OpenAI, Groq, DeepSeek…). If unreachable, Echostrata falls back to Ollama.",
				});
				this.renderCloudFields(details.createDiv({ cls: "nrt-group" }));
			} else {
				const group = details.createDiv({ cls: "nrt-group" });
				new Setting(group)
					.setName("Ollama URL")
					.setDesc("The model list refreshes when you leave this field.")
					.addText((t) => {
						t.setValue(s.ollamaUrl).onChange(async (v) => {
							s.ollamaUrl = v.trim() || DEFAULT_SETTINGS.ollamaUrl;
							await save();
						});
						t.inputEl.addEventListener("blur", () => void this.renderOllamaModel());
					});
				this.ollamaEl = group.createDiv();
				void this.renderOllamaModel();
			}
		};

		const buttons: HTMLElement[] = [];
		for (const o of options) {
			const active = o.id === "cloud" ? isCloudActive : s.summaryProvider === "ollama";
			const btn = seg.createEl("button", {
				cls: "nrt-seg-item" + (active ? " is-active" : ""),
				attr: { type: "button", role: "radio", "aria-checked": String(active) },
			});
			buttons.push(btn);
			setIcon(btn.createSpan({ cls: "nrt-seg-icon" }), o.icon);
			const text = btn.createDiv({ cls: "nrt-seg-text" });
			text.createDiv({ cls: "nrt-seg-title", text: o.title });
			text.createDiv({ cls: "nrt-seg-sub", text: o.sub });
			btn.addEventListener("click", () => {
				if (o.id === "cloud" && isCloudActive) return;
				if (o.id === "ollama" && s.summaryProvider === "ollama") return;

				s.summaryProvider = o.id;
				options.forEach((opt, idx) => {
					const isCur = opt.id === "cloud" ? (s.summaryProvider === "cloud" || s.summaryProvider === "openai") : s.summaryProvider === "ollama";
					buttons[idx].classList.toggle("is-active", isCur);
					buttons[idx].setAttribute("aria-checked", String(isCur));
				});
				renderDetails();
				void save();
			});
		}

		renderDetails();
	}

	private renderCloudFields(group: HTMLElement): void {
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();
		const hasSecretStorage = isSecretStorageAvailable(this.app);
		const keyStatus = hasCloudApiKey(this.app);

		// Provider preset selector
		const currentPreset = PROVIDER_PRESETS.find((p) => p.baseUrl && s.cloudBaseUrl.includes(new URL(p.baseUrl).hostname)) ?? PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];

		new Setting(group)
			.setName("Provider preset")
			.setDesc("Quickly fill standard settings for popular providers and routers.")
			.addDropdown((d) => {
				PROVIDER_PRESETS.forEach((p) => { d.addOption(p.id, p.name); });
				d.setValue(currentPreset.id);
				d.onChange(async (v) => {
					const preset = PROVIDER_PRESETS.find((p) => p.id === v);
					if (preset && preset.id !== "custom") {
						s.cloudBaseUrl = preset.baseUrl;
						if (preset.defaultModel) s.cloudModel = preset.defaultModel;
						await save();
						this.refresh();
					}
				});
			});

		// API Key
		const keySetting = new Setting(group).setName("API key");
		const pill = keySetting.nameEl.createSpan({ cls: "nrt-pill" });
		pill.setText(keyStatus.hasKey ? "Configured" : "Not set");
		pill.addClass(keyStatus.hasKey ? "is-ok" : "is-warn");

		if (hasSecretStorage) {
			let desc = "Stored securely in Obsidian's secret storage.";
			if (keyStatus.source === "secret") desc = "Stored in Obsidian's secret storage.";
			else if (keyStatus.source === "env") desc = `Using ${keyStatus.envName || "API key"} from environment. Enter a key to store in Obsidian instead.`;
			keySetting.setDesc(desc);

			let pendingKey = "";
			const commit = () => {
				if (!pendingKey.trim()) {
					if (!keyStatus.hasKey) new Notice("Please enter an API key first.");
					return;
				}
				setCloudSecret(this.app, pendingKey.trim());
				new Notice("API key saved to Obsidian secret storage.");
				this.refresh();
			};
			keySetting.addText((t) => {
				t.inputEl.type = "password";
				t.setPlaceholder(keyStatus.hasKey ? "••••••••••••" : currentPreset.placeholderKey || "Paste API key…");
				t.onChange((v) => {
					pendingKey = v;
				});
				t.inputEl.addEventListener("keydown", (e) => {
					if (e.key === "Enter") commit();
				});
			});
			keySetting.addButton((b) => b.setButtonText(keyStatus.source === "secret" ? "Update" : "Save").onClick(commit));
			if (keyStatus.source === "secret") {
				keySetting.addExtraButton((b) => b.setIcon("trash").setTooltip("Remove stored API key").onClick(() => {
					setCloudSecret(this.app, "");
					new Notice("API key removed from Obsidian secret storage.");
					this.refresh();
				}));
			}
		} else {
			keySetting.setDesc(keyStatus.hasKey
				? `Using ${keyStatus.envName || "API key"} from the environment.`
				: "Secret storage is unavailable in this Obsidian version. Set OPENROUTER_API_KEY or OPENAI_API_KEY in your shell environment.");
		}

		// Base URL
		new Setting(group)
			.setName("Base URL")
			.setDesc("API endpoint URL (e.g. OpenRouter, OpenAI, Groq, DeepSeek, local proxy).")
			.addText((t) => t.setPlaceholder(DEFAULT_CLOUD_BASE_URL).setValue(s.cloudBaseUrl).onChange(async (v) => {
				s.cloudBaseUrl = v.trim() || DEFAULT_CLOUD_BASE_URL;
				await save();
			}));

		// Model name
		new Setting(group)
			.setName("Model name")
			.setDesc("Model identifier (e.g. openai/gpt-4o-mini, anthropic/claude-3.5-sonnet, deepseek-chat, gpt-4o).")
			.addText((t) => t.setPlaceholder(DEFAULT_CLOUD_MODEL).setValue(s.cloudModel).onChange(async (v) => {
				s.cloudModel = v.trim() || DEFAULT_CLOUD_MODEL;
				await save();
			}));

		// Test connection
		new Setting(group)
			.setName("Connection")
			.setDesc("Sends a test request to verify API credentials and connectivity.")
			.addButton((b) => b.setButtonText("Test connection").onClick(() => {
				void (async () => {
					b.setDisabled(true).setButtonText("Testing…");
					try {
						const backend = createCloudAiBackend({
							model: s.cloudModel || DEFAULT_CLOUD_MODEL,
							baseUrl: s.cloudBaseUrl || DEFAULT_CLOUD_BASE_URL,
							app: this.app,
						});
						await backend.complete("You are a test assistant.", "Respond with: {\"status\": \"ok\"}");
						new Notice("Cloud AI connection test succeeded.", 8000);
					} catch (err) {
						new Notice(`Connection test failed: ${(err as Error).message}`, 12000);
					} finally {
						b.setDisabled(false).setButtonText("Test connection");
					}
				})();
			}));
	}

	private async saveTemplates(): Promise<void> {
		setCustomTemplates(this.plugin.settings.customTemplates);
		await this.plugin.saveSettings();
	}

	/** Dropdown of every model installed in Ollama (falls back to a text field when Ollama is offline). */
	private async renderOllamaModel(): Promise<void> {
		const host = this.ollamaEl;
		if (!host) return;
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();

		host.empty();
		new Setting(host).setName("Ollama model").setDesc("Loading installed models…");

		const models = await listOllamaModels(s.ollamaUrl);
		if (host !== this.ollamaEl) return;
		host.empty();

		const setting = new Setting(host).setName("Ollama model");
		if (models && models.length) {
			const current = matchInstalled(models.map((m) => m.name), s.ollamaModel);
			setting
				.setDesc(`${models.length} model${models.length > 1 ? "s" : ""} installed in Ollama.`)
				.addDropdown((d) => {
					if (!current) d.addOption(s.ollamaModel, `${s.ollamaModel} — not installed`);
					models.forEach((m) => { d.addOption(m.name, modelLabel(m)); });
					d.setValue(current ?? s.ollamaModel).onChange((v) => {
						s.ollamaModel = v;
						void save().then(() => void this.renderOllamaModel());
					});
				});
			if (current && current !== s.ollamaModel) {
				s.ollamaModel = current;
				await save();
			}
		} else {
			setting
				.setDesc(models
					? "Ollama is running but has no models. Download one from the setup assistant, then refresh."
					: "Ollama is not reachable — start Ollama, then refresh. You can still type a model name.")
				.addText((t) => t.setPlaceholder("qwen3:4b").setValue(s.ollamaModel).onChange(async (v) => {
					s.ollamaModel = v.trim() || DEFAULT_SETTINGS.ollamaModel;
					await save();
				}));
		}
		setting.addExtraButton((b) => b.setIcon("refresh-cw").setTooltip("Refresh model list").onClick(() => void this.renderOllamaModel()));
	}
}
