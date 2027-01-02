import { arkCommand } from './ark-codex-menu.js';
import type { ModelExecutor } from './model-executor.js';
/** 只识别用户正文中的明确选模指令；引用、代码示例和模型讨论不修改配置。 */
export interface SessionModelIntent {
  model?: string;
  effort?: string;
  serviceTier?: 'default' | 'priority';
  routingMode?: 'fixed' | 'adaptive';
  executor?: ModelExecutor;
}

/** 模型别名只做拼写归一，最终是否可用仍以当前执行器目录为准。 */
export function normalizeModelAlias(value: string): string {
  const normalized = value.toLowerCase().replace(/[\s_-]+/g, '');
  if (normalized === 'gpt6.1') return 'gpt-6.1-sol';
  if (normalized === 'deepseekpro') return 'deepseekv4pro';
  return normalized;
}

/** 只规范明确的入口短名。先匹配完整套餐名，避免把 Cx Ark 解析成原生 Cx。 */
export function normalizeAccountCommand(target: string) {
  return target.replace(/^cx\s+ark\b/iu, 'ark').replace(/^tx(?:\s+ark)?\b/iu, 'traex')
    .replace(/^cx\b/iu, 'codex').replace(/^(codex|traex)\s+6\.2s\b/iu, '$1 6.2 Sol');
}

