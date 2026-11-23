import { computed, inject, Injectable, signal } from "@angular/core";
import type { InitProgressReport, MLCEngineInterface } from "@mlc-ai/web-llm";
import {
  AI_MODEL_OPTIONS,
  AiModelId,
  AiModelOption,
  getAiModelOption,
  getSameSizeModels,
} from "../models/ai-model.model";
import { AI_WORKER_F16_NAME, AI_WORKER_F32_NAME, GpuAdapterSummary } from "../models/webgpu.model";
import { SettingsService } from "./settings.service";
import { TranslationService } from "./translation.service";
import { WebGpuSupportService } from "./webgpu-support.service";

interface ModificationGroup {
  scope: string;
  label: string;
  files: string[];
  excerpt: string;
}

@Injectable({ providedIn: "root" })
export class CommitAiService {
  private readonly settingsService = inject(SettingsService);
  private readonly translationService = inject(TranslationService);
  private readonly webGpuSupport = inject(WebGpuSupportService);
  private readonly workerModel = signal<MLCEngineInterface | undefined>(undefined);
  private enginePromise: Promise<MLCEngineInterface> | undefined;
  private worker: Worker | undefined;
  private loadedModelId: AiModelId | undefined;
  private webllmPromise: Promise<typeof import("@mlc-ai/web-llm")> | undefined;

  readonly isSupported = signal(this.detectWebGpuSupport());
  readonly isLoadingModel = signal(false);
  readonly isGenerating = signal(false);
  readonly progress = signal(0);
  readonly progressText = signal(this.translationService.translate("changes.preparingLocal"));
  readonly selectedModel = computed(() => getAiModelOption(this.settingsService.aiModel()));
  readonly modelSizeLabel = computed(() => this.selectedModel().sizeLabel);
  /** Apenas modelos que a GPU atual consegue executar (ver `WebGpuSupportService`). */
  readonly compatibleModels = computed(() => {
    if (!this.webGpuSupport.detected()) {
      return AI_MODEL_OPTIONS;
    }
    return AI_MODEL_OPTIONS.filter((model) => this.webGpuSupport.supportsModel(model));
  });
  readonly hasUnsupportedModels = computed(
    () => this.webGpuSupport.detected() && this.compatibleModels().length < AI_MODEL_OPTIONS.length,
  );

  constructor() {
    void this.detectCapabilities();
  }

  /** GPU em que o modelo vai rodar, para exibir na escolha de modelo. */
  adapterForModel(model: AiModelOption): GpuAdapterSummary | null {
    return this.webGpuSupport.adapterFor(model.requiresShaderF16);
  }

  private async detectCapabilities(): Promise<void> {
    const capabilities = await this.webGpuSupport.detect();
    if (!capabilities) {
      this.isSupported.set(false);
      return;
    }

    this.isSupported.set(this.webGpuSupport.hasAdapter());

    // Se o modelo salvo não roda nesta GPU (por exemplo, um q4f16 numa máquina
    // sem shader-f16), troca pela variante compatível de mesmo tamanho.
    const selected = this.selectedModel();
    if (!this.webGpuSupport.hasAdapter() || this.webGpuSupport.supportsModel(selected)) {
      return;
    }

    const fallback =
      getSameSizeModels(selected).find((model) => this.webGpuSupport.supportsModel(model)) ??
      this.compatibleModels()[0];
    if (fallback) {
      this.settingsService.setAiModel(fallback.id);
    }
  }

  prepareForAnalysis(): void {
    if (this.isSupported()) {
      void this.loadWebLlm().catch(() => undefined);
    }
  }

  async isModelCached(): Promise<boolean> {
    if (!this.isSupported()) {
      return false;
    }

    const webllm = await this.loadWebLlm();
    return webllm.hasModelInCache(this.settingsService.aiModel(), webllm.prebuiltAppConfig);
  }

