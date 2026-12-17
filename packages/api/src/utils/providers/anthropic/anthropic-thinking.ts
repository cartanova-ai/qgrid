import { execFile, execFileSync } from "node:child_process";

import { resolveAnthropicEffort } from "../common/effort";
import { ThinkingValidationError } from "../common/thinking";
import {
  ANTHROPIC_DEFAULT_EFFORT,
  canonicalAnthropicModel,
  usesAdaptiveThinking,
} from "./anthropic-constants";

const THINKING_OFF_MODELS = new Set([
  "claude-haiku-4-5",
  "claude-sonnet-4-6",
  "claude-sonnet-5",
  "claude-opus-4-5",
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-opus-5",
  "claude-haiku-5-5",
  "claude-sonnet-5-5",
]);

let extraBodyRuntimeSupported: boolean | undefined;
let prewarmInflight: Promise<void> | null = null;

function isSupportedClaudeVersionOutput(output: string): boolean {
  const version = output.match(/^(\d+)\.(\d+)\.(\d+)/);
  const [major, minor, patch] = version?.slice(1).map(Number) ?? [];

  return (
    major !== undefined &&
    minor !== undefined &&
    patch !== undefined &&
    (major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 295))))
  );
}

/** Pre-warms the `claude --version` check asynchronously at startup so request paths stay non-blocking. */
export function prewarmAnthropicThinkingRuntime(): Promise<void> {
  if (extraBodyRuntimeSupported !== undefined) return Promise.resolve();

  if (prewarmInflight) return prewarmInflight;

  prewarmInflight = new Promise<void>((resolve) => {
    execFile(
      "claude",
      ["--version"],
      {
        encoding: "utf8",
        timeout: 5000,
        env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
      },
      (error, stdout) => {
        if (!error && stdout) {
          extraBodyRuntimeSupported = isSupportedClaudeVersionOutput(stdout);
        }

        prewarmInflight = null;
        resolve();
      },
    );
  });

  return prewarmInflight;
}

/** These modes were verified through native extra-body delivery on Claude Code 2.1.295. */
export function assertAnthropicThinkingRuntime(extraBody: string | undefined): void {
  if (!extraBody) return;

  let supported = extraBodyRuntimeSupported;

  if (supported === undefined) {
    try {
      const output = execFileSync("claude", ["--version"], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
        env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
      });

      supported = isSupportedClaudeVersionOutput(output);
      extraBodyRuntimeSupported = supported;
    } catch {
      // Transient spawn/timeout errors are not latched permanently so a subsequent request can retry.
      supported = false;
    }
  }

  if (!supported) {
    throw new ThinkingValidationError(
      "thinking:false for Haiku 5.5 and Sonnet 5.5 requires Claude Code 2.1.295 or later; runtime version could not be verified",
    );
  }
}

export function resolveAnthropicThinking(model: string, thinking?: boolean, effort?: string) {
  const canonical = canonicalAnthropicModel(model);

  if (thinking === false && !THINKING_OFF_MODELS.has(canonical)) {
    const reason = usesAdaptiveThinking(canonical)
      ? "this model requires thinking"
      : "thinking-off support has not been verified for this model";

    throw new ThinkingValidationError(
      `thinking:false is not supported for anthropic/${canonical}: ${reason}`,
    );
  }

  return {
    // Never accept caller-provided extra body data or inherit it from the host environment.
    extraBody:
      thinking === false && (canonical === "claude-haiku-5-5" || canonical === "claude-sonnet-5-5")
        ? JSON.stringify({
            thinking: { type: canonical === "claude-sonnet-5-5" ? "between_tools" : "disabled" },
          })
        : undefined,
    mode:
      thinking === true
        ? ("adaptive" as const)
        : thinking === false || !usesAdaptiveThinking(canonical)
          ? ("disabled" as const)
          : undefined,
    effort:
      thinking === false
        ? ANTHROPIC_DEFAULT_EFFORT
        : (resolveAnthropicEffort(effort) ?? ANTHROPIC_DEFAULT_EFFORT),
  };
}