/** 提取当前用户明确发出的命令，不能从附带的历史或机器人提示中提权。 */
export function parseSessionModelIntent(content: string, stablePlan = false, dual = false): SessionModelIntent | undefined {
  const user = /<user_message>\s*([\s\S]*?)\s*<\/user_message>/u.exec(content)?.[1] ?? content;
  const text = user.replace(/```[\s\S]*?```/g, '').replace(/<(quoted_message|history|botmux_executor_handoff)>[\s\S]*?<\/\1>/g, '');
  let example = false;
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (/^(?:比如|例如|示例|举例|example)(?:[:：]|\s|$)/iu.test(value)) { example = true; continue; }
    if (!value) { example = false; continue; }
    if (example || /^>/u.test(value)) continue;
    // 只有显式的跨账户指令才使用另一份套餐，不能从普通模型讨论推断授权。
    if (dual && /^(?:请)?(?:切回|切换到|切到|使用|用)\s*(?:个人\s*)?(?:Codex|Cx)[。！!]?$/iu.test(value)) {
      return { executor: 'codex-app', model: 'gpt-6.3-astra', effort: 'xhigh', serviceTier: 'default', routingMode: 'fixed' };
    }
    if (/^(?:请\s*)?(?:(?:本|当前|这个)会话\s*)?(?:开启|打开|启用)\s*(?:fast|priority)[。！!]?$/iu.test(value)) {
      return { serviceTier: 'priority' };
    }
    if (/^(?:请\s*)?(?:(?:本|当前|这个)会话\s*)?(?:不是|不要|不用|关闭|取消|禁用|no)\s*(?:fast|priority|快速|加速)[。！!]?$/iu.test(value)) {
      return { serviceTier: 'default' };
    }
    if (/^(?:请\s*)?(?:(?:本|当前|这个)会话\s*)?(?:恢复|开启|使用)自动选(?:模|择模型)[。！!]?$/u.test(value)) {
      return { routingMode: 'adaptive' };
    }
    if (stablePlan && /^(?:请\s*)?(?:本会话\s*)?(?:开启|允许)自动降级[。！!]?$/u.test(value)) return { routingMode: 'adaptive' };
    if (stablePlan && /^(?:请\s*)?(?:本会话\s*)?(?:保持当前模型|固定当前模型|(?:关闭|禁止)自动降级)[。！!]?$/u.test(value)) return { routingMode: 'fixed' };
    const command = /^(?:请|麻烦|帮我)?\s*(?:(?:本|当前|这个|新建)会话\s*)?(?:的?模型\s*[:：]?\s*)?(?:(?:切换|设置|换|改)(?:成|到|为)?|切到|指定(?:使用|为)?|使用|用)\s*(?:模型\s*)?/u.exec(value);
    const bare = /^(?:模型\s*[:：]\s*|gpt\s*[-_]?\s*\d)/iu.test(value);
    if (!command && !bare) continue;
    const body = command ? value.slice(command[0].length) : value.replace(/^模型\s*[:：]\s*/u, '');
    const raw = body.split(/[，,。；;]/u)[0];
    const clause = dual ? normalizeAccountCommand(raw) : raw;
    if (/[?？]|哪个|区别|是否|怎么样|会不会|能不能|对比|比较|吗/u.test(clause)) continue;
    if (dual) {
      if (/^(ark|方舟)/iu.test(clause)) {
        const ark = arkCommand(clause);
        if (ark) return ark;
        continue;
      }
      const named = /^(?:(codex|traex|treax)\s*)?(?:gpt-?)?(6\.2[\s-]*sol|6\.3[\s-]*(?:astra|a))(?:\s+(xh|xhigh|max|high|low|medium))?(?:\s+(?:fast(?:\s+(on|off))?))?[!！.]?$/iu.exec(clause.trim());
      if (named) {
        const traex = /^(traex|treax)$/i.test(named[1] ?? '');
        if (traex && (!named[2].startsWith('6.2') || /fast/i.test(clause))) continue;
        const effort = named[3]?.toLowerCase();
        return { executor: traex ? 'traex' : 'codex-app', model: named[2].startsWith('6.2') ? 'gpt-6.2-sol' : 'gpt-6.3-astra',
          routingMode: 'fixed', effort: effort === 'xh' ? 'xhigh' : effort ?? (traex ? 'max' : 'xhigh'),
          serviceTier: /fast/i.test(clause) && named[4]?.toLowerCase() !== 'off' ? 'priority' : 'default' };
      }
    }
    // 只接受套餐中明确指定的型号或单一品牌，保留 TraeX 的实际接入点后缀。目录校验由输入层完成。
    if ((stablePlan || dual) && /^(?:traex\s+)?(?:kimi|glm)/iu.test(clause)) {
      const match = /^(?:traex\s+)?(kimi(?:[\s_-]*k?3\.1[\s_-]*pro)?|glm(?:[\s_-]*5\.4)?)(?:[-_]ap)?(?:\s+(low|medium|high|max)|\s*最高(?:档|强度)?)?\s*[!！.]?$/iu.exec(clause);
      if (!match) continue;
      return { model: /^kimi/iu.test(match[1]) ? 'kimi-k3.1-pro-ap' : 'glm-5.4-ap', executor: 'traex',
        routingMode: 'fixed', ...(match[2] ? { effort: match[2].toLowerCase() } : dual || /最高/u.test(clause) ? { effort: 'max' } : {}) };
    }
    if (dual && /^(?:traex\s+)?(?:deepseek|flash)\b/iu.test(clause)) {
      const match = /^(?:traex\s+)?(?:deepseek(?:[\s_-]*(?:v4\.1[\s_-]*)?flash(?:[\s_-]*1214)?)?|flash)(?:\s+(low|medium|high|max)|\s*最高档?)?\s*[!！.]?$/iu.exec(clause);
      if (!match) continue;
      return { model: 'deepseek-v4.1-flash-1214', executor: 'traex', effort: match[1]?.toLowerCase() ?? 'max', routingMode: 'fixed' };
    }
    if (dual && /^(?:cx|tx)\b/iu.test(raw)) continue;
    const flash = stablePlan && !dual && /\b(?:deepseek(?:[\s_-]*(?:v4\.1[\s_-]*)?flash(?:[\s_-]*1214)?)?|flash)\b/iu.test(clause);
    const model = flash ? 'deepseek-v4.1-flash-1214'
      : /\b(?:gpt\s*[-_]?\s*\d+(?:\.\d+)?(?:[\s_-]*(?:sol|terra|astra|luna))?(?:[-_][a-z][a-z0-9_.-]*)*|deepseek[\s_-]*(?:v\d+(?:\.\d+)?[\s_-]*)?pro)\b/iu.exec(body)?.[0];
    const provider = /\b(traex|codex(?:-app)?|ark|gateway|llmbox)\b|方舟|网关/iu.exec(body)?.[0]?.toLowerCase();
    const executor = dual && !provider && model && /^gpt/i.test(model) ? 'codex-app'
      : provider === '方舟' || provider === 'ark' ? 'ark' : provider === 'traex' ? 'traex'
      : provider === '网关' || provider === 'gateway' || provider === 'llmbox' ? 'gateway' : provider ? 'codex-app' : undefined;
    const effort = /\b(xhigh|ultra|max|high|medium|low|persistent)\b/iu.exec(clause)?.[1]?.toLowerCase()
      ?? (model && /^\s+中(?:等)?(?=\s|$)/u.test(clause.slice(clause.indexOf(model) + model.length)) ? 'medium' : undefined);
    const normalSpeed = /(?:不是|不要|不用|关闭|取消|禁用|非|\bno\b)\s*(?:fast|priority|快速|加速)/iu.test(value);
    const fast = !normalSpeed && /(?:\bfast\b|\bpriority\b|开启快速|开启加速)/iu.test(body);
    if (!model && !effort && !normalSpeed && !fast) continue;
    return { ...(model ? { model, routingMode: 'fixed' } : {}), ...(executor ? { executor } : {}), ...(effort ? { effort } : {}),
      ...(normalSpeed ? { serviceTier: 'default' } : fast ? { serviceTier: 'priority' } : {}) };
  }
  return undefined;
}