  async generateCommitMessage(diff: string): Promise<string> {
    const selected = this.selectedModel();
    if (this.webGpuSupport.detected() && !this.webGpuSupport.supportsModel(selected)) {
      throw new Error("O modelo de IA selecionado não é compatível com a GPU deste computador.");
    }

    const engine = await this.loadModel();
    this.isGenerating.set(true);
    const isEnglish = this.settingsService.language() === "en";
    const groups = this.extractModificationGroups(diff);
    const hasMultipleChanges = groups.length > 1;

    try {
      const response = await engine.chat.completions.create({
        messages: [
          {
            role: "system",
            content: this.buildSystemPrompt(isEnglish, hasMultipleChanges),
          },
          {
            role: "user",
            content: this.buildUserPrompt(diff, groups, isEnglish),
          },
        ],
        temperature: 0.1,
        max_tokens: hasMultipleChanges ? 180 : 95,
      });

      const content = response.choices[0]?.message.content?.trim();
      if (!content) {
        throw new Error("A IA não retornou uma mensagem de commit.");
      }

      return this.finalizeGeneratedMessage(content, groups, isEnglish);
    } finally {
      this.isGenerating.set(false);
    }
  }

  private async loadModel(): Promise<MLCEngineInterface> {
    if (!this.isSupported()) {
      throw new Error("A aceleração WebGPU não está disponível neste ambiente.");
    }
    const selectedModelId = this.settingsService.aiModel();

    if (this.workerModel() && this.loadedModelId === selectedModelId) {
      return this.workerModel() as MLCEngineInterface;
    }
    if (this.enginePromise && this.loadedModelId === selectedModelId) {
      return this.enginePromise;
    }

    if (this.workerModel() || this.enginePromise) {
      this.resetEngine();
    }

    this.loadedModelId = selectedModelId;
    this.enginePromise = this.initializeModel(selectedModelId);

    return this.enginePromise;
  }

  private async initializeModel(modelId: AiModelId): Promise<MLCEngineInterface> {
    this.isLoadingModel.set(true);
    this.progress.set(0);
    this.progressText.set(this.translationService.translate("changes.downloadingAi"));
    const selectedModel = getAiModelOption(modelId);
    this.worker = new Worker(new URL("../workers/commit-ai.worker.ts", import.meta.url), {
      type: "module",
      // O worker usa o nome para saber se precisa do fallback de adaptador que
      // suporta `shader-f16` (modelos q4f16).
      name: selectedModel.requiresShaderF16 ? AI_WORKER_F16_NAME : AI_WORKER_F32_NAME,
    });

    try {
      const webllm = await this.loadWebLlm();
      const engine = await webllm.CreateWebWorkerMLCEngine(this.worker, modelId, {
        appConfig: webllm.prebuiltAppConfig,
        initProgressCallback: (report: InitProgressReport) => this.updateProgress(report),
      });
      this.workerModel.set(engine);
      this.progress.set(100);
      this.progressText.set(this.translationService.translate("changes.aiReady"));
      return engine;
    } catch (error: unknown) {
      this.worker?.terminate();
      this.worker = undefined;
      this.enginePromise = undefined;
      this.loadedModelId = undefined;
      throw error;
    } finally {
      this.isLoadingModel.set(false);
    }
  }

  private resetEngine(): void {
    this.worker?.terminate();
    this.worker = undefined;
    this.workerModel.set(undefined);
    this.enginePromise = undefined;
    this.loadedModelId = undefined;
  }

  private updateProgress(report: InitProgressReport): void {
    const progress = report.progress <= 1 ? report.progress * 100 : report.progress;
    this.progress.set(Math.max(0, Math.min(100, Math.round(progress))));
    this.progressText.set(report.text || this.translationService.translate("changes.downloadingAi"));
  }

  private loadWebLlm(): Promise<typeof import("@mlc-ai/web-llm")> {
    this.webllmPromise ??= import("@mlc-ai/web-llm");
    return this.webllmPromise;
  }

