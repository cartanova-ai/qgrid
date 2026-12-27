# Qgrid

[English](./README.md) · **한국어**

**LLM 구독 토큰을 API처럼 사용.** OpenAI, Anthropic, xAI(Grok), Google Antigravity 구독 크레딧을 HTTP API로 노출하는 LLM 프록시 서버.

종량제 API 키 없이 **구독 정액제**로 GPT-6, Claude Opus, Gemini 4, Grok 등을 호출. N개 계정의 쿼터를 풀링하여 병렬 분산.

---

## 다른 구독 프록시와 다른점

기존 구독 토큰 프록시(claude-proxy 등)는 CLI를 한 번 호출하고 텍스트를 반환하는 **single-turn 텍스트 프록시**입니다. 구독 토큰은 공식 API가 아니라 CLI/앱을 통해서만 사용 가능하고, 단순 CLI 호출로는 tool-call, structured output, multi-turn agent loop 같은 API 기능을 쓸 수 없기 때문입니다.

Qgrid는 네 구독 기반 런타임 위에 AI SDK `LanguageModelV3` custom provider를 구현하여 이 문제를 해결합니다:

- **OpenAI** — `https://chatgpt.com/backend-api/codex/responses`에 HTTPS로 직접 요청하고 SSE 응답을 해석합니다. Qgrid는 Codex CLI identity header를 보내고 매 turn 전체 대화 history를 재전송합니다. `sessionKey`에서 파생한 불투명 key로 provider thread를 보관하지 않고 prompt-cache affinity를 유지합니다.
- **Anthropic** — Claude Code `stream-json` 모드. 요청마다 격리된 프로세스를 fresh spawn하고 전체 대화 히스토리를 재주입하므로, persistent session 없이도 multi-turn이 동작합니다.
- **Grok (xAI)** — xAI 구독 OAuth 토큰 하나로 직접 요청합니다. 텍스트는 Grok chat proxy(`cli-chat-proxy.grok.com`), 이미지·비디오·음성 인식·음성 합성은 `api.x.ai`를 씁니다. 대화 히스토리는 Qgrid가 직접 재전송합니다.
- **Antigravity** — 서버 호스트에 로그인된 `agy` CLI를 계정 `HOME` 슬롯마다 상주 `agy acp` 프로세스로 실행합니다. 여러 계정을 weight로 라우팅하며, `sessionKey`나 도구 루프의 깨끗한 턴은 ACP 세션을 핀으로 유지해 Gemini 대화 캐시를 이어 씁니다.

덕분에:

