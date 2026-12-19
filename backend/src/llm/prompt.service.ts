// PromptService — loads the YAML prompt templates and renders them by
// substituting `{token}` placeholders. The templates ship as .yaml files
// (template.yaml) and are copied to dist/ via nest-cli.json assets, so
// `path.join(__dirname, 'templates', ...)` resolves under both ts-jest (src/)
// and the compiled bundle (dist/src/). Pure rendering — the queryprismName / lang
// are passed in by the caller (AiQuestionService) via the context object.
// Known limitation: there is no few-shot SQL example library — the per-engine
// examples were removed with the data-training sample library; the loader is
// gone too, so re-adding few-shot means bringing back both.
import { Injectable, Logger } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';

type Templates = Record<string, string>;

/** Substitute every `{token}` in `tpl` with `ctx[token]`, or '' when absent.
 *  Substituted values are inserted verbatim (not re-scanned), so literal
 *  braces inside example SQL or sample data are safe. */
export function renderTemplate(
  tpl: string,
  ctx: Record<string, string | undefined>,
): string {
  return tpl.replace(/\{(\w+)\}/g, (_m, key: string) => ctx[key] ?? '');
}

@Injectable()
export class PromptService {
  private readonly logger = new Logger(PromptService.name);
  private readonly templates: Templates;

  constructor() {
    const dir = join(__dirname, 'templates');
    this.templates = this.loadTemplates(join(dir, 'template.yaml'));
    this.logger.log(
      `loaded ${Object.keys(this.templates).length} prompt templates`,
    );
  }

  /** Render the named template with the given context. Throws on an unknown
   *  template key (a programming error, not a user error). */
  render(templateKey: string, ctx: Record<string, string | undefined>): string {
    const tpl = this.templates[templateKey];
    if (tpl === undefined) {
      throw new Error(`Unknown prompt template: ${templateKey}`);
    }
    return renderTemplate(tpl, ctx);
  }

  /** Load + parse a YAML file with actionable error context (P2-5: a
   *  missing/corrupt file used to bubble a raw ENOENT/yaml error out of the
   *  DI container with no hint of WHICH template file was broken). */
  private loadYaml<T>(file: string): T {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (e) {
      throw new Error(
        `无法读取 prompt 模板文件 ${file}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    try {
      return parseYaml(text) as T;
    } catch (e) {
      throw new Error(
        `prompt 模板不是合法 YAML: ${file}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /** template.yaml specifically: Templates is a keyed-string map — a YAML
   *  typo (a nested block where a string was expected) fails HERE at boot,
   *  not as undefined-template weirdness on first render (P2-5). */
  private loadTemplates(file: string): Templates {
    const parsed = this.loadYaml<Record<string, unknown>>(file);
    for (const [k, v] of Object.entries(parsed ?? {})) {
      if (typeof v !== 'string') {
        throw new Error(
          `prompt 模板 ${file} 的 ${k} 条目必须是字符串（得到 ${typeof v}）`,
        );
      }
    }
    return parsed as Templates;
  }
}