  private buildSystemPrompt(isEnglish: boolean, hasMultipleChanges: boolean): string {
    if (isEnglish) {
      if (hasMultipleChanges) {
        return [
          "You are a senior software engineer analyzing a commit with MULTIPLE distinct modifications.",
          "Allowed Conventional Commit types: feat, fix, refactor, perf, style, test, docs, build, ci, chore.",
          "Rules:",
          "1. First, write one short line for EACH numbered modification group: `[1] <imperative verb + concrete change in 3 to 7 words>`, `[2] <imperative verb + concrete change in 3 to 7 words>`, etc.",
          "2. Then, on the final line starting with `COMMIT:`, combine ALL distinct modifications into a single Conventional Commit subject line: `COMMIT: <type>(<scopes>): <change 1>, <change 2> and <change 3>`.",
          "3. NEVER talk about only 1 modification when there are multiple numbered modifications.",
          "4. NEVER output vague folder lists such as 'integrates exports, http and ged'. Describe what each change actually does.",
          "5. Do not mention file extensions (.ts, .rs, .html) or file paths.",
          "Example output for 3 modifications:",
          "[1] add PDF document export endpoint",
          "[2] handle HTTP timeout and token refresh",
          "[3] fix filter state in export modal",
          "COMMIT: feat(ged, http, exports): add PDF document export, handle HTTP timeout and fix export modal filter",
        ].join("\n");
      }

      return [
        "You are a senior software engineer writing a single-line Git commit message in Conventional Commits format: <type>(<scope>): <imperative verb> <specific change>.",
        "Allowed types: feat, fix, refactor, perf, style, test, docs, build, ci, chore.",
        "Rules:",
        "1. Read the added (+) and removed (-) code lines and function contexts (@) to understand WHAT behavior, feature, bugfix, or refactoring was done.",
        "2. Describe the concrete action and purpose of the change.",
        "3. NEVER output vague folder/module lists such as 'feat(app): integrates exports, http and ged' or 'chore: update files'.",
        "4. Output ONLY the single commit line in English, with no quotes, no markdown, and no trailing period.",
      ].join("\n");
    }

    if (hasMultipleChanges) {
      return [
        "Você é um engenheiro de software sênior analisando um commit com MÚLTIPLAS modificações distintas.",
        "Tipos permitidos no Conventional Commits: feat, fix, refactor, perf, style, test, docs, build, ci, chore.",
        "Regras obrigatórias:",
        "1. Primeiro, escreva uma linha curta para CADA modificação numerada: `[1] <verbo no imperativo + mudança concreta em 3 a 7 palavras>`, `[2] <verbo no imperativo + mudança concreta em 3 a 7 palavras>`, etc.",
        "2. Em seguida, na última linha começando com `COMMIT:`, junte TODAS as modificações distintas em uma única linha de commit no padrão Conventional Commits: `COMMIT: <tipo>(<escopos>): <mudança 1>, <mudança 2> e <mudança 3>`.",
        "3. PROIBIDO falar de apenas 1 modificação quando existem várias modificações numeradas.",
        "4. PROIBIDO gerar frases vazias que só listam pastas como 'integra exports, http e ged' ou 'atualiza arquivos'. Diga a ação real de cada mudança.",
        "5. Não cite nomes de arquivos ou extensões (.ts, .rs, .html, .css).",
        "Exemplo de resposta para 3 modificações:",
        "[1] adiciona exportação de documentos em PDF",
        "[2] trata timeout e renovação de token HTTP",
        "[3] corrige filtro na listagem de exportações",
        "COMMIT: feat(ged, http, exports): adiciona exportação em PDF, trata timeout HTTP e corrige filtro de exportações",
      ].join("\n");
    }

    return [
      "Você é um engenheiro de software sênior escrevendo uma mensagem de commit Git de linha única no padrão Conventional Commits em português: <tipo>(<escopo>): <verbo no imperativo> <mudança concreta>.",
      "Tipos permitidos: feat, fix, refactor, perf, style, test, docs, build, ci, chore.",
      "Regras obrigatórias:",
      "1. Leia as linhas de código adicionadas (+) e removidas (-) e as assinaturas (@) nos trechos do diff para entender QUAL comportamento, funcionalidade, correção ou refatoração foi feita.",
      "2. Descreva a ação concreta que o código realiza (ex.: qual fluxo, validação, rota, componente, cálculo ou integração foi criado, corrigido ou simplificado).",
      "3. PROIBIDO gerar frases vazias que apenas listam nomes de pastas/módulos sem explicar o que mudou, como 'feat(app): integra exports, http e ged', 'chore: atualiza arquivos' ou 'ajustes gerais'.",
      "4. Não cite nomes de arquivos ou extensões (.ts, .rs, .html, .css).",
      "5. Retorne SOMENTE a linha final da mensagem de commit, sem aspas, sem markdown, sem explicações e sem ponto final.",
    ].join("\n");
  }