- **Tool Calling** — AI SDK의 `tools` 옵션이 네 provider 모두에서 그대로 동작. 서버가 OpenAI에는 tool을 네이티브 function으로 넘기고, 나머지 provider에서는 structured output emulation으로 tool-call 형태를 만들며, AI SDK가 tool 실행을 관리.
- **Multi-step Agent Loop** — `stopWhen`, `maxSteps`로 tool-call → tool 실행 → 다음 턴을 자동 반복. 구독 토큰으로 agent를 만들 수 있음.
- **Structured Output** — `Output.object({ schema })` 로 JSON schema를 요청합니다. OpenAI와 Grok은 디코딩 단계에서 schema를 강제(constrained decoding)합니다. Anthropic과 Antigravity는 `--json-schema` 채점이나 숨은 재시도 없이 호출자 원본 schema를 시스템 프롬프트 말미에 텍스트로 주입해 평문 모드로 생성하고 코드 펜스만 제거하며, 검증은 호출자의 zod가 맡아 위반 출력이 깨진 JSON 대신 명시적 검증 실패로 드러납니다.
- **Prompt Caching** — `sessionKey`를 넘기면 OpenAI·Grok에서는 매 요청 전체 history를 재전송하면서 안정적인 불투명 `prompt_cache_key` affinity를 유지하고, Antigravity에서는 직전 턴의 ACP 세션을 핀으로 이어 씁니다.
- **Streaming** — [Sonamu Framework](https://github.com/cartanova-ai/sonamu)의 SSE 기반 실시간 텍스트 스트리밍.

---

## 왜 Qgrid?

- **API 키 비용 0원** — 이미 결제 중인 OpenAI, Anthropic, xAI, Antigravity 구독 계정을 그대로 사용. 별도 종량제 API 키 불필요.
- **Tool Calling + Agent Loop** — 구독 토큰으로 tool-call, multi-step agent loop 가능. 단순 텍스트 프록시가 아님.
- **AI SDK 호환** — 기존 코드에서 `model` 한 줄만 교체. `generateText`, `streamText`, structured output, tool-call 전부 동작.
  ```ts
  model: qgrid("openai/gpt-6-luna")  // 이것만 바꾸면 됨
  ```
- **N개 구독 풀링** — 팀원 구독 계정을 모아서 병렬 처리. smooth weighted routing으로 요청을 토큰에 분산. 토큰별 quota threshold로 사용률 초과 토큰은 라우팅에서 자동 제외.
- **Request Log 대시보드** — 매 요청의 토큰 사용량, 비용, 캐시 적중, TTFT, tool-call 내역, reasoning을 웹 UI에서 실시간 확인.
- **이미지 생성** — AI SDK `generateImage`와 `qgrid.image()`로 구독 기반 이미지 생성·편집을 직접 호출합니다. 대시보드 채팅은 이미지 도구를 기본 제공하며 일반·투명 이미지 모두 같은 Images 엔드포인트를 사용합니다.
- **비디오와 음성** — `experimental_generateVideo`로 Grok 비디오 생성, `transcribe`와 `generateSpeech`로 Grok·OpenAI 음성 인식과 합성, WebRTC 기반 GPT-Live 음성 대화.
- **Decisions** — AI SDK `experimental_decide`를 OpenAI Decisions(`gpt-6-luna`)로 실행합니다. 텍스트를 생성하지 않고 선택, 점수, 참·거짓 확률을 돌려줍니다.
- **OpenAI + Anthropic + Grok + Antigravity** — 네 provider의 구독 계정을 모두 등록 가능. OpenAI·Anthropic·Grok은 원클릭 OAuth 로그인, Antigravity는 대시보드 또는 터미널 `agy` Google 로그인 지원.

---

## 빠른 시작

### 1. 서버 실행

```bash
npm i -g @cartanova/qgrid-cli
```

Qgrid는 OAuth 토큰과 request log를 저장하기 위해 PostgreSQL이 필요합니다.
이미 접근 가능한 PostgreSQL이 있으면 바로 연결하면 되고, 로컬에 없으면 Docker로 띄울 수 있습니다:

```bash
docker run --name qgrid-postgres \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=qgrid \
  -p 5432:5432 \
  -d postgres:18

qgrid --db postgres://postgres:postgres@localhost:5432/qgrid
```

`http://localhost:44900`에서 대시보드 접속 → 토큰 등록 (OAuth 로그인).
> 모든 인증은 각 프로바이더의 Oauth flow를 따라갑니다.
> 로그인 성공시 받은 token을 permanently하게 저장하기위해 postgres 의존성이 필요합니다 (**postgres:18**)

### 2. SDK 설치

```bash
pnpm add @cartanova/qgrid-ai-sdk
```

### 3. 코드 한 줄만 변경

```diff
 import { generateText } from "ai";
-import { openai } from "@ai-sdk/openai";
+import { qgrid } from "@cartanova/qgrid-ai-sdk";

 const { text } = await generateText({
-  model: openai("gpt-6-luna"),
+  model: qgrid("openai/gpt-6-luna"),
   prompt: "서울 날씨 알려줘",
 });
```

기존 AI SDK 코드 그대로. `model`만 바꾸면 qgrid 서버를 통해 구독 토큰으로 호출됩니다.

### 4. (선택) 다른 provider에 로거 추가

이미 google/openai provider를 직접 쓰고 있다면, **한 줄 추가**로 대시보드에서 로그를 볼 수 있습니다:

```diff
+import { createQgridLogger } from "@cartanova/qgrid-ai-sdk";

 const { text } = await generateText({
   model: google("gemini-3-flash"),
   prompt: "복잡한 질문",
+  telemetry: createQgridLogger({ serverUrl: "http://localhost:44900" }),
 });
```

---

## 아키텍처

- **OpenAI** — `https://chatgpt.com/backend-api/codex/responses`를 직접 호출합니다. 기본값인 `QGRID_OPENAI_TRANSPORT=websocket`은 같은 URL의 scheme을 `wss`로 바꾸고 동일한 prompt-cache affinity의 순차 요청에서 연결을 재사용합니다. Cache affinity가 없는 요청은 요청마다 연결 하나를 사용합니다. `QGRID_OPENAI_TRANSPORT=https`도 사용할 수 있지만 prompt-cache connection affinity는 유지하지 않습니다. Ambiguous request는 재전송하지 않습니다. Handshake가 401로 거부됐음이 확정된 경우에만 credential을 갱신하고 한 번 다시 연결합니다. 잘못된 selector 값은 dispatcher 설정 시 즉시 실패합니다.
- **Anthropic** — 요청마다 격리된 Claude Code 프로세스를 fresh spawn (`stream-json` 입출력, 토큰별 config 격리). 대화 히스토리는 매 턴 재주입. OAuth 토큰 자동 refresh.
- **Grok** — xAI 구독 엔드포인트를 직접 호출하고 smooth weighted routing으로 토큰에 분산합니다. `QGRID_GROK_MAX_INFLIGHT_PER_TOKEN`으로 토큰당 동시 요청 수를 제한할 수 있습니다.
- **Antigravity** — 계정별 독립 `HOME` 슬롯(`QGRID_ANTIGRAVITY_HOME_DIR`)마다 상주 `agy acp` 프로세스를 유지하며 smooth weighted routing으로 분산합니다. qgrid는 슬롯 경로만 저장하고 Antigravity OAuth 토큰은 보관하지 않습니다.
- **그 밖의 OpenAI API** — 실시간 음성, GPT-Live, Decisions는 Responses 경로와 같은 OpenAI 토큰 풀(선택, quota 게이트, OAuth refresh)을 씁니다. Decisions는 공개 `api.openai.com/v1/decisions` 엔드포인트를 구독 토큰으로 호출합니다.
- **Quota threshold** — 토큰별 사용률 임계값(기본 80%). 임계값을 넘은 토큰은 rolling window가 회복될 때까지 라우팅에서 제외.
- **Request Log** — 매 요청의 generate step, tool-call step, reasoning, 토큰 사용량, 캐시 지표, TTFT, 비용을 DB에 기록. 대시보드에서 확인.

> **Private backend 주의:** OpenAI 경로는 문서화된 public API가 아니라 ChatGPT의 private Codex backend를 사용합니다. URL, request field, identity header 요구사항, SSE event, quota 응답, 가용성은 예고 없이 바뀔 수 있습니다. 이 migration은 mock 기반 protocol/transport test로 검사했으며, 실제 provider 계정에 대한 live 검증을 주장하지 않습니다.

---

## SDK 사용법

자세한 사용법은 [`@cartanova/qgrid-ai-sdk` README](./packages/ai-sdk/README.ko.md)를 참조하세요.

### 텍스트 생성

```typescript
const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  instructions: "당신은 학술 논문 요약가입니다.",
  prompt: paperText,
});
```

### Structured Output

```typescript
const { output } = await generateText({
  model: qgrid("openai/gpt-5.6-terra"),
  prompt: paperText,
  output: Output.object({
    schema: z.object({
      title: z.string(),
      authors: z.array(z.string()),
      keyFindings: z.array(z.string()),
    }),
  }),
});
```

### 스트리밍

```typescript
const { textStream } = streamText({
  model: qgrid("openai/gpt-6-luna"),
  prompt: "TypeScript의 장점을 설명해줘",
});

for await (const chunk of textStream) {
  process.stdout.write(chunk);
}
```

### Tool Calling

```typescript
const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  prompt: "서울 날씨 알려줘",
  tools: {
    getWeather: tool({
      description: "도시의 현재 날씨 조회",
      inputSchema: z.object({ city: z.string() }),
      execute: async ({ city }) => ({ temperature: 22, condition: "맑음" }),
    }),
  },
  stopWhen: isStepCount(3),
});
```

### Prompt Caching (sessionKey)

```typescript
// 전체 history를 재전송하고 불투명 prompt-cache affinity 유지 (OpenAI)
const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  prompt: nextTurn,
  providerOptions: { qgrid: { sessionKey: "chat-room-42" } },
});
```

### 이미지 생성

```typescript
import { generateImage } from "ai";
import { qgrid, type QgridImageProviderOptions } from "@cartanova/qgrid-ai-sdk";

// 채팅 모델 없이 구독 Images 엔드포인트 직접 호출
const { image, usage, providerMetadata } = await generateImage({
  model: qgrid.image("openai/gpt-image-2"),
  prompt: "우주를 나는 고래 일러스트",
  providerOptions: {
    qgrid: { background: "opaque" } satisfies QgridImageProviderOptions,
  },
});

image.uint8Array; // 실제 반환된 PNG bytes
usage.inputTokens; // 이미지 모델 usage
providerMetadata.qgrid?.images[0]; // requestLogId, generation: 생성 조건과 세부 usage
```

모델 ID는 Codex의 요청 식별자이며 실제 제공 모델 버전의 증거가 아닙니다. 표준 최상위 `size`와 중첩 없는 `providerOptions.qgrid.quality`는 정확한 출력을 보장하지 않는 힌트입니다. 원하는 비율은 프롬프트에 적고 실제 조건은 `providerMetadata.qgrid.images[].generation`에서 확인하세요. qgrid는 리사이즈하지 않습니다. 비용은 이미지 usage에 공개 API 단가를 적용한 추정치이며 별도 채팅 비용은 없습니다. 옵션·제약과 usage가 없을 때의 추정 방식은 [SDK 이미지 계약](packages/ai-sdk/README.ko.md#image-generation)을 참고하세요.

참조 이미지 편집은 표준 이미지 프롬프트로 전달합니다:

```typescript
const { image } = await generateImage({
  model: qgrid.image("openai/gpt-image-2"),
  prompt: {
    text: "이 이미지를 스타일 레퍼런스로 사용해서 포스터를 만들어줘",
    images: [referenceImageBytes],
  },
});
```

PNG/JPEG/WebP 참조 이미지는 최대 5개를 지원합니다. 큰 인라인 사진은 압축하거나 리사이즈해서 전달하세요. 과도하게 큰 입력은 거부합니다. `generateText`에는 이미지 생성 옵션이 없고 일반 이미지 인식도 지원하지 않습니다. 대시보드 `qgrid_chat`의 별도 자동 이미지 생성 경로는 유지됩니다.

### Decisions

```typescript
import { experimental_decide as decide } from "ai";

// 텍스트 대신 확률을 돌려주며 출력 토큰은 과금되지 않습니다
const { answers } = await decide({
  model: qgrid.decision("openai/gpt-6-luna"),
  state: "주문 금액이 두 번 결제됐어요. 환불해 주세요!",
  questions: {
    department: {
      type: "choice",
      instructions: "어느 부서가 처리해야 하나요?",
      criteria: { billing: "결제와 환불", other: "기타" },
    },
    refund: { type: "boolean", instructions: "고객이 환불을 요청한다." },
  },
});

answers.department.choice; // "billing"
answers.refund.probability; // 0.99
```

AI SDK에서 `experimental_decide`는 실험 기능입니다. 질문 타입, 한도, 옵션은 [SDK Decisions 절](packages/ai-sdk/README.ko.md#decisions-openai-실험-기능)을 참고하세요.

### Grok, 비디오, 음성

`grok/*` 텍스트 모델, Grok 이미지와 비디오, Grok·OpenAI 음성 인식과 합성, GPT-Live 대화는 `qgrid.image()`, `qgrid.video()`, `qgrid.transcription()`, `qgrid.speech()`, `qgrid.realtime()`과 해당 AI SDK 함수로 사용합니다. SDK README의 [Grok 사용](packages/ai-sdk/README.ko.md#grok-사용)을 참고하세요.

---

## CLI

```bash
npm i -g @cartanova/qgrid-cli

qgrid --db postgres://user:password@host:port/dbname
qgrid --db postgres://... -p 3000  # 포트 지정
```

CLI 설치 시 코딩 에이전트용 qgrid skill이 자동 동기화됩니다 — global 설치는 `~/.codex/skills/qgrid`, `~/.claude/skills/qgrid`, 프로젝트 설치는 `.agents/skills`, `.claude/skills`. 자세한 내용은 [`@cartanova/qgrid-cli` README](./packages/cli/README.ko.md)를 참조하세요.

환경변수로 DB 설정 가능:

```bash
export QGRID_DB_HOST=dev.example.com
export QGRID_DB_PORT=5432
export QGRID_DB_USER=postgres
export QGRID_DB_PASSWORD=postgres
export QGRID_DB_NAME=qgrid
qgrid
```

CLI는 공개 설정인 `QGRID_DB_*`를 Sonamu 내부의 `SONAMU_DB_*`로 변환합니다.
`packages/api`를 CLI 없이 직접 실행하는 소스 배포만 `SONAMU_DB_*`를 사용합니다.
dev0 같은 원격 비프로덕션 환경은 `NODE_ENV=staging`, 프로덕션은
`NODE_ENV=production`을 사용합니다. 이 프로필은 DB를 새로 만들지 않으며,
접속할 DB는 `QGRID_DB_NAME`이 명시적으로 결정합니다.

---

## 팀 사용 (공유 DB)

팀원들이 같은 PostgreSQL을 바라보면 토큰 풀을 공유합니다:

```bash
# 각 팀원 로컬에서
qgrid --db postgres://user:pw@dev.example.com:5432/qgrid

# 각 팀원 프로젝트에서
QGRID_URL=http://localhost:44900
QGRID_PROJECT_NAME=my-service   # request log 프로젝트 라벨
```

대시보드에서 전체 팀의 request log를 프로젝트별로 필터링하여 확인할 수 있습니다. 트래픽이 늘어도 워크로드를 구분할 수 있도록 각 프로젝트에 `QGRID_PROJECT_NAME`을 설정하세요.

서버와 AI SDK 2.10.0부터 `generateText` 결과의 `result.finalStep.providerMetadata?.qgrid?.requestLogId`로 요청 로그 ID를 확인할 수 있습니다. `streamText`는 스트림 소비 후 `(await result.finalStep).providerMetadata?.qgrid?.requestLogId`로 읽습니다. 직접 API 호출에서는 query 응답과 스트림 `done` 이벤트의 최상위 `requestLogId`를 사용합니다. 로깅을 끈 요청은 이 필드를 생략합니다.

---

## 지원 모델

| Provider | 모델 |
|---|---|
| OpenAI | `openai/gpt-6.3-astra`, `openai/gpt-6.2-astra`, `openai/gpt-6.2-sol`, `openai/gpt-6-astra`, `openai/gpt-6.1-sol`, `openai/gpt-6.1-terra`, `openai/gpt-6-sol`, `openai/gpt-6-luna`, `openai/gpt-5.6-sol`, `openai/gpt-5.6-terra`, `openai/gpt-5.6-luna` |
| Anthropic | `anthropic/claude-fable-5-2`, `anthropic/claude-fable-5-1`, `anthropic/claude-fable-5`, `anthropic/claude-opus-5-6`, `anthropic/claude-opus-5-5`, `anthropic/claude-opus-5`, `anthropic/claude-sonnet-5-6`, `anthropic/claude-sonnet-5-5`, `anthropic/claude-sonnet-5`, `anthropic/claude-haiku-5-5`, `anthropic/claude-opus-4-8`, `anthropic/claude-opus-4-7`, `anthropic/claude-opus-4-6`, `anthropic/claude-opus-4-5`, `anthropic/claude-sonnet-4-6`, `anthropic/claude-haiku-4-5` |
| Grok | `grok/grok-4.7`, `grok/grok-4.7-build-fast`, `grok/grok-4.6`, `grok/grok-4.5` (그 밖의 `grok/<id>`는 그대로 전달) |
| Antigravity | `antigravity/gemini-helium`, `antigravity/gemini-4-hydrogen`, `antigravity/gemini-4-neon`, `antigravity/gemini-4-carbon` (서버에 로그인된 `agy` CLI를 계정마다 상주 ACP 프로세스로 실행하며, 여러 계정을 weight로 라우팅. Helium과 Hydrogen은 전 플랜에서, Neon과 Carbon은 Antigravity Pro 이상 플랜 전용이라 그 모델이 없는 계정은 400으로 응답. Enterprise 전용 모델은 나열하지 않음) |

> 표는 서버가 실제로 서비스하는 텍스트 모델입니다. SDK 3.3.0에서 구독 경로가 더 이상 제공하지 않는 퇴역 id(`openai/gpt-5.5`, `openai/gpt-5.4`, `openai/gpt-5.4-mini`, `openai/gpt-5.3-codex`, `openai/gpt-5.3-codex-spark`, `openai/gpt-5.2`, `anthropic/claude-sonnet-4-5`, `anthropic/claude-sonnet-4`, `anthropic/claude-opus-4-1`, `anthropic/claude-opus-4`, `anthropic/claude-sonnet-4-7`)를 타입에서 뺐습니다.

다른 모델 종류는 전용 factory를 씁니다:

| 용도 | Factory | 모델 |
|---|---|---|
| 이미지 | `qgrid.image()` | `openai/gpt-image-2`, `grok/grok-imagine-image`, `grok/grok-imagine-image-2.0`, `antigravity/nano-banana` |
| 비디오 | `qgrid.video()` | `grok/grok-imagine-video`, `grok/grok-imagine-video-1.5`, `grok/grok-imagine-video-1.5-lite` |
| 음성 인식 | `qgrid.transcription()` | `grok/grok-voice-transcribe-2.0`, `openai/gpt-transcribe`(권장), 그 밖의 OpenAI id는 SDK README 참고 |
| 음성 합성 | `qgrid.speech()` | `grok/grok-tts`, `openai/gpt-realtime-2.1-mini`, `openai/gpt-realtime-2.1` |
| 실시간 음성 대화 | `qgrid.realtime()` | `openai/gpt-live-1` |
| Decisions | `qgrid.decision()` | `openai/gpt-6-luna` |
| 스트리밍 음성 인식 | WebSocket `/api/qgrid/transcribeStream` (SDK factory는 아직 없음) | `openai/gpt-live-transcribe`(기본값) |

> 스트리밍 음성 인식은 스트림 전체 동안 OpenAI realtime 전사 세션 하나를 유지합니다. 메시지는 Sonamu envelope `{"event": ..., "data": ...}`입니다. `start`(`sampleRate` 16000 또는 24000, 선택 `model`, `language`, `prompt`, `tokenName`, `projectName`, `logger`)를 보낸 뒤 `audio` 프레임(`{pcm}`: base64 mono PCM16, 약 100 ms씩)을 보내고, 구간을 끝내려면 `commit`, 끝내려면 `stop`을 보냅니다. 서버는 `ready`, `delta`(말하는 중인 구간에 덧붙는 글자), `segment`(끝난 구간, 스트림 오디오 기준 `startMs`/`endMs`), `error`(`fatal`이면 스트림 종료), `done`을 보냅니다. 1.5초 이상 말한 뒤 0.6초 쉬거나, 어떤 말이든 2초 쉬거나, 20초가 되면 구간을 끝내고, 1초 동안 무음만 있는 오디오는 버립니다. `startMs`는 말이 시작된 시점이고 구간 id는 순서 외 의미가 없습니다. 같은 토큰으로 스트림 두 개를 동시에 돌릴 수 있었습니다(2026-11-18). `gpt-live-transcribe`는 말을 시작하고 약 1.3초 뒤 첫 글자를 보내며, 한 번의 측정(2026-11-18)에서 `prompt` 표기를 반영하지 않았으므로 최종 기록은 녹음 파일을 `qgrid.transcription("openai/gpt-transcribe")`로 전사하세요. 스트림 하나가 요청 로그 한 줄로 남고, 2시간이 지나면 끝납니다.

> `claude-fable-5-2`, `claude-fable-5-1`, `claude-fable-5`, `claude-opus-5-6`, `claude-opus-5-5`, `claude-opus-5`, `claude-sonnet-5-6`, `claude-sonnet-5-5`, `claude-sonnet-5`, `claude-haiku-5-5`, `claude-sonnet-4-6`, `claude-opus-4-6`, `claude-opus-4-8`은 자동으로 1M 토큰 컨텍스트로 실행됩니다. thinking을 생략하면 Fable 5.2/5.1/5, Opus 5.6/5.5/5, Sonnet 5.6/5.5, Haiku 5.5의 기본 adaptive thinking을 유지하며 `effort`로 깊이를 조절합니다. `providerOptions.qgrid.thinking: false`는 effort를 무시하고 지원 모델에서 답변 전 thinking을 끕니다. 불가·미검증 모델은 오류를 반환하며 서버와 SDK를 함께 업데이트해야 합니다. Haiku 5.5와 Sonnet 5.5의 off는 Claude Code 2.1.295 이상이 필요하며 Sonnet은 도구 사이 thinking이 남을 수 있습니다. Opus 5.6과 Sonnet 5.6은 thinking이 항상 켜져 있어 `thinking: false`를 거부합니다. 200K 토큰을 넘는 요청에는 Claude Code 2.1.354 이상을 권장합니다. [지원 모델과 실행 경로 제한](packages/ai-sdk/README.ko.md#provider-options)을 참고하세요. Fable 5.2(2026-11-09 출시)는 1M tokens당 $8/$40이고 cache read는 $0.20(0.025x)입니다. Fable 5.1은 Fable 5와 같은 1M tokens당 $10/$50 단가지만 cache read는 $1 대신 $0.25로 과금됩니다. Opus 5.6과 Sonnet 5.6(2026-12-21 출시)의 단가는 각각 Opus 5.5, Sonnet 5.5와 같습니다. Opus 5.5(2026-09-22 출시)는 1M tokens당 $4/$20이며 cache read는 $0.20(0.05x)입니다. Opus 5는 $5/$25 그대로입니다. Sonnet 5.5(2026-09-28 출시)는 Sonnet 5와 같은 $2/$10이며 cache read는 2026-10-07에 절반으로 인하돼 $0.10(0.05x)입니다. Haiku 5.5(2026-10-07 출시)는 프롬프트 길이별 단가로, 100K 토큰 이하 프롬프트는 1M tokens당 $0.10/$0.50에 cache read $0.01이고, 100K를 넘으면 요청 전체에 5배 단가($0.50/$2.50, cache read $0.05)가 적용됩니다.

### GPT-6 사양

| 모델 | Context (Codex 카탈로그) | 최대 출력 (공개 API) | 1M tokens당 input / cached input / cache write / output |
|---|---:|---:|---:|
| `openai/gpt-6.3-astra` | 272K | 128K | $8 / $0.40 / $10 / $40 |
| `openai/gpt-6.2-astra` | 272K | 128K | $8 / $0.40 / $10 / $40 |
| `openai/gpt-6.2-sol` | 500K | 128K | $2 / $0.10 / $2.50 / $10 |
| `openai/gpt-6-astra` | 272K | 128K | $10 / $1 / $12.50 / $50 |
| `openai/gpt-6.1-sol` | 500K | 128K | $2 / $0.10 / $2.50 / $10 |
| `openai/gpt-6.1-terra` | 500K | 128K | $1 / $0.05 / $1.25 / $5 |
| `openai/gpt-6-sol` | 272K | 128K | $2 / $0.20 / $2.50 / $10 |
| `openai/gpt-6-luna` | 272K | 128K | $0.10 / $0.01 / $0.125 / $0.50 |

2026-09-23에 조회한 Codex 카탈로그는 Astra, Sol, Luna 모두 272K context window를 제공합니다. Astra와 Sol은 `ultra`까지, Luna는 `max`까지 reasoning effort를 지원합니다. 백엔드 기본값은 세 모델 모두 `medium`이며, qgrid SDK의 기본값은 기존대로 `low`이니 다른 깊이가 필요하면 effort를 명시하세요. [Astra](https://developers.openai.com/api/docs/models/gpt-6-astra), [Sol](https://developers.openai.com/api/docs/models/gpt-6-sol), [Luna](https://developers.openai.com/api/docs/models/gpt-6-luna)의 공개 API 문서는 별도로 1.05M context, 최대 입력 922K, 최대 출력 128K와 `max`까지의 effort를 명시하며 `ultra`는 포함하지 않습니다. 이 공개 API 한도를 구독 경로의 한도로 간주하지 않습니다. Qgrid 비용 추정에는 [표준 API 단가](https://developers.openai.com/api/docs/pricing)를 사용합니다. Cache write는 uncached input 단가의 1.25x이며, 입력이 272K tokens를 넘으면 요청 전체에 input/cache 2x, output 1.5x 단가가 적용됩니다. GPT-6 Sol과 Luna(2026-09-22 출시)는 GPT-5.6 Sol/Luna의 절반 단가이며, 기존 모델 단가는 2026-09-23에 재확인했고 변동이 없습니다. [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol)(2026-09-29 출시)은 GPT-6 Sol과 단가가 같고 cached input만 $0.10입니다. 2026-09-30에 조회한 Codex 카탈로그는 272K context window, `ultra`까지의 effort, 백엔드 기본값 `low`를 명시하며, 같은 날 qgrid 요청 형태로 라이브 생성에 성공했습니다. [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra)(2026-10-26 출시)는 GPT-6.1 Sol의 정확히 절반 단가($1 / $0.05 / $1.25 / $5)이며 272K 할증 배율은 같습니다. 2026-10-27에 조회한 Codex 카탈로그는 500K context window, `ultra`까지의 effort, 백엔드 기본값 `low`를 명시하며, 같은 날 qgrid 경로로 라이브 생성, structured output, thinking off에 성공했습니다. 같은 카탈로그에서 GPT-6.1 Sol의 context window도 500K로 바뀌었습니다. `openai/gpt-5.5`는 Codex/ChatGPT 경로에서 은퇴(2026-10-14로 예고됐고, 2026-11-13 실요청이 ChatGPT 계정에서 거부됨)했고 qgrid 서비스 목록에 없습니다. `openai/gpt-6.1-sol` 또는 `openai/gpt-6-luna`를 쓰세요.

[GPT-6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra)와 [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol)은 2026-11-17에 출시됐습니다. Astra는 GPT-6 Astra보다 input, output, cache write 단가가 20% 낮고 cached input은 $0.40입니다. Sol은 GPT-6.1 Sol과 단가가 같습니다. 두 모델 모두 272K 할증 배율과 Fast 2x 단가가 같습니다. 2026-11-18에 조회한 Codex 카탈로그는 Astra 272K, Sol 500K context window와 `ultra`까지의 effort, 백엔드 기본값 `low`를 명시합니다. 같은 날 로컬 qgrid 서버로 두 모델의 `low`, `ultra`, structured output 생성에 성공했습니다. thinking off는 두 모델 모두 미확인이며, 공개 모델 문서는 API가 effort `none`을 거부한다고 명시합니다.

[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)는 Standard, long-context, Fast 2x 단가가 GPT-6.2 Astra와 같고 Ultrafast는 없습니다. 2026-12-12에 client 0.177.3으로 조회한 Codex 카탈로그는 272K context window, `ultra`까지의 effort와 `persistent` 모드, 백엔드 기본값 `medium`을 명시합니다. 같은 날 client 0.176.0으로 조회한 카탈로그에는 이 모델이 없었습니다. qgrid는 `ultra`까지의 effort를 받고 `persistent`는 지원하지 않습니다. `persistent`는 effort 단계가 아니라 effort 없이 `reasoning.experimental.persistent`와 hosted `clock` tool을 보내는 24시간 deadline 모드입니다. 공개 모델 문서는 1.05M context, 최대 입력 922K, 최대 출력 128K, text·image·audio 입력을 명시하지만 qgrid는 text와 image 입력만 전달합니다. 2026-12-12에 로컬 qgrid 서버에서 qgrid가 고정해 보내는 `codex_cli_rs/0.147.0` 헤더 그대로 `low`, `ultra`, structured output, SDK 스트리밍 생성에 성공했습니다. thinking off는 확인하지 않았습니다.

### GPT-5.6 사양

| 모델 | Context (Codex 카탈로그) | 최대 출력 (공개 API) | 1M tokens당 input / cached input / cache write / output |
|---|---:|---:|---:|
| `openai/gpt-5.6-sol` | 272K | 128K | $5 / $0.50 / $6.25 / $30 |
| `openai/gpt-5.6-terra` | 272K | 128K | $2 / $0.20 / $2.50 / $12 |
| `openai/gpt-5.6-luna` | 272K | 128K | $0.20 / $0.02 / $0.25 / $1.20 |

2026-09-07에 조회한 Codex 카탈로그는 세 모델 모두 272K context window를 제공합니다. Sol과 Terra는 `ultra`까지, Luna는 `max`까지 reasoning effort를 지원합니다. 백엔드 기본값은 Sol이 `low`, Terra와 Luna가 `medium`이며, qgrid SDK의 기본값은 세 모델 모두 `low`입니다. [Sol](https://developers.openai.com/api/docs/models/gpt-5.6-sol), [Terra](https://developers.openai.com/api/docs/models/gpt-5.6-terra), [Luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna)의 공개 API 문서는 별도로 1.05M context, 최대 입력 922K, 최대 출력 128K를 명시합니다. 이 공개 API 한도를 구독 경로의 한도로 간주하지 않습니다.

Qgrid 비용 추정에는 [표준 API 단가](https://developers.openai.com/api/docs/pricing)를 사용합니다. Sol의 프로모션 가격($4 / $0.40 / $5 / $20)은 2026-11-30에 끝났고, 표는 2026-12-12에 가격표에 게시된 단가입니다. 입력이 272K tokens를 넘으면 요청 전체에 input/cache 2x, output 1.5x 단가가 적용됩니다. Cache write는 uncached input 단가의 1.25x입니다.

---

## 환경변수

| 변수 | 설명 | 기본값 |
|---|---|---|
| `QGRID_URL` | qgrid 서버 주소 (SDK) | `http://localhost:44900` |
| `QGRID_PROJECT_NAME` | request log 프로젝트 이름 (SDK/logger). 대시보드 프로젝트별 필터링에 사용 | (없음) |
| `HOST` | 서버 listen 호스트. loopback이 아닌 값은 대시보드와 관리 API를 외부에 노출 | `localhost` |
| `NODE_ENV` | Sonamu 실행 프로필: `development`, `test`, `staging`, `production`. 원격 비프로덕션 API 배포에는 `staging` 사용 | API 직접 실행 시 `development`, CLI는 `production` |
| `QGRID_DB_HOST` | PostgreSQL 호스트 (CLI) | `localhost` |
| `QGRID_DB_PORT` | PostgreSQL 포트 (CLI) | `5432` |
| `QGRID_DB_USER` | PostgreSQL 사용자 (CLI) | `postgres` |
| `QGRID_DB_PASSWORD` | PostgreSQL 비밀번호 (CLI) | `postgres` |
| `QGRID_DB_NAME` | 데이터베이스 이름 (CLI) | `qgrid` |
| `QGRID_OPENAI_TRANSPORT` | OpenAI Responses transport: `websocket` 또는 `https` | `websocket` |
| `QGRID_GROK_MAX_INFLIGHT_PER_TOKEN` | Grok 토큰당 동시 요청 수 상한. 미설정 시 제한 없음 | — |
| `QGRID_ANTIGRAVITY_HOME_DIR` | 계정별 Antigravity `HOME` 슬롯 기본 디렉터리. 미설정 시 호스트 로그인 `antigravity/local`만 사용 | (없음) |
| `QGRID_ALIGNER_MODEL` | 음성 정렬기 모델 경로 (CLI README 참고) | `~/.cache/qgrid/models/mms-300m-fa-int8.onnx` |
| `SLACK_BOT_TOKEN` | 토큰 만료 알림용 Slack bot token. 미설정 시 알림 비활성 | — |
| `SLACK_CHANNEL_ID` | 알림을 받을 Slack 채널 | — |
| `SLACK_EXPIRY_REMINDER_INTERVAL_MINUTES` | 세션 만료 알림을 다시 보내는 주기(분). 미설정·0이면 끔 | — |
| `SLACK_USER_MAP` | `토큰명:SlackUserId` 목록. 매핑된 토큰은 멘션으로 알림 | — |

> qgrid는 대시보드 API에 별도 인증을 두지 않습니다. 신뢰할 수 있는 네트워크나 reverse proxy 뒤가 아니라면 `HOST`를 loopback으로 유지하세요. 공개 바인드는 Monit 탭의 서버 로그 피드를 포함한 모든 관리 엔드포인트를 노출합니다.
>
> `packages/api`를 직접 실행할 때는 같은 값을 Sonamu 네이티브 환경변수인 `SONAMU_DB_*`로 설정합니다.

---

## 패키지 구조

```
packages/
├── ai-sdk/  ← @cartanova/qgrid-ai-sdk (AI SDK 7 provider + logger)
├── api/     ← Sonamu 서버 (QgridDispatcher, Request Log, OAuth)
├── web/     ← 대시보드 React 앱 (TanStack Router + Query)
└── cli/     ← @cartanova/qgrid-cli (서버 번들 포함)
```

---

## 사전 요구사항

- Node.js >= 22
- PostgreSQL
- Docker (로컬 PostgreSQL을 컨테이너로 실행할 경우)
- [Claude Code](https://www.anthropic.com/claude-code) (Anthropic 모델 사용 시)
- [Antigravity CLI (`agy`)](https://antigravity.google/docs/cli) (Antigravity 모델 사용 시)

---

## 주의사항

- **OpenAI 모델**: private Codex Responses backend를 직접 사용합니다. 이 경로는 `temperature`, `maxOutputTokens` 등 sampling 파라미터를 지원하지 않습니다.
- **Anthropic 모델**: Claude Code 기반. OAuth 로그인 필요. tool calling과 object structured output을 지원하지만, 요청마다 fresh process로 실행되므로 OpenAI 방식의 `sessionKey` cache affinity는 적용되지 않습니다.
- **Grok 모델**: xAI 구독 기반. 옵션은 `providerOptions.xai` 아래에서 `@ai-sdk/xai` 이름을 따르고, 토큰 이름에는 `grok/` 접두사가 붙습니다.
- **Antigravity 모델**: `agy acp` 상주 프로세스 기반. 텍스트 입력만 받으며 `thinking: false`, 이미지 생성, 웹 검색은 거부합니다.
- **Anthropic·Antigravity structured output**: OpenAI(constrained decoding)와 달리 Anthropic과 Antigravity 경로에는 디코딩 강제 메커니즘이 없습니다. qgrid는 호출자의 원본 schema(도구가 있으면 tool envelope 계약 포함)를 시스템 프롬프트 말미에 텍스트로 주입해 평문 모드로 실행하고 응답에서 코드 펜스만 제거합니다. 응답은 서버가 검증한 JSON이 아니라 schema 안내를 따른 JSON 텍스트이므로 **호출자의 zod로 검증해야 합니다(AI SDK의 `Output.object`가 이를 자동 수행)**. 계약에 맞지 않는 출력은 숨은 재시도 없이 호출자 쪽 검증 실패로 그대로 드러납니다.
- **위치 기반 tuple (OpenAI)**: OpenAI는 지원되는 positive schema 위치에서 tuple의 위치별 제약을 정규화해 강제합니다. negative, conditional 등 안전하게 정규화할 수 없는 위치의 tuple은 의미가 바뀌는 변환 대신 HTTP 400으로 거부합니다. definition은 전역 정규화되므로 해당 위치에서 참조하는 경우도 같은 이유로 거부합니다. tuple node는 `type: "array"`를 명시하며 nullable tuple은 `anyOf`로 표현합니다. Anthropic과 Antigravity 경로는 schema를 재작성하지 않고 프롬프트 텍스트로 전달하므로 이 제한이 적용되지 않습니다.
- **Schema reference (OpenAI)**: structured schema에서는 문서 root 또는 `$defs`/`definitions` entry root만 연속으로 가리키는 로컬 root-relative JSON Pointer `$ref`를 허용합니다. property, tuple 내부, conditional, literal 값을 가리키는 ref는 정규화 중 target이 이동하거나 다시 작성될 수 있어 HTTP 400으로 거부합니다. resource ID, anchor, 외부 ref, dynamic ref, recursive ref도 허용하지 않습니다. Anthropic과 Antigravity 경로는 schema를 원문 그대로 전달하므로 모델이 읽을 수 있는 `$ref` 형태를 허용합니다.
- **Schema budget**: output/tool schema serialization, tool 이름, 설명, JSON escaping, composition framing은 합산 UTF-8 512 KiB 한도를 공유합니다.
- **쿼터 관리**: 구독 rate limit (5시간/7일 rolling window) 적용. 토큰별 quota threshold(기본 80%) 초과 시 라우팅에서 자동 제외되며, 대시보드에서 수동 비활성화도 가능합니다.
