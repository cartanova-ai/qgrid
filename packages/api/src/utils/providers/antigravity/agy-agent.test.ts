import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ANTIGRAVITY_NO_TOOLS_PREAMBLE,
  buildAgentDefinition,
  sweepStaleAgentDirs,
  writeAgentFile,
} from "./agy-agent";
import { ANTIGRAVITY_ACP_AGENT_NAME, antigravityAgentsDir } from "./antigravity-constants";

let agentsDir: string;

beforeEach(() => {
  agentsDir = mkdtempSync(path.join(tmpdir(), "qgrid-agy-agents-"));
});
afterEach(() => {
  rmSync(agentsDir, { recursive: true, force: true });
});

describe("buildAgentDefinition (base agent.md)", () => {
  it("격리 프론트매터 + Core Instructions 아래 서문과 호출자 system", () => {
    const md = buildAgentDefinition("qgrid-abc", "You are X.");
    const [, frontmatter, body] = md.split("---");
    expect(frontmatter).toContain("name: qgrid-abc");
    expect(frontmatter).toContain("hidden: true");
    expect(frontmatter).toContain("mainAgent: true");
    expect(frontmatter).toContain("subagent: false");
    expect(frontmatter).toContain("inheritCustomizations: false");
    expect(frontmatter).toContain("excludeDefaultComponents: true");
    expect(frontmatter).toMatch(/tools:\n  - finish\n/);
    expect(frontmatter).not.toContain("tools: []");
    expect(body).toContain("# Core Instructions");
    expect(body).toContain(ANTIGRAVITY_NO_TOOLS_PREAMBLE);
    expect(body?.indexOf(ANTIGRAVITY_NO_TOOLS_PREAMBLE)).toBeLessThan(body!.indexOf("You are X."));
  });

  it("system 이 없어도 도구 없음 서문은 항상 들어간다", () => {
    expect(buildAgentDefinition("qgrid-x")).toContain(ANTIGRAVITY_NO_TOOLS_PREAMBLE);
  });
});

describe("writeAgentFile", () => {
  it.skipIf(process.platform === "win32")(
    "system 프롬프트 전문이 들어가므로 0700 디렉토리 / 0600 파일로 쓴다(umask 무관)",
    () => {
      const dir = writeAgentFile(agentsDir, "qgrid-perm", "---\nname: qgrid-perm\n---\nsecret system\n");
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(path.join(dir, "agent.md")).mode & 0o777).toBe(0o600);
    },
  );
});

describe("sweepStaleAgentDirs", () => {
  it("오래된 qgrid-* 디렉토리만 지우고 최근 것과 다른 agent 는 남긴다", () => {
    const stale = path.join(agentsDir, "qgrid-stale");
    const fresh = path.join(agentsDir, "qgrid-fresh");
    const other = path.join(agentsDir, "my-agent");
    const base = path.join(agentsDir, ANTIGRAVITY_ACP_AGENT_NAME);
    for (const dir of [stale, fresh, other, base]) {
      mkdirSync(dir);
      writeFileSync(path.join(dir, "agent.md"), "---\nname: x\n---\n");
    }
    const twoHoursAgo = (Date.now() - 2 * 60 * 60_000) / 1000;
    utimesSync(stale, twoHoursAgo, twoHoursAgo);
    utimesSync(other, twoHoursAgo, twoHoursAgo);
    // 상주 ACP 프로세스의 base agent 는 오래돼도 지우지 않는다.
    utimesSync(base, twoHoursAgo, twoHoursAgo);

    expect(sweepStaleAgentDirs(agentsDir)).toEqual(["qgrid-stale"]);
    expect(readdirSync(agentsDir).toSorted()).toEqual(["my-agent", "qgrid-acp", "qgrid-fresh"]);
  });

  it("agents 디렉토리가 없으면 아무것도 하지 않는다", () => {
    expect(sweepStaleAgentDirs(path.join(agentsDir, "missing"))).toEqual([]);
  });
});

describe("antigravityAgentsDir", () => {
  it("agent 파일은 운영자 HOME 이 아니라 격리 cwd 의 워크스페이스 .agents/agents 에 쓴다", () => {
    expect(antigravityAgentsDir("/tmp/qgrid-antigravity")).toBe(
      "/tmp/qgrid-antigravity/.agents/agents",
    );
    expect(antigravityAgentsDir()).not.toContain(".gemini");
  });
});