  private buildUserPrompt(diff: string, groups: ModificationGroup[], isEnglish: boolean): string {
    if (groups.length > 1) {
      const formattedGroups = groups
        .map(
          (group, idx) =>
            `=== MODIFICAÇÃO [${idx + 1}] (escopo: ${group.scope} | ${group.label}) ===\nArquivos: ${group.files.join(", ")}\nCódigo alterado:\n${group.excerpt}`,
        )
        .join("\n\n");

      if (isEnglish) {
        return `There are ${groups.length} distinct modifications in this commit. Summarize each one as [1], [2]... and then write the combined COMMIT: line covering all of them:\n\n${formattedGroups}`;
      }

      return `Existem ${groups.length} modificações distintas neste commit. Resuma cada uma como [1], [2]... e depois escreva a linha final COMMIT: contemplando todas elas na mesma frase:\n\n${formattedGroups}`;
    }

    if (isEnglish) {
      return `Analyze the staged code changes below and write one specific Conventional Commit line that explains what the code change actually does:\n\n${diff}`;
    }

    return `Analise os trechos de código alterado abaixo e escreva uma única linha de commit (Conventional Commits) específica que explique o que a mudança realmente faz no sistema:\n\n${diff}`;
  }

  private extractModificationGroups(diff: string): ModificationGroup[] {
    const fileSections = this.parseFileSectionsFromDiff(diff);
    if (fileSections.length <= 1) {
      return fileSections;
    }

    // Primeiro agrupa arquivos irmãos do mesmo componente/módulo imediato
    // (ex.: foo.component.ts + foo.component.html + foo.component.css)
    const byComponent = new Map<string, ModificationGroup>();
    for (const section of fileSections) {
      const existing = byComponent.get(section.label);
      if (existing) {
        existing.files.push(...section.files);
        if (existing.excerpt.length < 550) {
          existing.excerpt = `${existing.excerpt}\n${section.excerpt}`.slice(0, 650);
        }
      } else {
        byComponent.set(section.label, { ...section, files: [...section.files] });
      }
    }

    const componentGroups = Array.from(byComponent.values());
    if (componentGroups.length <= 4) {
      return componentGroups;
    }

    // Se houver mais de 4 grupos, consolida por escopo/área para manter entre 2 e 4
    // frentes claras e balanceadas para o modelo local.
    const byScope = new Map<string, ModificationGroup>();
    for (const group of componentGroups) {
      const existing = byScope.get(group.scope);
      if (existing) {
        existing.files.push(...group.files);
        if (!existing.label.includes(group.label)) {
          existing.label = `${existing.label}, ${group.label}`;
        }
        if (existing.excerpt.length < 650) {
          existing.excerpt = `${existing.excerpt}\n${group.excerpt}`.slice(0, 700);
        }
      } else {
        byScope.set(group.scope, { ...group, files: [...group.files] });
      }
    }

    const scopeGroups = Array.from(byScope.values());
    if (scopeGroups.length >= 2) {
      return scopeGroups.slice(0, 4);
    }

    return componentGroups.slice(0, 4);
  }

