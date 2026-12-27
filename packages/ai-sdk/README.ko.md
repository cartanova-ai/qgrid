# @cartanova/qgrid-ai-sdk

[English](./README.md) · **한국어**

[qgrid](https://github.com/cartanova-ai/Qgrid)용 AI SDK 7 custom provider입니다. AI SDK 7이 받는 `LanguageModelV3` / `ImageModelV3` 명세를 구현합니다.

**기존 AI SDK 코드 변경 없이, `model` 한 줄만 바꾸면 토큰 N개에 걸친 구독 토큰 풀링 + request log 대시보드를 사용할 수 있습니다.**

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

이미 다른 provider(google, openai 등)를 직접 사용하고 있다면, **logger 옵션 한 줄**만 추가하면 에이전트의 매 step(generate, tool-call, reasoning)을 qgrid 대시보드에서 확인할 수 있습니다.

```diff
 const { text } = await generateText({
   model: google("gemini-3-flash"),
   prompt: "복잡한 질문",
+  telemetry: createQgridLogger({ serverUrl: "http://localhost:44900" }),
 });
```

## 설치

```bash
pnpm add @cartanova/qgrid-ai-sdk
```

Peer dependencies: `ai@^7.0.148`, `@ai-sdk/provider@^4.0.31`

## 빠른 시작

```typescript
import { generateText } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";

const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  prompt: "서울 날씨 알려줘",
});
```

qgrid 서버(`http://localhost:44900`)가 실행 중이어야 합니다.

OpenAI 서버 경로는 private ChatGPT Codex Responses backend를 HTTPS/SSE로 직접 호출합니다. 이 backend는 문서화되지 않아 예고 없이 변경될 수 있으며, qgrid의 mock protocol test는 live provider 검증이 아닙니다.

## 사용법
>
> 들어가기전에: 모든 클라이언트 사용법은 [AI-SDK](https://ai-sdk.dev/docs/ai-sdk-core)와 동일합니다.

### 텍스트 생성

```typescript
import { generateText } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";

const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  instructions: "당신은 학술 논문 요약가입니다.",
  prompt: paperText,
});
```

### 구조화 응답 (Structured Output)
>
> [AI-SDK structured output guide를 참조하세요](https://ai-sdk.dev/docs/ai-sdk-core/generating-structured-data)

```typescript
import { generateText, Output } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";
import { z } from "zod";

const { output } = await generateText({
  model: qgrid("openai/gpt-5.6-terra"),
  instructions: "논문 메타데이터를 추출해주세요.",
  prompt: paperText,
  output: Output.object({
    schema: z.object({
      title: z.string(),
      authors: z.array(z.string()),
      keyFindings: z.array(z.string()),
    }),
  }),
});

console.log(output.title, output.authors);
```

top-level이 `object`인 schema는 서버 structured output으로 전달되어 강제됩니다.
top-level이 `object`가 아니면 (예: array) AI SDK 클라이언트 파싱으로 fallback되며 경고 로그가 출력됩니다.

> **Anthropic·Antigravity 모델 주의:** schema 강제 방식은 provider마다 다릅니다. OpenAI/codex는
> 디코딩 단계에서 schema를 강제(constrained decoding)하므로 형식 위반이 드뭅니다. 반면 Anthropic과
> Antigravity 경로에는 디코딩 강제 메커니즘이 없어 qgrid가 호출자의 원본 schema를 시스템 프롬프트
> 말미에 안내 텍스트로 붙이고 평문 모드로 생성한 뒤 코드 펜스만 제거합니다. 응답은 **서버가 검증한
> JSON이 아니라 schema 안내를 따른 JSON 텍스트**이며, 검증은 이 SDK가 호출자의 zod schema로
> 수행합니다(`Output.object`가 자동 처리). 계약에 어긋난 응답은 숨은 서버 재시도 없이 호출자 쪽
> 검증 오류로 드러납니다. 이 SDK 없이 raw HTTP API를 직접 호출하는 경우 응답 검증을 호출자가 직접
> 수행해야 합니다.

### 스트리밍

```typescript
import { streamText } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";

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
import { generateText, isStepCount, tool } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";
import { z } from "zod";

const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  prompt: "서울 날씨 알려줘",
  tools: {
    getWeather: tool({
      description: "도시의 현재 날씨 조회",
      inputSchema: z.object({ city: z.string() }),
      execute: async ({ city }) => {
        return { temperature: 22, condition: "맑음" };
      },
    }),
  },
  stopWhen: isStepCount(3),
});
```

`openai/` 모델에는 tool을 네이티브 function으로 넘깁니다. 다른 provider의 tool-call은
qgrid 서버의 structured output emulation으로 동작합니다.
AI SDK가 tool 실행을 관리하고, qgrid는 각 턴의 LLM 호출만 담당합니다.
실행 가능한 tool을 쓸 때는 제한이 있는 `stopWhen`을 지정해야 AI SDK가
tool-call 턴 뒤에도 계속 진행해 모델의 최종 응답을 받습니다.

`tools`와 `Output.object`를 함께 사용할 수도 있습니다.

```typescript
import { generateText, Output, isStepCount, tool } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";
import { z } from "zod";

const { output } = await generateText({
  model: qgrid("openai/gpt-5.6-terra"),
  prompt: "서울 날씨를 조회해서 예보를 반환해줘.",
  tools: {
    getWeather: tool({
      description: "도시의 현재 날씨 조회",
      inputSchema: z.object({ city: z.string() }),
      execute: async ({ city }) => ({ city, temperature: 22 }),
    }),
  },
  stopWhen: isStepCount(3),
  output: Output.object({
    schema: z.object({
      city: z.string(),
      summary: z.string(),
    }),
  }),
});
```

tool-call 턴은 AI SDK tool call로 유지되고, 마지막 `answer`는 사용자 schema로 강제된 뒤
`output`으로 반환됩니다. 제한이 있는 `stopWhen`을 지정하지 않으면 AI SDK가
기본 첫 번째 step에서 멈춰 최종 structured output을 만들 수 없습니다. qgrid server
2.5.4와 `@cartanova/qgrid-ai-sdk` 2.5.4가 모두 필요합니다.

AI SDK의 `toolChoice`는 모든 언어 모델에서 지원합니다. `required`와
`{ type: "tool", toolName }`에는 업데이트한 qgrid 서버가 필요하며, 이전 서버는
이를 무시합니다. `anthropic/`과 `antigravity/` 모델에는 `required`를 프롬프트
텍스트로 전달하므로, tool call 없이 온 응답은 텍스트로 반환하지 않고 요청을
실패시킵니다.

### Provider Options

qgrid 전용 옵션은 전부 `providerOptions.qgrid` 네임스페이스로 전달합니다. (`providerOptions.openai`가 아닙니다)
AI SDK는 바깥 `providerOptions`를 범용 JSON record로 타입 선언하므로 qgrid 옵션을 자동 추론하지 못합니다.
따라서 공개 타입 `QgridProviderOptions`를 중첩된 `qgrid` 값에 `satisfies`로 적용하세요. literal 추론을
유지하면서 qgrid 옵션의 오타와 잘못된 값을 컴파일 타임에 잡을 수 있습니다.

```typescript
import { generateText } from "ai";
import { qgrid, type QgridProviderOptions } from "@cartanova/qgrid-ai-sdk";

const { text } = await generateText({
  model: qgrid("openai/gpt-5.6-terra"),
  prompt: "복잡한 문제를 분석해줘",
  providerOptions: {
    qgrid: {
      effort: "high",
      reasoningSummary: "concise",
      verbosity: "medium",
    } satisfies QgridProviderOptions,
  },
});
```

| 옵션 | 값 | 적용 범위 | 설명 |
| --- | --- | --- | --- |
| `tokenName` | provider prefix를 포함한 토큰 이름 | 공통 | `anthropic/yds`처럼 활성 토큰 하나를 엄격히 지정. prefix는 model provider와 같아야 하며 빈 값·누락·inactive·quota 초과 시 다른 토큰으로 fallback하지 않음 |
| `logger` | `boolean` | 공통 | qgrid request log 저장 여부. 기본값은 `true`. `false`로 설정해도 client tool 실행과 multi-step 연결은 계속 동작 |
| `sessionKey` | `string` | OpenAI, Grok (Grok은 `providerOptions.xai.promptCacheKey`도 받음), Antigravity. Anthropic은 미적용 | 전체 history 재전송 시 불투명 prompt-cache affinity를 파생하는 멀티턴 대화 식별자 ([아래](#멀티턴-prompt-cache-sessionkey) 참조) |
| `thinking` | `boolean` | 공통 | 생략하면 기존 모델별 동작 유지. `true`는 effort로 깊이를 조절하고, `false`는 요청 effort와 config `defaultEffort`를 무시. 모델·실행 경로 미지원 시 오류 |
| `effort` | OpenAI: `"low"` \| `"medium"` \| `"high"` \| `"xhigh"` \| `"max"` \| `"ultra"` | OpenAI 전용 (`QgridOpenAIProviderOptions`) | ChatGPT 구독 Codex 경로의 reasoning 깊이. GPT-6/6.2/6.3 Astra, GPT-6/6.1/6.2 Sol, GPT-6.1 Terra, GPT-5.6 Sol/Terra는 `"ultra"`까지 지원하되 qgrid는 `"ultra"`를 백엔드에 `"max"`로 보내며(Codex의 ultra는 qgrid가 실행하지 않는 하위 에이전트 위임을 포함), GPT-6 Luna와 GPT-5.6 Luna는 `"max"`까지 지원하며, 모델이 지원하지 않는 값은 서버가 조용히 무시하고 백엔드 기본값을 적용. `"none"`/`"minimal"`은 공개 effort 값이 아니며 thinking 비활성화에는 `thinking: false`를 사용. GPT-6.3 Astra의 Codex `persistent`는 effort가 아닌 24시간 deadline 모드라 지원하지 않음 |
| `effort` | Anthropic: `"low"` \| `"medium"` \| `"high"` \| `"xhigh"` \| `"max"` | Anthropic 전용 (`QgridAnthropicProviderOptions`) | Claude Code `--effort` 허용값. 집합 밖의 값은 서버가 조용히 무시하고 qgrid 기본(`"low"`)을 적용. 모델별 상한(예: Sonnet 4.6은 `"xhigh"` 없음)은 Claude Code가 처리 |
| `verbosity` | `"low"` \| `"medium"` \| `"high"` | OpenAI 전용 | 응답 텍스트의 상세도 |
| `reasoningSummary` | `"auto"` \| `"concise"` \| `"detailed"` \| `"none"` | OpenAI 전용 | 추론 요약 출력 방식 |
| `serviceTier` | `string` | OpenAI 전용 | OpenAI/codex service tier |
| `timeoutMs` | 양의 정수, 최대 `1_800_000` | Anthropic, Antigravity | 서버의 CLI 프로세스(Claude Code 또는 agy) 제한시간(ms). SDK의 non-stream HTTP 제한은 이 값보다 60초 길게 설정. 기본값은 240초 |
| `fallbackModels` | `string[]` | deprecated | 호환용으로만 남긴 무시되는 필드. 사용하면 unsupported-option 경고를 반환하므로 호출부에서 제거하세요. Claude Code의 Fable refusal fallback과 무관 |

```typescript
await generateText({
  model: qgrid("anthropic/claude-fable-5"),
  prompt,
  providerOptions: {
    qgrid: { tokenName: "anthropic/yds" } satisfies QgridProviderOptions,
  },
});
```

`tokenName`은 `streamText`에서도 같은 방식으로 동작합니다.

```typescript
providerOptions: {
  qgrid: { thinking: false, effort: "high" } satisfies QgridProviderOptions,
}
```

`thinking: false`는 위의 `high`를 무시하며 generate·stream 및 도구 후속 요청에 적용됩니다. `true`도 쉬운 질문에서 thinking 토큰 발생을 보장하지는 않습니다. **서버와 SDK를 함께 업데이트하세요.** 구버전 서버는 새 필드를 무시할 수 있습니다. 비활성화 지원은 실제 모델과 Claude Code 실행 경로에 따라 다릅니다. Sonnet 5.5의 `between_tools` 모드는 답변 전 thinking만 끄며 도구 호출 사이 thinking 블록은 남을 수 있습니다. Haiku 5.5와 Sonnet 5.5의 off 요청은 Claude Code 2.1.295 이상이 필요합니다.

Thinking 비활성화 정책 스냅샷(2026-10-10, Claude Code 조사 기준 2.1.295):

| Provider | 현재 정책에서 off를 허용하는 모델 ID |
| --- | --- |
| OpenAI | `gpt-6.1-terra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` |
| Anthropic | `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-haiku-4-5`, `claude-sonnet-4-6`, `claude-sonnet-5`, `claude-opus-4-5`, `claude-opus-4-6`, `claude-opus-4-7`, `claude-opus-4-8`, `claude-opus-5` |

위 ID에 평소처럼 `openai/` 또는 `anthropic/` prefix를 붙입니다. 백엔드가 명시적으로 거부한 모델은 `gpt-6-astra`, `gpt-6.1-sol`, `claude-fable-5`, `claude-fable-5-1`, `claude-opus-5-5`, `claude-opus-5-6`, `claude-sonnet-5-6`입니다(마지막 둘은 2026-12-22 확인). Haiku 5.5와 Sonnet 5.5의 네이티브 전달은 Claude Code 2.1.295에서 검증했습니다. off 요청에서 서버는 CLI 버전을 확인하며 2.1.295 미만이거나 확인할 수 없으면 입력 오류를 반환합니다. 나머지 모델도 off 미확인으로 구분하며 모델 접근 실패를 thinking 강제의 근거로 보지 않습니다. 이 제한은 명시적 false에만 적용됩니다.

AI SDK 최상위 `timeout`은 전체 클라이언트 제한시간이며 custom provider 실행 전에
`AbortSignal`로 변환됩니다. 따라서 그 숫자 자체는 qgrid에 전달되지 않습니다. qgrid 서버의
Claude Code 프로세스 제한시간을 바꾸려면 `providerOptions.qgrid.timeoutMs`를 사용하세요.
Anthropic `generateText` 요청에는 전역 설정을 바꾸지 않는 요청별 Undici dispatcher가 붙고,
`headersTimeout`과 `bodyTimeout`은 `timeoutMs + 60_000`으로 설정됩니다. 예를 들어 서버 제한이
600초면 HTTP 전송 예산은 660초입니다. 이 여유 시간 덕분에 클라이언트 전송 계층보다 서버의
명시적 timeout 응답이 먼저 도착할 수 있습니다. 클라이언트 취소 또는 비스트리밍 HTTP 연결
종료도 서버의 provider 실행을 중단합니다.

### 멀티턴 prompt cache (sessionKey)

멀티턴 대화에서 `sessionKey`로 호출자의 도메인 ID(게임 세션 ID, 채팅방 ID 등)를 넘기면 SDK가 model 범위의 불투명 affinity key를 파생합니다. Qgrid는 이를 `prompt_cache_key`로 보내고 매 요청 전체 대화 history를 재전송합니다. Provider thread나 process session은 보관하지 않습니다.

```typescript
const { text } = await generateText({
  model: qgrid("openai/gpt-6-luna"),
  prompt: nextTurnPrompt,
  providerOptions: { qgrid: { sessionKey: "game-session-123" } },
});
```

- SDK 내부 affinity coordinate entry는 idle 10분 후 만료됩니다. 동일 affinity key 파생은 이 entry에 의존하지 않습니다.
- `anthropic/*` 모델에서는 무시됩니다. Claude Code는 자체 prefix-cache 동작을 사용합니다.
- `antigravity/*` 모델에서는 SDK가 직전 턴 좌표를 회송하고, 서버는 그 턴의 `agy` 세션을 남겨 두었다가
  다음 턴이 대화를 정확히 이어 가면 그 세션에 이어 Gemini 대화 캐시를 재사용합니다. 조금이라도 어긋나면
  새 세션에 전체 history를 재생합니다.

### Image Generation

이미지 생성과 참조 이미지 편집에는 표준 `generateImage`와 `qgrid.image()`를 사용합니다.
구독 토큰으로 Codex Images 엔드포인트를 직접 호출하므로 Astra/Luna 같은 채팅 모델을
선택하지 않습니다. 서버와 SDK를 이 인터페이스를 지원하는 버전으로 함께 업데이트하세요.

`openai/gpt-image-2`는 Codex 구독 경로의 요청 식별자이며 실제 이미지 모델 버전을 2.0으로
고정한다는 뜻은 아닙니다. OpenAI는 Codex에 Images 2.5를 제공한다고 발표했지만, 구독
엔드포인트에서 Flare/Sunburst 선택을 보장할 방법은 확인되지 않았습니다. 응답에 모델이
없을 때 메타데이터의 모델명도 요청 식별자를 사용하므로 실제 버전의 증거로 해석하지 마세요.

```typescript
import { generateImage } from "ai";
import { qgrid, type QgridImageProviderOptions } from "@cartanova/qgrid-ai-sdk";

const { image, usage, providerMetadata } = await generateImage({
  model: qgrid.image("openai/gpt-image-2", { projectName: "deti" }),
  prompt: "세로형 포스터를 만들어줘",
  providerOptions: {
    qgrid: { background: "opaque" } satisfies QgridImageProviderOptions,
  },
});

image.uint8Array; // 실제 반환된 PNG bytes
usage.inputTokens; // 이미지 모델 입력 토큰 (채팅 모델 usage가 아님)
providerMetadata.qgrid?.images[0]; // requestLogId, generation: 생성 조건과 세부 usage
```

프로젝트 전체에는 `QGRID_PROJECT_NAME=deti` 설정을 권장합니다. 모델 설정에는 기존과 같이
`serverUrl`과 `projectName`을 사용할 수 있습니다. `providerOptions.qgrid`에는 `quality`,
`background`, `outputFormat: "png"`, `tokenName`, `logger`를 중첩 없이 전달합니다.
표준 `size`는 provider options가 아닌 `generateImage` 최상위에 전달합니다.

참조 이미지 편집도 표준 입력으로 전달합니다. `images`의 각 항목에는 `Buffer`,
`Uint8Array`, base64 이미지 데이터 또는 HTTPS URL 문자열을 넣습니다. 참조가 있으면
`/images/edits`, 없으면 `/images/generations`를 호출합니다. 큰 참조 사진은 압축하거나
리사이즈해서 전달하세요. 과도하게 큰 인라인 이미지 입력은 전송 전에 거부합니다.

```typescript
const { image } = await generateImage({
  model: qgrid.image("openai/gpt-image-2"),
  prompt: { text: "이 캐릭터를 유지해서 포스터를 만들어줘", images: [referenceImageBytes] },
});
```

- PNG/JPEG/WebP 참조 이미지는 요청당 최대 5개이고, 출력은 PNG입니다. 마스크 편집과 JPEG/WebP 출력은 지원하지 않습니다.
- `n`은 AI SDK가 한 장씩 여러 호출로 나눕니다. 요청당 한 장 제한을 `maxImagesPerCall`로 우회할 수는 없습니다.
- `size`와 `quality`는 힌트이며 구독 백엔드가 자동 결정할 수 있습니다. 실제 조건은 메타데이터에서 확인하세요. `aspectRatio`와 `seed`는 적용되지 않으며 AI SDK 경고를 반환합니다. 원하는 비율은 프롬프트로 전달하세요.
- `usage`는 이미지 응답의 토큰 사용량입니다. 세부 입력 분류는 `providerMetadata.qgrid.images[]`에 보존합니다. 서버는 이 usage로 API 가격 기준 추정 비용을 기록하고, usage가 없으면 이미지당 가격 추정을 사용합니다. 별도 채팅 비용은 없습니다.
- `logger: false`는 요청 로그만 비활성화합니다. 취소는 표준 `abortSignal`을 사용합니다.

투명 출력은 `background: "transparent"`를 중첩 없이 전달하고 프롬프트에도 투명 배경을
명시하세요. 크로마키·배경색 지시는 제거하고, 저장 시 PNG 알파를 유지하세요. 불투명·완전
빈 이미지·손상된 PNG는 오류로 처리합니다. qgrid는 배경 제거 또는 리사이즈를 하지 않으며,
정확한 최종 크기는 소비 앱의 명시적인 crop/resize 정책으로 처리합니다.

`generateText`와 `streamText`는 이미지 생성 옵션이 없는 대화 모델 인터페이스입니다.
`openai/`·`anthropic/`·`grok/` 모델은 user 메시지와 도구 결과의 image part를 모델에 전달하므로 이미지 인식(image→text)이 됩니다.
`antigravity/` 모델과 assistant 메시지의 이미지는 버려지고 `result.warnings`에 `unsupported` 경고가
남습니다. PDF처럼 이미지가 아닌 user 메시지 파일도 전달하지 않으며 같은 종류의 경고가 남습니다.
이미지 생성·편집이 목적이면 `generateImage`의 참조 입력을 사용하세요. 대시보드 `qgrid_chat`은 내부 이미지
도구를 기본으로 등록합니다. 채팅 모델이 생성 여부를 판단하고 완결된 프롬프트를 작성하며,
편집 시 최근 대화 이미지 중 최대 5개를 선택합니다. 서버는 일반·투명 이미지 모두 구독
Images를 직접 호출하고 요청 로그에는 채팅과 이미지 usage의 추정 비용을 합산합니다.
텍스트만 응답할 수도 있습니다. 공개 SDK 도구 팩토리는 제공하지 않으며, 자동 채팅 이미지도
`generateImage`와 같이 PNG만 지원합니다.

### Antigravity 이미지 (`antigravity/nano-banana`)

`qgrid.image("antigravity/nano-banana")`는 qgrid에 등록된 Antigravity 계정에서 Antigravity CLI(`agy`)의
이미지 도구로 호출당 이미지 한 장을 생성하거나 편집합니다. `nano-banana`는 qgrid가 붙인 이름입니다.
agy는 이미지 모델을 고르거나 어떤 모델이 그렸는지 알려 주지 않으므로, 계정에 Antigravity가 제공하는
이미지 모델이 그대로 쓰입니다.

```typescript
import { generateImage } from "ai";
import { qgrid, type QgridAntigravityImageProviderOptions } from "@cartanova/qgrid-ai-sdk";

const { image } = await generateImage({
  model: qgrid.image("antigravity/nano-banana"),
  prompt: { text: "사과를 초록색으로 바꿔 줘", images: [appleBytes] },
  aspectRatio: "16:9",
  providerOptions: {
    qgrid: { tokenName: "antigravity/main" } satisfies QgridAntigravityImageProviderOptions,
  },
});
```

- `aspectRatio`는 `1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `9:16`, `16:9`만 받고, 다른 값은 요청 전에
  실패합니다. 크기는 agy가 정합니다(테스트에서 약 1K: 1:1은 1024×1024, 16:9는 1344×756). `size`와
  `seed`는 `unsupported` 경고를 내고 mask는 실패합니다. 색·글꼴은 프롬프트로 요청하세요.
- `providerOptions.qgrid.background: "transparent"`는 투명 PNG를 요청합니다. agy에는 이 설정이 없어서
  서버가 프롬프트에 한 줄을 덧붙이고, 받은 이미지가 실제로 투명한지 검사합니다. 투명하지 않아도 이미지는
  돌려주며, 경고와 함께 `providerMetadata.qgrid.images[].transparent`가 `false`가 됩니다. 투명한 유리는
  불투명하게 나오고 배경에 아주 옅은 알파가 남을 수 있으니, 여백을 자를 때는 `alpha > 0` 대신 임계값을
  쓰세요.
- 참조 이미지는 최대 5장이며 바이트나 data URL로 보냅니다. 서버가 agy 대신 URL을 받아 오지 않으므로
  URL은 실패합니다.
- `n`이 1보다 크면 이미지마다 요청을 하나씩 보냅니다.
- 계정의 Gemini 모델(Gemini 4 Hydrogen, low effort)이 도구를 부르며, 프롬프트를 바꾸지 말고 그대로
  넘기도록 지시받습니다. 그래도 바꿨다면 도구에 넘긴 프롬프트가
  `providerMetadata.qgrid.images[].revisedPrompt`에 담깁니다.
- `providerMetadata.qgrid.images[].costUsd`는 비교용 추정치입니다. 출력 해상도에 따른 Nano Banana 3
  Gemini API 단가(1K 이미지 $0.0336)와 구동 모델 토큰 비용을 더한 값이며, 요청 로그에는 둘을 나눠
  기록합니다.
- `providerOptions.qgrid`는 `background`, `tokenName`(`antigravity/<name>`), `logger`를 받습니다.
- Google 이미지 모델의 용량이 부족하면 몇 초 안에 HTTP 503으로 실패합니다. 계정 문제가 아니니 잠시 뒤
  다시 시도하세요.
- 요청 하나에 10~40초쯤 걸리고, 계정의 첫 이미지 요청은 agy가 뜨는 동안 더 걸립니다.

## Grok 사용

qgrid는 `grok/*` 모델을 qgrid 대시보드에 등록한 xAI 구독 토큰(요금제: Plus, Premium, Super, Ultra)(Grok 로그인)으로 라우팅합니다.
토큰 이름은 `grok/` prefix를 가집니다(예: `grok/main`). 모든 Grok 모델은 다른 모델과 같은 factory
설정을 받습니다: `serverUrl`(기본값 `QGRID_URL`), `projectName`(기본값 `QGRID_PROJECT_NAME`).
서버와 SDK를 함께 업데이트하세요.

| Factory | 모델 ID | AI SDK 함수 |
| --- | --- | --- |
| `qgrid(id)` | `grok/grok-4.7`(카탈로그 기본 모델), `grok/grok-4.7-build-fast`, `grok/grok-4.6`, `grok/grok-4.5`, 그 밖의 `grok/<id>` | `generateText`, `streamText` |
| `qgrid.image(id)` | `grok/grok-imagine-image`, `grok/grok-imagine-image-2.0` | `generateImage` |
| `qgrid.video(id)` | `grok/grok-imagine-video`, `grok/grok-imagine-video-1.5`, `grok/grok-imagine-video-1.5-lite` | `experimental_generateVideo` |
| `qgrid.transcription(id)` | `grok/grok-voice-transcribe-2.0`; OpenAI 구독: `openai/gpt-transcribe`(권장), `openai/gpt-live-transcribe`, `openai/gpt-realtime-whisper`; `openai/gpt-4o-mini-transcribe`, `openai/gpt-4o-transcribe`, `openai/whisper-1`은 OpenAI가 종료하는 2027-02-26까지 | `transcribe` |
| `qgrid.speech(id)` | `grok/grok-tts`(ID는 request log 라벨로만 쓰임); OpenAI 구독: `openai/gpt-realtime-2.1-mini`, `openai/gpt-realtime-2.1` | `generateSpeech` |
| `qgrid.realtime(id)`(2.20.0+; 브라우저: `@cartanova/qgrid-ai-sdk/realtime`의 `createQgridRealtime`) | `openai/gpt-live-1` | `experimental_useRealtime`(실험적, WebRTC) |
| `qgrid.decision(id)`(2.22.0+) | `openai/gpt-6-luna` | `experimental_decide` (실험 기능) |

qgrid는 카탈로그에 없는 language model ID를 거부하지 않고 그대로 전달합니다(OpenAI와 같음). 판단은
subscription backend가 하며 다른 모델로 응답할 수 있으므로, 실제로 실행된 모델은 request log의 응답 모델(또는
결과의 response metadata)에서 확인하세요.

옵션은 `providerOptions.xai` 아래에 `@ai-sdk/xai`와 같은 이름을 쓰므로 `@ai-sdk/xai`용 코드가 그대로
컴파일됩니다. qgrid 전용 설정(`grok/` prefix를 포함한 `tokenName`, `logger`)은 `providerOptions.qgrid`에
둡니다. 형식이 잘못된 값은 요청 전에 예외를 던지고, 형식은 맞지만 qgrid가 지원하지 않는 옵션은 AI SDK
`unsupported` warning과 함께 무시됩니다.

### Grok 텍스트

```typescript
import { generateText } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";

const { text, finalStep } = await generateText({
  model: qgrid("grok/grok-4.7"),
  prompt: "Summarize this release note",
  providerOptions: { xai: { reasoningEffort: "high", promptCacheKey: "session-42" } },
});
finalStep.providerMetadata?.xai?.costInUsdTicks; // 1 tick = 1e-10 USD
```

Grok language model은 user 이미지 part(https URL 또는 inline bytes)를 버리지 않고 전달합니다.

| `providerOptions.xai` 키 | Language model 처리 |
| --- | --- |
| `promptCacheKey` | 그대로 전달: `providerOptions.qgrid.sessionKey`와 같은 cache affinity 핸들 |
| `serviceTier` | 미지원: Grok subscription proxy의 처리 방식이 검증되지 않음(raw API 요청에 넣으면 400) |
| `parallelToolCalls` | 미지원: Grok subscription proxy의 처리 방식이 검증되지 않음(raw API 요청에 넣으면 400) |
| `reasoningEffort` | qgrid `effort`로 변환, 모델의 `low`/`medium`/`high`/`xhigh` 집합으로 검증. 이 경로는 항상 reasoning하므로 `none`은 미지원 |
| `store` | 미지원: qgrid는 항상 `store: false`를 보냄 |
| `previousResponseId` | 미지원: qgrid가 대화 history를 직접 재생함 |
| `include` | 미지원: qgrid가 include 목록을 고정함 |
| `maxTurns` | 미지원: qgrid는 서버 측 agentic turn을 실행하지 않음 |
| `user`, `safetyIdentifier` | 미지원: qgrid는 최종 사용자 식별자를 전달하지 않음 |

### Grok 미디어 옵션

| 모델 | 그대로 전달 | 변환 | 미지원(warning) |
| --- | --- | --- | --- |
| Image | `n`(호출당 최대 3), `aspectRatio`, `xai.resolution`(`1k`/`1.5k`/`2k`), `xai.quality`, `xai.aspect_ratio`(`aspectRatio`가 없을 때) | 참조 `images`는 `referenceImages`(edit endpoint), `xai.output_format`은 `outputFormat`이 되며 `png`, `jpeg`, `webp`만 허용 | `size`, `seed`, `mask`, `xai.sync_mode`, `xai.user` |
| Video | `duration`(정수 1-15), `aspectRatio`, `xai.resolution`(`480p`/`720p`/`1080p`), `xai.mode: "reference-to-video"`(지원하는 유일한 mode, `xai.referenceImageUrls` 필요), `xai.pollIntervalMs`, `xai.pollTimeoutMs` | `resolution` `WxH`는 `@ai-sdk/xai`와 같이 매핑(`1280x720` → `720p`), prompt `image`는 시작 프레임, `xai.referenceImageUrls`(7개가 아닌 최대 5개)는 `referenceImages`, `xai.lastFrame`(qgrid 확장, `grok-imagine-video-1.5` 전용) | `fps`, `seed`, `xai.keyframes`, `xai.storageOptions`, `xai.referenceVoiceIds`, `xai.user`. `xai.mode` `edit-video`/`extend-video`와 `xai.videoUrl`은 예외 |
| Transcription | `xai.language` | 오디오 bytes는 base64로, `mediaType`은 파라미터 제거(`audio/webm;codecs=opus` → `audio/webm`) | 나머지 모든 `xai` 키(`audioFormat`, `sampleRate`, `format`, `diarize`, `keyterm`, ...) |
| Speech | `voice`, `language`, `speed`(0.7-1.5, 2.18.0+), `xai.withTimestamps` | `outputFormat`은 `format`(`mp3`, `wav`, `pcm`, `mulaw`, `alaw`, 그 외 값은 `@ai-sdk/xai`처럼 warning과 함께 `mp3`) | `instructions`, 그 밖의 모든 `xai` 키(`sampleRate`, `bitRate`, `replace`, ...) |

**요청 크기.** qgrid 서버는 최대 26 MiB JSON body를 받습니다. inline 미디어는 base64로 전송되어 3분의 1만큼
커지므로, 서버는 inline 오디오, 각 inline 이미지, 한 요청의 inline 이미지 합계(비디오: `image` + `lastFrame` +
참조 이미지)를 디코딩 기준 19 MiB로 제한합니다(2.19.0+, 이전 서버와 SDK는 10 MiB와 7 MiB). SDK는 더 큰 입력을 전송 전에 거부하고, 서버 413도 같은 크기
오류로 보여줍니다. 입력을 압축하거나, 옵션이 허용하면 https 이미지 URL을 넘기세요.

### Grok 이미지

생성과 편집에는 `grok-imagine-image-2.0`을 사용합니다. `quality`는 `low`, `medium`, `auto`이며,
생략하면 `auto`입니다(현재 생성은 low, 편집은 medium).

```typescript
import { generateImage } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";

const { images, providerMetadata } = await generateImage({
  model: qgrid.image("grok/grok-imagine-image-2.0"),
  prompt: "A lighthouse at dusk, oil painting",
  n: 2,
  aspectRatio: "16:9",
  providerOptions: { xai: { resolution: "2k", quality: "low", output_format: "jpeg" } },
});
images[0].mediaType; // "image/jpeg"
providerMetadata.xai?.images[0]; // revisedPrompt와 해당 호출의 costInUsdTicks
providerMetadata.qgrid?.images[0]; // mediaType, tokenName, requestLogId, costUsd
```

`generateImage`는 배치 호출의 `images` 배열만 합치므로, 각 호출의 비용은 그 호출의 첫 이미지 항목에 담깁니다.

### Grok 비디오

```typescript
import { experimental_generateVideo as generateVideo } from "ai";
import { qgrid, QgridVideoTimeoutError, resumeQgridVideo } from "@cartanova/qgrid-ai-sdk";

try {
  const { video, providerMetadata } = await generateVideo({
    model: qgrid.video("grok/grok-imagine-video-1.5", { projectName: "studio" }),
    prompt: "A paper boat drifting down a rain gutter",
    duration: 6,
    aspectRatio: "16:9",
    providerOptions: { xai: { resolution: "720p" } },
  });
  providerMetadata.xai?.videoUrl; // api.x.ai URL
  video.uint8Array; // qgrid가 아니라 이 프로세스에서 AI SDK가 다운로드
} catch (error) {
  if (error instanceof QgridVideoTimeoutError) {
    const { videos } = await resumeQgridVideo(error.jobHandle, { projectName: "studio" });
    videos[0]; // { type: "url", url, mediaType: "video/mp4" }
  } else {
    throw error;
  }
}
```

- 모델은 `videoStart` 후 300초 예산 안에서 5초마다 `videoStatus`를 polling합니다(`xai.pollIntervalMs` / `xai.pollTimeoutMs`로 변경). 예산이 끝나면 진행 중인 status 요청도 끊으므로 호출은 제때 `QgridVideoTimeoutError`로 끝납니다. `abortSignal`은 polling만 멈추며 upstream job은 계속 실행됩니다.
- start와 status의 `projectName`은 반드시 같아야 합니다. 서버는 job을 시작한 project에만 job handle 결과를 돌려줍니다. factory나 `QGRID_PROJECT_NAME`으로 한 번 지정하고, `resumeQgridVideo`에도 같은 값을 넘기세요.
- 결과는 `@ai-sdk/xai`와 똑같이 `{ type: "url", url, mediaType: "video/mp4" }`입니다. URL은 `api.x.ai` 저장소를 가리키며 qgrid는 비디오를 가져오거나 프록시하거나 저장하지 않습니다. `experimental_generateVideo`는 호출한 프로세스에서 이 URL을 다운로드합니다. URL만 쓰려면 `download`를 직접 넘기세요.
- AI SDK v3 video model에는 `doGenerate`만 있습니다(`doStart`/`doStatus` 없음). 시간 초과된 job은 `resumeQgridVideo(jobHandle, options)`로 이어서 기다립니다. handle은 `providerMetadata.qgrid.jobHandle`과 `QgridVideoTimeoutError` / `QgridVideoGenerationError`에도 있습니다.
- 비디오 생성은 ZDR이 아닌 계정에서 live 검증되었습니다(기본 길이 8초; `experimental_generateVideo`의 최상위 `duration` 옵션으로 변경). Zero Data Retention 계정은 xAI가 거부하므로 비디오 라우팅에서 제외됩니다.
- 비디오는 Zero Data Retention 계정으로 라우팅되지 않습니다. xAI가 이런 계정에 `output.upload_url`을 요구하는데 qgrid는 이를 지원하지 않습니다. 모든 토큰이 ZDR이면 HTTP 503으로 실패하므로, xAI에서 data-retention opt-out을 끄거나 ZDR이 아닌 계정을 추가하세요.

### Grok 음성 인식과 음성 합성

```typescript
import { readFile } from "node:fs/promises";
import {
  generateSpeech,
  transcribe,
} from "ai";
import { qgrid, type QgridGrokVoice } from "@cartanova/qgrid-ai-sdk";

const transcript = await transcribe({
  model: qgrid.transcription("grok/grok-voice-transcribe-2.0"),
  audio: await readFile("meeting.mp3"),
  providerOptions: { xai: { language: "en" } },
});
transcript.text;
transcript.durationInSeconds;

const speech = await generateSpeech({
  model: qgrid.speech("grok/grok-tts"),
  text: "Your build is ready.",
  voice: "ara" satisfies QgridGrokVoice,
  language: "en",
  outputFormat: "mp3",
});
speech.audio.uint8Array;
```

- `transcribe`는 bytes로 오디오 형식을 감지하고 실패하면 `audio/wav`를 씁니다. 서버는 `audio/*`가 아닌 값을 거부합니다. transcript는 들린 단어마다 segment 하나를 담습니다(`segments: [{ text, startSecond, endSecond }]`). Grok은 직접 시간을 재고(2.17.0+), OpenAI는 서버가 내장 정렬기로 transcript를 오디오에 맞춥니다(서버 2.19.0+). 정렬에는 클립 길이의 약 5%만큼 시간이 더 듭니다. 서버에 정렬기가 없거나 클립이 정렬 한도(빽빽한 음성 기준 약 4분)를 넘으면 OpenAI segment는 비어 있습니다.
- 음성 합성 텍스트는 최대 15,000자입니다. `voice`, `language`, `outputFormat`을 지정하지 않으면 서버 기본값 `ara`, `en`, `mp3`가 쓰입니다. 구독 토큰에 보이는 보이스 28종(여성 9, 남성 19. 예: `ara`, `eve`, `rex`. `QGRID_GROK_VOICES`, 타입 `QgridGrokVoice`로 export. 모든 보이스 목록은 브라우저/React Native 코드용으로 import가 없는 `@cartanova/qgrid-ai-sdk/voices`(2.21.0+)에서도 가져올 수 있음)은 2026-11-09에 모두 영어·mp3로 live 생성했습니다. 다른 language(`@ai-sdk/xai`의 `auto` 포함)와 codec은 그대로 전달되지만 미검증입니다. xAI 목록의 음성 태그(`[pause]`, `[laugh]`, `<whisper>...</whisper>` 등)는 2026-11 확인에서 글자로 읽히지 않았고, `[deadpan]` 같은 ElevenLabs식 감정 태그는 그 목록에 없습니다. `speed`는 말하기 속도입니다(1이 보통, 0.7-1.5 밖의 값은 서버가 거부). 서버가 돌려준 오디오 MIME 타입은 `providerMetadata.qgrid.mediaType`에 있고, AI SDK의 `speech.audio.mediaType`은 bytes에서 추정한 값입니다.
- 단어 타이밍: `providerOptions: { xai: { withTimestamps: true } }`(2.16.0+, Grok) 또는 `providerOptions: { qgrid: { withTimestamps: true } }`(2.17.0+, Grok·OpenAI)를 주면 글자별 타이밍이 `providerMetadata.qgrid.audioTimestamps`에 담깁니다. `graphChars`는 입력 글자(공백·문장부호·음성 태그 포함), `graphTimes`는 같은 인덱스의 `[start, end]` 초이고, 전체 길이는 `providerMetadata.qgrid.duration`입니다. `@ai-sdk/xai`가 `providerMetadata.xai`에 담는 모양과 같습니다. `providerMetadata.qgrid.timestampsSource`는 Grok이면 `"provider"`(Grok이 직접 잰 값), OpenAI면 `"aligned"`입니다. OpenAI는 서버가 내장 정렬기로 생성된 오디오에 원문을 맞춰 만듭니다(서버 2.19.0+, 이전 서버는 Grok STT를 거쳤음). 정렬기는 qgrid Docker 이미지에 들어 있고 npm이나 pnpm 설치에서는 `qgrid --install-aligner`로 설치합니다. 정렬기가 없는 서버와 정렬기 한도(빽빽한 음성 기준 약 4분)를 넘는 긴 음성은 `timestampsError`를 돌려줍니다(오류에 그 대본의 한도가 나옴). 타이밍 단계가 실패해도 오디오는 돌려주고, 메타데이터에 `timestampsError`와 AI SDK warning을 남깁니다. 텍스트 정규화로 풀린 토큰은 첫 글자가 전체 구간을 가집니다. Grok mp3에는 앞부분 무음 정보(gapless 태그)가 없어 재생기가 인코더 지연을 그대로 재생하므로, 서버 2.19.0부터 qgrid가 Grok 타이밍에 그 46ms를 더해 실제 재생과 맞춥니다(`@ai-sdk/xai`의 원래 값보다 46ms 늦음).

### OpenAI 음성 인식과 합성 (ChatGPT 구독)

`openai/` 음성 ID는 qgrid가 Codex에 쓰는 ChatGPT 구독 토큰으로 OpenAI realtime 세션을 사용합니다. 음성 인식은 Codex의 `/realtime/calls` 흐름을, 음성 합성은 텍스트를 그대로 읽는 realtime 대화 모델을 씁니다(구독에는 `gpt-4o-mini-tts`, `tts-1`이 없습니다). 옵션은 `providerOptions.openai` 아래 `@ai-sdk/openai` 이름을 따르고, `providerOptions.qgrid.tokenName`은 `openai/` 접두사가 필요합니다.

```typescript
import { type QgridOpenAISpeechVoice } from "@cartanova/qgrid-ai-sdk";

const transcript = await transcribe({
  model: qgrid.transcription("openai/gpt-transcribe"),
  audio: await readFile("meeting.wav"), // PCM16 WAV 또는 raw PCM만
  providerOptions: { openai: { language: "en", prompt: "qgrid, Codex" } },
});

const speech = await generateSpeech({
  model: qgrid.speech("openai/gpt-realtime-2.1-mini"),
  text: "Your build is ready.",
  voice: "marin" satisfies QgridOpenAISpeechVoice,
  outputFormat: "wav",
  providerOptions: { openai: { instructions: "Calm and brisk." } },
});
```

| 모델 | 그대로 전달(`@ai-sdk/openai` 이름) | 변환 | 미지원(경고) |
| --- | --- | --- | --- |
| Transcription | `openai.language`(`gpt-transcribe`에는 목록 `languages`로 보냄), `openai.prompt`(`gpt-realtime-whisper`는 HTTP 400으로 거부, `whisper-1`은 받지만 업스트림이 무시) | 입력은 PCM16 WAV(`audio/wav`) 또는 raw PCM(`audio/pcm;rate=…;channels=…`)만 가능하며 mp3/webm/ogg는 디코더가 추가되기 전까지 서버가 HTTP 400으로 거부합니다. `durationInSeconds`는 보낸 오디오에서 계산하고 `language`는 요청값을 그대로 돌려줍니다(realtime 세션은 둘 다 보고하지 않음). `segments`에는 정렬한 단어 타이밍이 담깁니다(서버 2.19.0+) | `openai.temperature`, `openai.include`, `openai.timestampGranularities`, `openai.responseFormat`, `openai.chunkingStrategy`, `openai.streaming` |
| Speech | `voice`(기본 `marin`; Codex v2 목록 `alloy ash ballad coral echo sage shimmer verse marin cedar`, `QGRID_OPENAI_SPEECH_VOICES`로 export; 그 외는 HTTP 400), `instructions` / `openai.instructions`(원문 그대로 읽기 지시문 뒤에 붙는 스타일 안내) | `outputFormat`은 `wav`(기본, PCM16 24 kHz) 또는 `pcm`; 그 외 값은 `@ai-sdk/openai`가 `mp3`로 되돌리듯 경고와 함께 `wav`로 바뀝니다 | `language`, `speed`, `openai.speed` |

- 음성 인식은 먼저 Codex realtime call에서 25초 예산으로 실행됩니다(call은 생성 약 30초 뒤 정리됨). 그 안에 전사가 오지 않으면 서버가 직접 realtime 전사 소켓으로 1회 재시도합니다(최대 60초). 19 MiB 인라인 제한에는 24 kHz mono WAV가 약 6.9분 들어갑니다. 6.7분 영어 클립은 첫 경로에서 약 20초에 끝났고, transcript가 더 길게 나온 6.4분 클립은 기한을 넘겨 재시도 경로에서 52초에 끝났습니다.
- 음성 합성은 TTS 모델이 아니라 텍스트를 읽는 대화 모델입니다. qgrid는 `<script>` 태그 안의 텍스트만 읽고 답하지 말라고 지시합니다. 원문 그대로 읽는지는 짧은 영어 문장과 질문형 영어 캐릭터 대사에서 검증했습니다. 모델이 실제로 말한 transcript를 요청 로그에 함께 남겨 비교할 수 있지만, 한영 혼합 텍스트에서는 transcript가 일치해도 영어 음성을 알아듣기 어려운 경우가 있었습니다.
- `openai/gpt-transcribe`를 쓰세요. OpenAI는 `gpt-4o-mini-transcribe`, `gpt-4o-transcribe`, `whisper-1`을 2027-02-26에 종료합니다. 2026-11-10 합성 음성 벤치에서 `gpt-transcribe`는 영어 108클립에서 `gpt-4o-transcribe`와 같은 수준이었고(차이는 "21st"를 "twenty-first"로 쓰는 숫자 표기였음), 한영 혼합 18클립의 글자 오류율을 14.5%에서 4.4%로 낮췄습니다. `gpt-4o-transcribe`가 실패한 229초 클립도 끝까지 받아 적었고, `gpt-4o-transcribe`가 없는 말을 지어낸 무음과 잡음에는 아무것도 돌려주지 않았습니다. 학습자의 문법 오류를 고쳐 적을 때가 있으므로("we eat chicken"을 "we ate chicken"으로), 받아쓴 결과만으로 문법을 채점하지 마세요.
- 모델별 동작은 서버 저장소의 `docs/diagnosis/2026-10-17-openai-realtime-audio-probe.md`에 기록되어 있습니다. 2026-10-17 기준 알려진 한계: `gpt-live-transcribe`, `gpt-realtime-whisper`는 60초 클립의 절반 정도만 반환하므로 짧은 발화에 쓰세요. `gpt-realtime-whisper`는 `openai.prompt`를 거부합니다(서버가 업스트림 호출 전에 HTTP 400). `whisper-1`은 `openai.prompt`를 받지만 무시합니다. 음성 합성은 `gpt-realtime-2.1-mini`가 모든 테스트 문장을 그대로 읽었고(13/13), `gpt-realtime-2.1`은 1회 의역(12/13)했습니다. `gpt-realtime-1.5`는 텍스트를 읽지 않고 답변하는 경우가 잦아(6/13) 2.18.0에서 제외했습니다. 2026-11-06에는 현재 프롬프트로 `gpt-realtime-2.1`과 `gpt-realtime-2.1-mini` 모두 질문형 캐릭터 대사 12/12를 그대로 읽었습니다(이전 프롬프트에서는 `gpt-realtime-2.1`이 7/12를 답변). 2026-11-09에 독립 STT 2종으로 영어 108건(6문장, 보이스 `marin` `cedar` `ballad`, 각 3회)을 판정한 결과 `gpt-realtime-2.1`은 54/54, `gpt-realtime-2.1-mini`는 53/54였고, 실패 1건은 "Sure, let me read that out loud for you exactly as written."으로 시작했습니다. 한영 혼합 문장은 두 모델 모두 끝까지 읽었습니다(각 9/9). 모델이 남기는 transcript에는 이런 서두가 나타나지 않으므로, 정확성이 중요하면 transcript 대신 STT나 `withTimestamps`(정렬이 덧붙은 말을 건너뜀)로 오디오를 확인하세요.

### OpenAI 실시간 음성 대화 (GPT-Live)

서버 2.19.2+는 ChatGPT 구독 토큰으로 `openai/gpt-live-1` 대화를 엽니다. GPT-Live는 듣는 동안에도 말하는 대화 모델이라 음성 합성과는 다릅니다.

오디오는 qgrid를 지나지 않습니다. 브라우저의 WebRTC 피어가 SDP offer를 만들고, 앱 서버가 이를 `POST /api/qgrid/liveCall`로 보낸 뒤, 돌아온 SDP answer를 브라우저에 적용합니다. 그 뒤 오디오와 이벤트는 브라우저와 OpenAI가 직접 주고받습니다. qgrid는 대화 텍스트와 세션 오디오 시간을 로그에 남기고, 오디오는 저장하지 않습니다.

#### AI SDK 실험적 realtime 런타임으로 (SDK 2.20.0+)

`qgrid.realtime("openai/gpt-live-1")`은 AI SDK `Experimental_RealtimeModelV4`입니다. 마이크, 재생, WebRTC 피어, 데이터 채널은 AI SDK realtime 세션(`@ai-sdk/react`의 `experimental_useRealtime`, `ai` 7.0.102+)이 맡고, 앱 서버 라우트는 SDP만 교환합니다. AI SDK에서 실험적 API라 `ai` 버전에 따라 바뀔 수 있습니다.

```tsx
// 브라우저: Node 전용 코드가 없는 /realtime 진입점에서 import합니다.
import { createQgridRealtime } from "@cartanova/qgrid-ai-sdk/realtime";
import { experimental_useRealtime } from "@ai-sdk/react";

// 모듈 최상단에 둡니다. 훅은 model 객체가 바뀌면 세션을 새로 만듭니다.
const model = createQgridRealtime("openai/gpt-live-1");

function LiveConversation() {
  // sessionConfig는 넘기지 않습니다. 보이스와 지시문은 서버 라우트가 정합니다.
  const realtime = experimental_useRealtime({ model, api: { session: "/api/live" } });

  return (
    <>
      <button onClick={() => realtime.connect()}>시작</button>
      <button onClick={() => realtime.close()}>종료</button>
      <p>{realtime.status}: {realtime.session?.usage?.seconds ?? 0}초</p>
      {realtime.session?.transcripts.map((part, i) => (
        <span key={i}>{part.speaker === "user" ? "🧑 " : ""}{part.delta}</span>
      ))}
    </>
  );
}
```

```typescript
// 앱 서버 라우트: 훅이 { sdp, sessionConfig }를 보내고 { sdp, sessionId }를 기대합니다.
import { qgrid, type QgridLiveVoice, type QgridRealtimeProviderOptions } from "@cartanova/qgrid-ai-sdk";

app.post("/api/live", async (req, res) => {
  const answer = await qgrid.realtime("openai/gpt-live-1").doCreateWebRTCSession({
    sdp: req.body.sdp,
    // 서버에서 정합니다. 브라우저가 보낸 sessionConfig는 믿지 않습니다.
    sessionConfig: {
      voice: "cove" satisfies QgridLiveVoice,
      instructions: "You are a friendly English tutor.",
      providerOptions: {
        qgrid: { delegation: { model: "openai/gpt-6-luna", webSearch: true } } satisfies QgridRealtimeProviderOptions,
      },
    },
  });
  res.json(answer); // { sdp, sessionId, requestLogId }
});
```

- `providerOptions.qgrid`(`QgridRealtimeProviderOptions`): `delegation`, `history`, `tokenName`, `logger`이며 아래 HTTP `params`와 같은 필드입니다. `sessionConfig.voice`와 `sessionConfig.instructions`는 `voice`, `instructions`로 보내고, 나머지 `sessionConfig` 필드는 보내지 않습니다. 이 값은 훅이 아니라 서버 호출에서 정하세요. 훅은 `sessionConfig` 객체가 바뀌면 세션을 새로 만들기 때문에, 호출부에 객체를 바로 쓰면 렌더할 때마다 세션이 다시 시작됩니다. `serverUrl`과 `projectName`은 `createQgridRealtime(id, config)` 또는 `QGRID_URL` / `QGRID_PROJECT_NAME`에서 가져옵니다.
- 음성 모델의 위임은 qgrid 서버가 답합니다. 그래서 각 `delegation-created` 이벤트는 `target: "provider"`로 표시되며, 앱이 돌려보낼 것은 없습니다. 세션은 `delegationMode`를 알리지 않습니다. AI SDK 런타임이 `"provider"`를 거부하고, `"client"`는 앱이 답해야 한다는 뜻이기 때문입니다.
- 지원하는 명령: `close()`(`session.close`를 보내고 최종 사용량을 기다림)와 `sendEvent({ type: "context-append", content, delegationId })`(음성이 쓸 텍스트 추가, 세션 전체에는 `delegationId: null`). 마이크 끄기, 세션 변경 등 나머지 명령은 `UnsupportedFunctionalityError`를 던집니다.
- 이벤트: `session.transcripts`에 말한 텍스트가 `transcript-fragment` 이벤트(`speaker`, `delta`, `startMs`, `endMs`)로 쌓입니다. 조각은 턴의 일부이지 턴 전체가 아닙니다. `session.usage.seconds`는 세션 오디오 시간입니다. GPT-Live 원본 이벤트는 각 이벤트의 `raw`에 있습니다.

#### AI SDK 없이 (HTTP)

```typescript
// 브라우저
const pc = new RTCPeerConnection();
const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
mic.getTracks().forEach((track) => pc.addTrack(track));
pc.addEventListener("track", (event) => {
  speaker.srcObject = new MediaStream([event.track]); // <audio autoplay> 요소
});

const events = pc.createDataChannel("oai-events");
events.addEventListener("message", (event) => console.log(JSON.parse(event.data)));

const offer = await pc.createOffer();
await pc.setLocalDescription(offer);
const { sdp } = await fetch("/live", { method: "POST", body: offer.sdp }).then((r) => r.json());
await pc.setRemoteDescription({ type: "answer", sdp });

// 종료: 피어만 닫으면 세션과 과금 시간이 약 30초 더 이어집니다.
events.send(JSON.stringify({ type: "session.close" }));

// 앱 서버
app.post("/live", async (req, res) => {
  const response = await fetch(`${QGRID_URL}/api/qgrid/liveCall`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      params: { sdp: req.body, voice: "cove", instructions: "You are a friendly English tutor.", projectName: "my-app" },
    }),
  });
  res.status(response.status).json(await response.json());
});
```

- 위임: GPT-Live는 혼자 답할 수 없는 일(검색, 추론)을 클라이언트에 넘기고, 답이 올 때까지 말을 이어갑니다. Codex가 자기 에이전트로 이 요청을 처리하듯 qgrid가 처리합니다. 지금까지의 대화와 함께 세션의 위임 모델로 qgrid query를 돌리고, 음성이 그 답을 말합니다. 세션마다 `params.delegation`으로 고릅니다. `model`(qgrid가 서비스하는 모델, 대시보드 채팅과 같은 목록인 서버 `qgrid.types.ts`의 `QGRID_MODELS`. 기본 `openai/gpt-6-luna`, 목록 밖은 HTTP 400), `effort`(기본 `low`, `medium`, `high`), `webSearch`(제공자의 hosted 웹 검색, `openai/`·`grok/`만, 기본 꺼짐). 위임이 실패하면 짧은 실패 안내를 돌려주어 음성이 기다리지 않고 그 사실을 말하게 합니다. 위임은 각각 `delegation` tool 단계로 기록되고, 백엔드 비용이 실행 비용에 더해집니다.
- 지시문: 구독 경로의 GPT-Live는 세션 설정의 `instructions`를 반영하지 않습니다(2026-11-23 확인: 지시문만 넣은 세션은 기본 어시스턴트로 답했습니다). 서버는 `instructions`를 그대로 보내면서, 같은 글을 이전 대화 맨 앞의 `developer` 메시지로도 넣습니다. 그래서 지시문이 있으면 `history`는 127개까지입니다.
- 이전 대화: `params.history`로 세션을 이전 대화에서 시작합니다. 형식은 `[{ role: "user" | "assistant" | "developer", text }]`이고 오래된 것부터 넣습니다. 지난 live 세션의 턴이든 텍스트 채팅 기록이든 똑같이 넣으면, 음성과 위임 모두 이미 나눈 대화로 받아들입니다. 최대 128개(`instructions`가 있으면 127개), 100만 자까지입니다. 128개를 넘거나 다른 역할을 넣으면 OpenAI가 call은 받지만 세션을 시작하지 않아서, 서버가 미리 HTTP 400으로 막습니다. 세션을 넘겨 대화를 이어 가거나 네트워크가 끊긴 뒤 다시 붙을 때는 지난 세션의 턴을 넣으면 됩니다.
- 요청 `params`: `sdp`(offer, 필수), `voice`, `instructions`, `history`, `delegation`, 그리고 다른 엔드포인트와 같은 `tokenName`(`openai/` 접두사), `projectName`, `logger`. `model`은 생략하거나 `openai/gpt-live-1`만 됩니다. 다른 값은 HTTP 400입니다.
- 응답: `sdp`(answer), `callId`, `model`, `voice`, `tokenName`, `requestLogId`. 요청 로그는 세션 내내 `running`이고, 턴이 끝날 때마다 세션 시간이 붙은 대화가 갱신되어 진행 중에도 볼 수 있습니다. 세션이 끝나면 비용 추정치(세션 오디오 분당 $0.05, API 정가)와 함께 마무리됩니다.
- 음성(`QGRID_LIVE_VOICES`, 타입 `QgridLiveVoice`, `/realtime` 진입점에서도 export): `cove`(기본) `juniper maple spruce ember vale breeze arbor sol aube bubbie haetsal hanul himari leher miko neer porto rindo rio rivage selva sonna tinta viola`. realtime 음성 합성용 음성(`marin` 등)은 쓸 수 없습니다. OpenAI가 call은 받아 주지만 세션이 시작되지 않기 때문에 서버가 HTTP 400으로 막습니다.
- 데이터 채널 이벤트: `turn.created`, `turn.delta`, `turn.done`이 말하는 대로 각 턴의 `role`과 `transcript`를 전하고, `session.usage.updated`와 `session.closed`가 `usage.audio_duration_ms`를 전합니다. 세션은 시작 2시간 뒤 스스로 끝납니다.
- 엔드포인트는 브라우저가 아니라 앱 서버에서 부르세요. qgrid에는 호출자 인증이 없고 CORS 헤더도 보내지 않습니다.
- 업스트림이 요청한 모델 이름을 무시해서 실제 모델은 확인할 수 없습니다. Codex도 qgrid도 `gpt-live-1.1-codex`(Codex 기본값, 2026-11-13부터)를 보내므로 GPT-Live 1.1로 동작할 것으로 봅니다. 호출자가 정의한 도구는 열지 않았습니다. 음성의 위임은 qgrid가 고른 모델로만 처리합니다.

## Decisions (OpenAI, 실험 기능)

서버와 SDK 2.22.0부터 AI SDK의 `experimental_decide`를 ChatGPT 구독 토큰으로 OpenAI Decisions(`gpt-6-luna`)에서 실행합니다. Decisions는 글 대신 확률을 돌려줍니다. 선택지 중 하나와 그 분포, 순서 있는 등급의 점수, 또는 문장이 참일 확률입니다. 텍스트를 생성하지 않으므로 출력 토큰은 과금되지 않습니다.

```typescript
import { experimental_decide as decide } from "ai";
import { qgrid } from "@cartanova/qgrid-ai-sdk";

const result = await decide({
  model: qgrid.decision("openai/gpt-6-luna"),
  state: "주문 금액이 두 번 결제됐어요. 환불해 주세요!",
  questions: {
    department: {
      type: "choice",
      instructions: "어느 부서가 처리해야 하나요?",
      criteria: { billing: "결제와 환불", shipping: "배송", other: "기타" },
    },
    urgency: { type: "score", instructions: "얼마나 급한가요?", criteria: ["낮음", "보통", "높음"] },
    refund: { type: "boolean", instructions: "고객이 환불을 요청한다." },
  },
  providerOptions: { openai: { promptCacheKey: "support-routing-v1" } },
});

result.answers.department.choice; // "billing"
result.answers.department.probabilities; // { billing: 1, shipping: 0, other: 0 }
result.providerMetadata?.qgrid?.requestLogId;
```

- 질문 타입은 `choice`, `score`, `boolean`입니다. `box`는 지원하지 않습니다. state에는 텍스트, JSON, PNG/JPEG/WebP/GIF 이미지를 넣을 수 있습니다. `experimental_decide`는 URL 파일 파트를 호출 프로세스에서 내려받고, 이미지는 qgrid에 인라인으로 전송됩니다. 그래서 URL로 넘겨도 19 MiB 인라인 미디어 한도가 적용됩니다.
- OpenAI는 `choice`와 `score` 질문에 `instructions`를 요구합니다. 없으면 서버가 질문 ID를 담아 HTTP 400으로 응답합니다. `boolean` 질문은 `criteria`만으로도 됩니다.
- OpenAI 한도: 질문 1~400개, 선택지 2~255개, 점수 등급 2~10개.
- `providerOptions.openai`는 `promptCacheKey`와 `safetyIdentifier`를 받습니다(`QgridOpenAIDecisionProviderOptions`). `maxOutputTokens`, `reasoning`, 그 밖의 OpenAI 키는 `unsupported` 경고를 남깁니다. `providerOptions.qgrid`는 `tokenName`과 `logger`를 받습니다.
- `providerMetadata.qgrid`에는 `tokenName`, `requestLogId`, 질문별 `confidence`, `cachedInputTokens`, `cacheWriteTokens`가 담깁니다.
- 질문 하나라도 거부되면 AI SDK가 `Experimental_DecisionRefusalError`를 던지고, 요청 로그는 에러로 닫힙니다.
- OpenAI는 확률과 점수를 소수 둘째 자리로 반올림합니다. 모델이 이 반올림을 선언하므로 AI SDK는 합이 0.99인 분포도 받아들입니다.
- `ai@^7.0.148`과 `@ai-sdk/provider@^4.0.31`이 필요합니다. AI SDK에서 decisions는 실험 기능이라 패치 릴리스에서도 바뀔 수 있습니다. 호출이 구독 쿼터에서 차감되는지는 측정하지 않았습니다.

## Telemetry Logger

서버와 AI SDK 2.10.0부터 qgrid provider의 `generateText` 결과에서는 `result.finalStep.providerMetadata?.qgrid?.requestLogId`로 요청 로그 ID를 확인할 수 있습니다. `streamText`는 스트림 소비 후 `(await result.finalStep).providerMetadata?.qgrid?.requestLogId`로 확인합니다. 직접 API를 호출하면 `query` 응답과 스트림 `done` 이벤트의 최상위 `requestLogId`에 같은 값이 담깁니다. `logger: false` 또는 구버전 서버에서는 이 필드가 없으며, 툴 호출 후속 단계는 같은 요청 로그 ID를 공유합니다. 이 ID는 후속 요청 연결 상태가 아니며, 아래 telemetry logger를 쓰는 외부 provider에는 이 metadata가 추가되지 않습니다.

qgrid provider가 아닌 모델(google, openai 직접 호출)에서도 같은 request log 대시보드를 사용하려면 `createQgridLogger`를 `telemetry`에 넣으면 됩니다.

```typescript
import { generateText } from "ai";
import { google } from "@ai-sdk/google";
import { createQgridLogger } from "@cartanova/qgrid-ai-sdk";

const { text } = await generateText({
  model: google("gemini-3-flash"),
  prompt: "안녕하세요",
  telemetry: createQgridLogger({
    serverUrl: "http://localhost:44900",
  }),
});
```

병렬 호출, run 분리, telemetry 활성화 등은 자동 처리됩니다.

### Logger 설정

```typescript
createQgridLogger({
  serverUrl: string;           // qgrid 서버 주소 (필수)
  projectName?: string;        // request_logs.project_name (기본: QGRID_PROJECT_NAME 환경변수)
  tokenName?: string;          // request_logs.token_name (기본: "external")
  staleRunTimeoutMs?: number;  // watchdog timeout (기본: 30분 또는 AI SDK timeout + 여유시간, 0으로 비활성화)
  onLogError?: (error: Error) => void;  // 로깅 실패 콜백
});
```

모든 설정은 optional (serverUrl 제외). 기본값이 있으므로 `serverUrl`만 넣으면 동작합니다.

logger는 generate/tool-call step과 usage를 기록하지만, 장착된 tool 정의(name/description/inputSchema)는
기록하지 않습니다 — 대시보드의 "Tools" 섹션은 qgrid provider를 경유한 요청에만 표시됩니다.

특정 generation을 request log 저장에서 제외하려면 `providerOptions.qgrid.logger`를
`false`로 설정하세요. qgrid provider 호출과 `createQgridLogger`가 관찰하는 외부 provider
호출에 모두 적용되며, tool 실행과 multi-step 연결은 계속 정상 동작합니다.

```typescript
import { type QgridProviderOptions } from "@cartanova/qgrid-ai-sdk";

const { text } = await generateText({
  model: google("gemini-3-flash"),
  prompt: "이 요청은 저장하지 마",
  providerOptions: {
    qgrid: { logger: false } satisfies QgridProviderOptions,
  },
  telemetry: createQgridLogger({ serverUrl: "http://localhost:44900" }),
});
```

외부 provider request log의 모델 이름은 `provider/modelId` 형식으로 저장됩니다. provider가
AI SDK response metadata로 실제 serving 모델을 다르게 보고하면 step과 final log에는
관찰된 serving 모델을 저장하고 requested model은 별도로 유지합니다. AI SDK runtime의
`response.modelId`는 변경하지 않습니다. `openai.responses`는 `openai`로,
`anthropic.messages`는 `anthropic`으로 적재하는 등 AI SDK adapter suffix는 base provider로 정규화합니다.

### qgrid provider와 함께 사용

`qgrid()` provider는 자체 lifecycle이 있으므로 logger가 자동으로 suppress됩니다. 같은 코드에서 qgrid provider와 다른 provider를 섞어 써도 이중 기록되지 않습니다.

## 지원 모델

```typescript
type QgridSupportedModel =
  // OpenAI (direct private Codex Responses backend)
  | "openai/gpt-6.3-astra"
  | "openai/gpt-6.2-astra"
  | "openai/gpt-6.2-sol"
  | "openai/gpt-6-astra"
  | "openai/gpt-6.1-sol"
  | "openai/gpt-6.1-terra"
  | "openai/gpt-6-sol"
  | "openai/gpt-6-luna"
  | "openai/gpt-5.6-sol"
  | "openai/gpt-5.6-terra"
  | "openai/gpt-5.6-luna"
  // Anthropic
  | "anthropic/claude-fable-5-2"
  | "anthropic/claude-fable-5-1"
  | "anthropic/claude-fable-5"
  | "anthropic/claude-haiku-4-5"
  | "anthropic/claude-sonnet-4-6"
  | "anthropic/claude-sonnet-5"
  | "anthropic/claude-opus-4-5"
  | "anthropic/claude-opus-4-6"
  | "anthropic/claude-opus-4-7"
  | "anthropic/claude-opus-4-8"
  | "anthropic/claude-opus-5"
  | "anthropic/claude-opus-5-6"
  | "anthropic/claude-opus-5-5"
  | "anthropic/claude-sonnet-5-6"
  | "anthropic/claude-sonnet-5-5"
  | "anthropic/claude-haiku-5-5"
  | "antigravity/gemini-helium"
  | "antigravity/gemini-4-hydrogen"
  | "antigravity/gemini-4-neon"
  | "antigravity/gemini-4-carbon"
```

`antigravity/*` 모델은 qgrid 서버에서 하나 이상의 Antigravity 계정으로 로그인된 Antigravity CLI(`agy`)로
실행됩니다. base slug이므로 추론 단계는 `providerOptions.qgrid.effort`(`low | medium | high | xhigh`, `gemini-4-carbon`은 `high`까지)로 고릅니다.
요청은 다른 provider처럼 활성 계정 사이에서 weight로 라우팅되고, `tokenName`은 활성 Antigravity 계정 하나를
이름으로 지정합니다(예: `antigravity/local`, `antigravity/<name>`). `sessionKey`는 다음 턴을 같은 `agy` 세션에 잇습니다([위](#멀티턴-prompt-cache-sessionkey) 참조). 텍스트 입력만 받으며 `thinking: false`, 이미지 생성, 웹 검색은 거부합니다. Antigravity 계정으로 이미지를 만들 때는 `qgrid.image("antigravity/nano-banana")`를 쓰세요([Antigravity 이미지](#antigravity-이미지-antigravitynano-banana) 참조).

계정이 쓸 수 있는 Gemini 모델은 Antigravity 플랜에 따라 다릅니다. `gemini-helium`과 `gemini-4-hydrogen`은
모든 플랜에서, `gemini-4-neon`과 `gemini-4-carbon`은 Pro 이상에서 쓸 수 있습니다. qgrid는 계정 플랜을 알 수
없어 네 모델을 모두 나열하고 계정별 모델을 추적하지 않습니다. 요청이 간 계정의 플랜에 그 모델이 없으면 해당
계정 이름을 담은 HTTP 400으로 실패하므로, `tokenName`으로 그 모델을 포함한 플랜의 계정을 지정하세요.
Enterprise 전용 모델(Argon, Gemini 3.x Flash, Gemini 3.1 Pro)은 나열하지 않습니다.

SDK 3.3.0에서 구독 경로가 더 이상 제공하지 않는 id를 타입에서 뺐습니다: `openai/gpt-5.5`(대체 `openai/gpt-6.1-sol` 또는 `openai/gpt-6-luna`), `openai/gpt-5.4`와 `openai/gpt-5.4-mini`(대체 `openai/gpt-5.6-terra`, `openai/gpt-5.6-luna`), `openai/gpt-5.3-codex`, `openai/gpt-5.3-codex-spark`, `openai/gpt-5.2`, `anthropic/claude-sonnet-4-5`(대체 `anthropic/claude-sonnet-5-5`), `anthropic/claude-sonnet-4`, `anthropic/claude-opus-4-1`, `anthropic/claude-opus-4`, 그리고 Anthropic 카탈로그에 없던 `anthropic/claude-sonnet-4-7`. 이 id로 보낸 요청은 이미 백엔드에서 실패하고 있었습니다. Grok 텍스트 id(`grok/grok-4.7`, `grok/grok-4.7-build-fast`, `grok/grok-4.6`, `grok/grok-4.5`)는 별도 타입 `QgridGrokModel`입니다. [Grok 사용](#grok-사용)을 참고하세요.

### GPT-6 사양

| 모델 | Context (Codex 카탈로그) | 최대 출력 (공개 API) | 1M tokens당 input / cached input / cache write / output |
| --- | ---: | ---: | ---: |
| `openai/gpt-6.3-astra` | 272K | 128K | $8 / $0.40 / $10 / $40 |
| `openai/gpt-6.2-astra` | 272K | 128K | $8 / $0.40 / $10 / $40 |
| `openai/gpt-6.2-sol` | 500K | 128K | $2 / $0.10 / $2.50 / $10 |
| `openai/gpt-6-astra` | 272K | 128K | $10 / $1 / $12.50 / $50 |
| `openai/gpt-6.1-sol` | 500K | 128K | $2 / $0.10 / $2.50 / $10 |
| `openai/gpt-6.1-terra` | 500K | 128K | $1 / $0.05 / $1.25 / $5 |
| `openai/gpt-6-sol` | 272K | 128K | $2 / $0.20 / $2.50 / $10 |
| `openai/gpt-6-luna` | 272K | 128K | $0.10 / $0.01 / $0.125 / $0.50 |

2026-09-23에 조회한 Codex 카탈로그는 Astra, Sol, Luna 모두 272K context window를 제공합니다. Astra와 Sol은 `ultra`까지, Luna는 `max`까지 reasoning effort를 지원합니다. 백엔드 기본값은 세 모델 모두 `medium`이며, qgrid SDK의 기본값은 기존대로 `low`이니 다른 깊이가 필요하면 effort를 명시하세요. [Astra](https://developers.openai.com/api/docs/models/gpt-6-astra), [Sol](https://developers.openai.com/api/docs/models/gpt-6-sol), [Luna](https://developers.openai.com/api/docs/models/gpt-6-luna)의 공개 API 문서는 별도로 1.05M context, 최대 입력 922K, 최대 출력 128K와 `max`까지의 effort를 명시하며 `ultra`는 포함하지 않습니다. 이 공개 API 한도를 구독 경로의 한도로 간주하지 않습니다. Qgrid 비용 추정에는 [표준 API 단가](https://developers.openai.com/api/docs/pricing)를 사용합니다. Cache write는 uncached input 단가의 1.25x이며, 입력이 272K tokens를 넘으면 요청 전체에 input/cache 2x, output 1.5x 단가가 적용됩니다. GPT-6 Sol과 Luna(2026-09-22 출시)는 GPT-5.6 Sol/Luna의 절반 단가이며, 기존 모델 단가는 2026-09-23에 재확인했고 변동이 없습니다. [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol)(2026-09-29 출시)은 GPT-6 Sol과 단가가 같고 cached input만 $0.10입니다. 2026-09-30에 조회한 Codex 카탈로그는 272K context window, `ultra`까지의 effort, 백엔드 기본값 `low`를 명시하며, 같은 날 qgrid 요청 형태로 라이브 생성에 성공했습니다. [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra)(2026-10-26 출시)는 GPT-6.1 Sol의 정확히 절반 단가($1 / $0.05 / $1.25 / $5)이며 272K 할증 배율은 같습니다. 2026-10-27에 조회한 Codex 카탈로그는 500K context window, `ultra`까지의 effort, 백엔드 기본값 `low`를 명시하며, 같은 날 qgrid 경로로 라이브 생성, structured output, thinking off에 성공했습니다. 같은 카탈로그에서 GPT-6.1 Sol의 context window도 500K로 바뀌었습니다.
[GPT-6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra)와 [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol)은 2026-11-17에 출시됐습니다. Astra는 GPT-6 Astra보다 input, output, cache write 단가가 20% 낮고 cached input은 $0.40입니다. Sol은 GPT-6.1 Sol과 단가가 같습니다. 두 모델 모두 272K 할증 배율과 Fast 2x 단가가 같습니다. 2026-11-18에 조회한 Codex 카탈로그는 Astra 272K, Sol 500K context window와 `ultra`까지의 effort, 백엔드 기본값 `low`를 명시합니다. 같은 날 로컬 qgrid 서버로 두 모델의 `low`, `ultra`, structured output 생성에 성공했습니다. thinking off는 두 모델 모두 미확인이며, 공개 모델 문서는 API가 effort `none`을 거부한다고 명시합니다.

[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)는 Standard, long-context, Fast 2x 단가가 GPT-6.2 Astra와 같고 Ultrafast는 없습니다. 2026-12-12에 client 0.177.3으로 조회한 Codex 카탈로그는 272K context window, `ultra`까지의 effort와 `persistent` 모드, 백엔드 기본값 `medium`을 명시합니다. 같은 날 client 0.176.0으로 조회한 카탈로그에는 이 모델이 없었습니다. qgrid는 `ultra`까지의 effort를 받고 `persistent`는 지원하지 않습니다. `persistent`는 effort 단계가 아니라 effort 없이 `reasoning.experimental.persistent`와 hosted `clock` tool을 보내는 24시간 deadline 모드입니다. 공개 모델 문서는 1.05M context, 최대 입력 922K, 최대 출력 128K, text·image·audio 입력을 명시하지만 qgrid는 text와 image 입력만 전달합니다. 2026-12-12에 로컬 qgrid 서버에서 qgrid가 고정해 보내는 `codex_cli_rs/0.147.0` 헤더 그대로 `low`, `ultra`, structured output, SDK 스트리밍 생성에 성공했습니다. thinking off는 확인하지 않았습니다.

### GPT-5.6 사양

| 모델 | Context (Codex 카탈로그) | 최대 출력 (공개 API) | 1M tokens당 input / cached input / cache write / output |
| --- | ---: | ---: | ---: |
| `openai/gpt-5.6-sol` | 272K | 128K | $5 / $0.50 / $6.25 / $30 |
| `openai/gpt-5.6-terra` | 272K | 128K | $2 / $0.20 / $2.50 / $12 |
| `openai/gpt-5.6-luna` | 272K | 128K | $0.20 / $0.02 / $0.25 / $1.20 |

2026-09-07에 조회한 Codex 카탈로그는 세 모델 모두 272K context window를 제공합니다. Sol과 Terra는 `ultra`까지, Luna는 `max`까지 reasoning effort를 지원합니다. 백엔드 기본값은 Sol이 `low`, Terra와 Luna가 `medium`이며, qgrid SDK의 기본값은 세 모델 모두 `low`입니다. [Sol](https://developers.openai.com/api/docs/models/gpt-5.6-sol), [Terra](https://developers.openai.com/api/docs/models/gpt-5.6-terra), [Luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna)의 공개 API 문서는 별도로 1.05M context, 최대 입력 922K, 최대 출력 128K를 명시합니다. 이 공개 API 한도를 구독 경로의 한도로 간주하지 않습니다.

Qgrid 비용 추정에는 [표준 API 단가](https://developers.openai.com/api/docs/pricing)를 사용합니다. Sol의 프로모션 가격($4 / $0.40 / $5 / $20)은 2026-11-30에 끝났고, 표는 2026-12-12에 가격표에 게시된 단가입니다. 입력이 272K tokens를 넘으면 요청 전체에 input/cache 2x, output 1.5x 단가가 적용됩니다. Cache write는 uncached input 단가의 1.25x입니다.

`anthropic/claude-fable-5`는 1M context와 128K 최대 출력을 지원합니다. 1M tokens당 표준 단가는 input $10, cache read $1, 5분 cache write $12.50, 1시간 cache write $20, output $50입니다. qgrid는 Claude 응답의 5분/1시간 cache creation breakdown을 보존해 TTL별 단가를 각각 적용하며, breakdown이 없는 구버전 응답에서만 Claude Code가 subscription OAuth 경로에 자동 적용하는 1시간 TTL 단가로 fallback합니다. Fable은 adaptive thinking이 항상 켜져 있어야 하므로 qgrid는 이 모델의 adaptive thinking을 보존합니다.

`anthropic/claude-fable-5-2`(2026-11-09 출시)는 Fable 5.1과 같은 1M context, 128K 최대 출력, 항상 켜진 adaptive thinking을 지원합니다. 1M tokens당 단가는 input $8, cache read $0.20(input의 0.025x, Fable 5.1과 같은 배율), 5분 cache write $10, 1시간 cache write $16, output $40입니다. 공식 문서상 thinking을 끌 수 없으므로 qgrid는 `thinking: false` 요청을 실행 전에 거부합니다.

`anthropic/claude-fable-5-1`(2026-09-01 출시)은 Fable 5와 같은 1M context, 128K 최대 출력, 항상 켜진 adaptive thinking, input $10 / output $50 단가를 공유합니다. cache read만 Fable 5의 $1 대신 1M tokens당 $0.25(input의 0.025x)로 과금되며, cache write는 $12.50(5분)/$20(1시간)으로 같습니다. Fable 5.1의 API 수준 파괴적 변경(forced `tool_choice` 거부, 모델에 귀속된 thinking 블록)은 qgrid에 영향을 주지 않습니다. qgrid는 도구를 끈 Claude Code를 fresh 프로세스로 실행하고 히스토리를 텍스트로 평탄화해 전달하기 때문입니다.

`anthropic/claude-opus-5`는 기본 1M context와 128K 최대 출력을 지원합니다. 1M tokens당 단가는 input $5, cache read $0.50, 5분 cache write $6.25, 1시간 cache write $10, output $25입니다. thinking 옵션을 생략하면 qgrid는 Opus 5의 기본 adaptive thinking을 유지합니다. `thinking: false`는 effort를 무시하고 내부적으로 low와 disabled를 사용합니다.

`anthropic/claude-opus-5-6`과 `anthropic/claude-sonnet-5-6`(2026-12-21 출시)은 1M context와 128K 최대 출력을 지원하며 단가는 각각 5.5 모델과 같습니다. 1M tokens당 Opus 5.6은 input $4, cache read $0.20, 5분 cache write $5, 1시간 cache write $8, output $20이고, Sonnet 5.6은 같은 순서로 $2, $0.10, $2.50, $4, $10입니다. 두 모델 모두 adaptive thinking이 항상 켜져 있습니다. Sonnet 5.6은 Sonnet 5.5와 달리 `between_tools`도 거부하므로 qgrid는 두 모델의 `thinking: false` 요청을 실행 전에 거부합니다. thinking을 최소화하려면 `effort: "low"`를 쓰세요. API 기본 effort는 `medium`이지만 qgrid는 항상 effort를 지정해 보냅니다(SDK 기본 `low`). 200K 토큰을 넘는 요청에는 서버의 Claude Code를 2.1.354 이상으로 쓰는 것을 권장합니다. 2.1.296에서도 두 모델이 실행되지만 컨텍스트를 200K로 처리합니다.

`anthropic/claude-opus-5-5`(2026-09-22 출시)는 1M context와 128K 최대 출력을 지원합니다. 1M tokens당 단가는 input $4, cache read $0.20(input의 0.05x), 5분 cache write $5, 1시간 cache write $8, output $20입니다. adaptive thinking이 항상 켜져 있고 끌 수 없으므로 qgrid는 Fable과 같이 이를 보존하고 `effort`로 추론 깊이를 조절합니다. Opus 5.5의 API 수준 파괴적 변경(forced `tool_choice` 거부, 모델에 귀속된 thinking 블록)은 Fable 5.1과 같은 이유로 qgrid에 영향을 주지 않습니다. Opus 5 단가는 변동이 없습니다.

`anthropic/claude-sonnet-5-5`(2026-09-28 출시)는 1M context와 128K 최대 출력을 지원하며 Sonnet 5와 같은 기본 단가입니다. 1M tokens당 input $2, 5분 cache write $2.50, 1시간 cache write $4, output $10이고, cache read는 2026-10-07에 $0.20에서 절반으로 인하되어 Opus 5.5와 같은 0.05x인 $0.10입니다. qgrid는 요청 시점 단가로 비용을 기록하므로 그 이전 로그는 $0.20 추정치를 유지합니다. thinking 생략 시 기본 adaptive 동작을 유지합니다. `thinking: false`는 Claude Code 2.1.295 이상에서 `between_tools`를 전달해 답변 전 thinking을 끄며, 도구 호출 사이 thinking 블록은 남을 수 있습니다.

`anthropic/claude-haiku-5-5`(2026-10-07 출시)는 1M context와 128K 최대 출력을 지원하며, 현행 Claude 모델 중 유일하게 프롬프트 길이별 단가를 씁니다. 100K 토큰 이하 프롬프트는 1M tokens당 input $0.10, cache read $0.01, 5분 cache write $0.125, 1시간 cache write $0.20, output $0.50이고, 프롬프트가 100K 토큰을 넘으면 모든 단가가 5배($0.50 / $0.05 / $0.625 / $1 / $2.50)로 요청 전체에 적용됩니다. qgrid는 GPT-6에 쓰는 요청 전체 long-context 규칙으로 이를 계산합니다. adaptive thinking이 기본으로 켜져 있고 API 기본 effort는 `medium`입니다. thinking 생략 시 기본 adaptive 동작과 effort(SDK 기본 `low`)를 유지합니다. `thinking: false`는 Claude Code 2.1.295 이상에서 네이티브 요청 설정을 통해 disabled와 low를 전달합니다. Haiku 5.5는 Claude 4.7+ 토크나이저를 쓰므로 같은 텍스트가 Haiku 4.5보다 약 30% 더 많은 토큰으로 계산됩니다.

Claude Code는 Fable의 safety refusal을 다른 Opus 모델로 자동 재시도할 수 있습니다. 현재 CLI는 refusal 카테고리에 따라 Opus 5 또는 Opus 4.8을 고릅니다. 이 경우 AI SDK 응답의 `response.modelId`와 `providerMetadata.qgrid.model`은 실제 serving 모델인 Opus를 가리킵니다. `providerMetadata.qgrid.requestedModel`은 Fable로 유지되고, `providerMetadata.qgrid.modelFallbacks`에 refusal fallback 이력이 담깁니다. 같은 metadata에서 `costSource`와 5분/1시간 cache-write 토큰 분해도 확인할 수 있습니다.


## 설정

```typescript
qgrid(modelId, {
  serverUrl?: string;      // qgrid 서버 주소 (기본: QGRID_URL 환경변수 또는 http://localhost:44900)
  defaultEffort?: ...;     // effort 기본값 (기본: "low"). 모델 ID prefix에 따라 provider 어휘로 타입 검사
  projectName?: string;    // request_logs.project_name (기본: QGRID_PROJECT_NAME 환경변수)
});
```

`qgrid()`는 모델 ID prefix로 오버로드되어 `openai/*`에는 `QgridOpenAIEffort`, `anthropic/*`에는 `QgridAnthropicEffort`가 `defaultEffort` 타입으로 적용됩니다. `providerOptions.qgrid`는 AI SDK 타입이 모델과 연결해 주지 않으므로 `QgridProviderOptions`는 `QgridOpenAIProviderOptions | QgridAnthropicProviderOptions`의 union이며, provider를 아는 호출자는 provider별 타입에 `satisfies`를 쓰는 편이 정확합니다.

여러 프로젝트/워크플로우가 한 qgrid 서버를 공유한다면 `QGRID_PROJECT_NAME`을 설정하세요. 대시보드에서 request log를 프로젝트별로 필터링하고 토큰/비용/캐시 지표를 워크로드별로 비교할 수 있습니다. config `projectName`은 특정 호출자만 다른 이름을 써야 할 때의 override 용도입니다.

## 환경변수

| 변수 | 설명 | 기본값 |
| --- | --- | --- |
| `QGRID_URL` | qgrid 서버 주소 | `http://localhost:44900` |
| `QGRID_PROJECT_NAME` | request log 프로젝트 이름 (provider/logger 공통) | (없음) |

## 주의사항

- `temperature`, `maxOutputTokens` 등 sampling 파라미터는 OpenAI private Codex 경로와 Anthropic Claude Code 경로가 qgrid를 통해 받지 않으므로 무시됩니다. 넘긴 옵션과 provider-defined tool마다 `unsupported` 경고를 남깁니다.
- Structured output은 top-level `object` schema만 서버에서 강제됩니다. top-level `array`는 클라이언트 파싱 fallback.
- `tools`와 `Output.object`를 함께 사용하려면 qgrid server와 AI SDK가 모두 2.5.4 이상이어야 합니다.
- AI SDK/Zod가 Draft-7 `items: [...]`로 만드는 위치 기반 tuple은 지원되는
  positive schema 위치에서 OpenAI 호출 전에 정규화되고 위치별 제약이
  강제됩니다. tuple tail이 생략되면 고정 길이로 해석하며,
  `additionalItems: true`로 명시한 무제한 tail은 HTTP 400으로 거부합니다.
  negative, conditional 등 안전하게 정규화할 수 없는 위치의 tuple도 의미가
  바뀌는 변환 대신 HTTP 400으로 거부합니다. definition은 전역 정규화되므로
  해당 위치에서 참조하는 경우도 같은 이유로 거부합니다. tuple node는 `type: "array"`를 명시해야 하며 nullable tuple은
  array/null `anyOf`로 표현합니다.
- structured schema에서는 문서 root 또는 `$defs`/`definitions` entry root만
  연속으로 가리키는 로컬 root-relative JSON Pointer `$ref`를 허용합니다.
  property, tuple 내부, conditional, literal 값을 가리키는 ref는 정규화 중
  target이 이동하거나 다시 작성될 수 있어 HTTP 400으로 거부합니다. resource
  ID, anchor, 외부 ref, dynamic ref, recursive ref도 허용하지 않습니다.
- output/tool schema serialization, tool 이름, 설명, JSON escaping,
  composition framing은 합산 UTF-8 512 KiB 전처리 한도를 공유합니다.
  schema 값에는 별도로 합산 20,000 node와 schema별 최대 깊이 128 한도가
  적용됩니다. 잘못되거나 한도를 넘는 입력은 provider 실행 전에 HTTP 400으로
  실패합니다.
- Anthropic 경로는 schema를 다시 쓰지 않고 프롬프트 텍스트로 전달하므로 위의
  tuple·`$ref` 제약이 적용되지 않습니다. 크기, node 수, 깊이 한도만 검사합니다.
  예전의 64 KiB argv 한도는 더 이상 적용되지 않습니다.

## 저장소 테스트

`mise run test`는 provider 계정·DB 없이 API·SDK·CLI·대시보드(web) 테스트를 실행합니다. OAuth relay 테스트는 로컬 loopback 포트를 사용합니다. DB 통합 검증은 PostgreSQL 테스트 템플릿을 준비한 뒤 `mise exec -- pnpm --dir packages/api test:db`로 별도 실행합니다. API의 `test` 명령은 두 suite를 모두 실행합니다.

실제 provider E2E는 토큰이 등록된 격리 qgrid 서버와 명시적인 opt-in이 필요합니다.

```bash
QGRID_REAL_PROVIDER_ACCEPTANCE=1 QGRID_URL=http://localhost:44900 QGRID_MODEL=openai/gpt-6.1-sol \
  mise exec -- pnpm --dir packages/ai-sdk e2e
```

기본 suite는 일반 응답·스트리밍·툴+구조화 출력과 반환된 ID의 요청 로그를 확인합니다. Anthropic 경로는 해당 모델을 지정하고, 두 경로를 모두 검사하려면 모델을 쉼표로 나열합니다. `e2e:tools-output`은 구조화 출력의 집중 회귀 검증, `e2e:logger`는 telemetry가 native 로그를 중복 생성하지 않는지 확인합니다. 모두 같은 opt-in·서버·모델 설정을 요구하며 실제 쿼터를 사용합니다. 기본 CI에는 포함하지 않고, 실패를 자동 재시도로 감추거나 서버 로그를 삭제하지 않습니다.

테스트는 외부에서 관측되는 계약이나 구체적인 회귀 위험에 한해 추가합니다. 실패 경로·비용·데이터 무결성 검증은 유지하고, 중복 정상 경로를 통합합니다. 새 범용 harness는 만들지 않습니다. DB·provider 환경이 없으면 성공이 아니라 미검증으로 기록합니다.

## 요구사항

- Node.js >= 22
- AI SDK 7 (`ai@^7.0.148`, `@ai-sdk/provider@^4.0.31`)
- 실행 중인 qgrid 서버

### AI SDK 7로 업그레이드

- logger는 `experimental_telemetry` 대신 `telemetry: createQgridLogger(...)`로 넘깁니다.
- `metadata.qgridRunId`는 더 이상 필요 없습니다. logger가 AI SDK의 호출별 `callId`로 run을 구분하므로 logger 하나를 동시 호출에 함께 써도 됩니다.
- 요청 로그 ID는 `result.finalStep.providerMetadata`에서 읽습니다. AI SDK 7에서 최상위 `providerMetadata`는 deprecated alias로만 남아 있습니다.
