type AnswerKind = "json" | "text";

function escapeJsonString(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

/**
 * Writes a turn with native function tools as the tool envelope that qgrid and its clients read for
 * every provider, so nothing outside the OpenAI runtime has to know the tools went out natively.
 */
export function createToolEnvelopeWriter(answerKind: AnswerKind, write: (text: string) => void) {
  const answerQuote = answerKind === "text" ? '"' : "";
  const toolCalls: Array<{ toolName: string; args: string }> = [];
  let answer = "";
  let action: "answer" | "tool_call" | undefined;

  return {
    answerDelta(delta: string): void {
      answer += delta;

      if (action === "tool_call") return;

      if (!action) write(`{"result":{"action":"answer","answer":${answerQuote}`);
      action = "answer";
      write(answerKind === "text" ? escapeJsonString(delta) : delta);
    },

    toolCallStart(toolName: string): void {
      if (action === "answer") return;

      write(action ? "," : '{"result":{"action":"tool_call","answer":null,"toolCalls":[');
      action = "tool_call";
      write(`{"toolName":${JSON.stringify(toolName)},"args":"`);
    },

    toolCallDelta(delta: string): void {
      if (action === "tool_call") write(escapeJsonString(delta));
    },

    toolCallEnd(toolName: string, args: string): void {
      toolCalls.push({ toolName, args });

      if (action === "tool_call") write('"}');
    },

    /** Closes the stream and returns the turn's envelope. A tool call wins over text beside it. */
    end(): string {
      if (action === "answer") write(`${answerQuote},"toolCalls":null}}`);

      if (action === "tool_call") write("]}}");

      if (toolCalls.length) {
        return JSON.stringify({ result: { action: "tool_call", answer: null, toolCalls } });
      }

      // Commentary is not an answer, so a turn of commentary alone ends up here.
      if (!answer) throw new Error("the model gave no answer and no tool call");

      const answerJson = answerKind === "text" ? JSON.stringify(answer) : answer;

      return `{"result":{"action":"answer","answer":${answerJson},"toolCalls":null}}`;
    },
  };
}