  private parseFileSectionsFromDiff(diff: string): ModificationGroup[] {
    const results: ModificationGroup[] = [];

    // Suporta tanto o formato estruturado do backend (`### caminho\n...`)
    // quanto o formato bruto do git (`diff --git a/... b/...`).
    if (diff.includes("\n### ")) {
      const parts = diff.split("\n### ");
      for (let i = 1; i < parts.length; i++) {
        const lines = parts[i].split("\n");
        const path = lines[0]?.trim() ?? "";
        if (!path || this.isNoisyFile(path)) {
          continue;
        }
        const excerpt = lines
          .slice(1)
          .filter((line) => line.startsWith("@") || line.startsWith("+") || line.startsWith("-"))
          .slice(0, 12)
          .join("\n")
          .slice(0, 500);
        if (excerpt) {
          results.push({
            scope: this.inferScopeFromPath(path),
            label: this.inferComponentLabel(path),
            files: [path],
            excerpt,
          });
        }
      }
      return results;
    }

    if (diff.includes("diff --git ")) {
      const chunks = diff.split(/^diff --git /m);
      for (const chunk of chunks) {
        if (!chunk.trim()) {
          continue;
        }
        const lines = chunk.split("\n");
        const header = lines[0] ?? "";
        const match = header.match(/\bb\/(.+)$/);
        const path = (match?.[1] ?? header.split(" ").pop() ?? "").replace(/^"+|"+$/g, "").trim();
        if (!path || this.isNoisyFile(path)) {
          continue;
        }

        const meaningfulLines: string[] = [];
        for (const line of lines.slice(1)) {
          if (line.startsWith("@@")) {
            const ctx = line.split("@@")[2]?.trim();
            if (ctx) {
              meaningfulLines.push(`@ ${ctx.slice(0, 100)}`);
            }
          } else if (
            (line.startsWith("+") || line.startsWith("-")) &&
            !line.startsWith("+++") &&
            !line.startsWith("---")
          ) {
            const body = line.slice(1).trim();
            if (
              body.length > 2 &&
              !body.startsWith("import ") &&
              !body.startsWith("use ") &&
              !body.startsWith("//")
            ) {
              meaningfulLines.push(`${line[0]}${body.slice(0, 130)}`);
            }
          }
          if (meaningfulLines.length >= 12) {
            break;
          }
        }

        if (meaningfulLines.length > 0) {
          results.push({
            scope: this.inferScopeFromPath(path),
            label: this.inferComponentLabel(path),
            files: [path],
            excerpt: meaningfulLines.join("\n").slice(0, 500),
          });
        }
      }
    }

    return results;
  }

  private inferScopeFromPath(rawPath: string): string {
    const generic = new Set([
      "src",
      "src-tauri",
      "app",
      "lib",
      "libs",
      "core",
      "shared",
      "common",
      "components",
      "pages",
      "services",
      "models",
      "utils",
      "features",
      "commands",
      "workers",
      "layout",
      "test",
      "tests",
    ]);
    const parts = rawPath
      .replace(/\\/g, "/")
      .toLowerCase()
      .split("/")
      .filter((p) => p.length > 0);
    if (parts.length <= 1) {
      return "config";
    }
    const dirParts = parts.slice(0, -1);
    const meaningful = dirParts.find((part) => !generic.has(part));
    if (meaningful) {
      return meaningful.replace(/^[-_]+|[-_]+$/g, "");
    }
    const fileStem = (parts[parts.length - 1] ?? "app").split(".")[0] ?? "app";
    return fileStem.replace(/^[-_]+|[-_]+$/g, "") || "app";
  }

  private inferComponentLabel(rawPath: string): string {
    const normalized = rawPath.replace(/\\/g, "/");
    const fileName = normalized.split("/").pop() ?? normalized;
    const stem = fileName
      .replace(/\.(component|service|model|page|pipe|directive|guard|interceptor|worker|spec|test)\.[^.]+$/i, "")
      .replace(/\.[^.]+$/, "");
    const scope = this.inferScopeFromPath(rawPath);
    return scope && scope !== stem.toLowerCase() ? `${scope}/${stem}` : stem;
  }

  private isNoisyFile(rawPath: string): boolean {
    const lower = rawPath.toLowerCase();
    return (
      lower.endsWith(".lock") ||
      lower.endsWith("package-lock.json") ||
      lower.endsWith("pnpm-lock.yaml") ||
      lower.endsWith(".min.js") ||
      lower.endsWith(".min.css") ||
      lower.endsWith(".map") ||
      lower.endsWith(".snap")
    );
  }

  private detectWebGpuSupport(): boolean {
    return typeof navigator !== "undefined" && "gpu" in navigator;
  }

  private finalizeGeneratedMessage(
    rawMessage: string,
    groups: ModificationGroup[],
    isEnglish: boolean,
  ): string {
    const withoutThink = rawMessage.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    const withoutFences = withoutThink.replace(/```[a-z]*\n?/gi, "").replace(/```/g, "").trim();

    const rawLines = withoutFences
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    // Extrai os resumos parciais `[1] ...`, `[2] ...` quando há múltiplas modificações
    const bulletItems: string[] = [];
    for (const line of rawLines) {
      const match = line.match(/^(?:[-*•]\s*)?\[(\d+)\]\s*(.+)$/);
      if (match?.[2]) {
        const cleanedBullet = match[2]
          .replace(/^[`"':-]+|[`"'.;]+$/g, "")
          .trim();
        if (cleanedBullet.length > 3) {
          bulletItems.push(this.lowercaseFirstChar(cleanedBullet));
        }
      }
    }

    const cleanedLines = rawLines
      .filter((line) => !/^(?:[-*•]\s*)?\[\d+\]/.test(line))
      .map((line) =>
        line
          .replace(/^[-*•]\s+/, "")
          .replace(/^(commit|mensagem de commit|commit message|sugest[aã]o|resposta)\s*:\s*/i, "")
          .replace(/^[`"']+|[`"']+$/g, "")
          .trim(),
      )
      .filter((line) => line.length > 0);

    const conventionalRegex =
      /^(feat|fix|refactor|docs|test|chore|build|ci|perf|style)(\([^)]+\))?!?:\s+(.+)/i;
    const matchedLine =
      cleanedLines.find((line) => conventionalRegex.test(line)) ??
      cleanedLines[cleanedLines.length - 1] ??
      rawMessage;

    const normalizedCommit = this.normalizeCommitLine(matchedLine);

    // Se havia múltiplas modificações e o modelo gerou os itens [1], [2]...,
    // verificamos se a linha COMMIT realmente contemplou mais de 1 mudança.
    // Caso o modelo tenha repetido apenas o item [1] na linha COMMIT, combinamos
    // automaticamente os itens distintos que a própria IA resumiu.
    if (groups.length > 1 && bulletItems.length >= 2) {
      const uniqueBullets = this.deduplicateBullets(bulletItems);
      if (uniqueBullets.length >= 2 && !this.commitCoversMultipleBullets(normalizedCommit, uniqueBullets)) {
        const match = normalizedCommit.match(conventionalRegex);
        const type = match?.[1]?.toLowerCase() ?? "feat";
        const distinctScopes = Array.from(new Set(groups.map((g) => g.scope))).slice(0, 3);
        const scopePart = distinctScopes.length > 0 ? `(${distinctScopes.join(", ")})` : "";
        const combinedBody = this.joinBulletPhrases(uniqueBullets.slice(0, 3), isEnglish);
        return `${type}${scopePart}: ${combinedBody}`;
      }
    }

    return normalizedCommit;
  }

  private normalizeCommitLine(line: string): string {
    const cleaned = line
      .replace(/^[`"']+|[`"']+$/g, "")
      .replace(/\.+$/, "")
      .trim();

    return cleaned.replace(
      /^((?:feat|fix|refactor|docs|test|chore|build|ci|perf|style)(?:\([^)]+\))?!?:)\s+([A-ZÀ-Ý])/,
      (_full, prefix: string, firstChar: string) => `${prefix} ${firstChar.toLowerCase()}`,
    );
  }

  private deduplicateBullets(bullets: string[]): string[] {
    const result: string[] = [];
    for (const item of bullets) {
      const norm = item.toLowerCase();
      if (!result.some((existing) => existing.toLowerCase() === norm)) {
        result.push(item);
      }
    }
    return result;
  }

  private commitCoversMultipleBullets(commitLine: string, bullets: string[]): boolean {
    const body = commitLine.replace(/^[^:]+:\s*/, "").toLowerCase();
    let coveredCount = 0;

    for (const bullet of bullets) {
      const keywords = bullet
        .toLowerCase()
        .split(/\s+/)
        .map((w) => w.replace(/[^a-zà-ÿ0-9]/gi, ""))
        .filter((w) => w.length >= 4);

      if (keywords.length === 0) {
        continue;
      }

      const hasKeywordMatch = keywords.some((kw) => body.includes(kw));
      if (hasKeywordMatch) {
        coveredCount++;
      }
    }

    return coveredCount >= 2;
  }

  private joinBulletPhrases(phrases: string[], isEnglish: boolean): string {
    if (phrases.length === 0) {
      return "";
    }
    if (phrases.length === 1) {
      return phrases[0];
    }
    const conjunction = isEnglish ? " and " : " e ";
    return `${phrases.slice(0, -1).join(", ")}${conjunction}${phrases[phrases.length - 1]}`;
  }

  private lowercaseFirstChar(text: string): string {
    if (!text) {
      return text;
    }
    return text[0].toLowerCase() + text.slice(1);
  }
}
